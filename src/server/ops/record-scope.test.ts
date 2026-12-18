/**
 * Row-level scoping (src/server/services/record-scope.ts, applied in src/server/ops/record-scope.ts).
 *
 * Was a bug (major): an employee could PUT /api/resources/expenses/1 and change the owner's expense,
 * archive anyone's records and list every expense and time entry; contractors saw every project.
 *
 * Expected, from the role descriptions in src/shared/roles.ts:
 *   owner, admin, manager, accountant  every expense
 *   owner, admin, manager              every time entry
 *   employee                           only the expenses and time entries they logged
 *   contractor                         only their own time entries; only assigned projects, read-only
 * Records outside the scope answer 404 over REST, actions and MCP alike.
 */
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { recordScopeFor } from "../services/record-scope";
import { resolveMemberPermissions } from "../services/auth-service";
import { resetRateLimit } from "../services/auth-store";
import type { RoleName } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
const ROLES = ["owner", "admin", "manager", "accountant", "employee", "contractor"] as const;
type Role = (typeof ROLES)[number];

let t: App;
const cookies = {} as Record<Role, string>;
const memberIds = {} as Record<Role, string>;
/** Team member record ids (PUT /api/team-members/:id). */
const teamIds = {} as Record<Role, string>;
/** Records created by the owner, and by each member for themselves. */
let ownerExpense: string;
let ownerEntry: string;
let assignedProject: string;
let otherProject: string;
/** Clients: one on a project the employee is assigned to, one on an expense they logged, one unrelated. */
let projectClient: string;
let expenseClient: string;
let otherClient: string;
let clientProject: string;
const ownExpense = {} as Partial<Record<Role, string>>;
const ownEntry = {} as Partial<Record<Role, string>>;

function as(role: Role) {
  t.setCookie(cookies[role]);
  return t;
}

async function mcp(role: Role, name: string, args: Record<string, unknown>) {
  const res = await as(role).request(
    "POST",
    "/api/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { Accept: "application/json, text/event-stream" },
  );
  return res.json.result as { isError?: boolean; content: Array<{ text: string }> };
}

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  cookies.owner = t.getCookie();

  ownerExpense = (
    await t.request("POST", "/api/resources/expenses", { vendor: "Owner Supplies", amount: 50 })
  ).json.data.sourceId;
  ownerEntry = (
    await t.request("POST", "/api/resources/timeEntries", { duration: 3600, note: "Owner work" })
  ).json.data.sourceId;
  assignedProject = (
    await t.request("POST", "/api/resources/projects", { title: "Assigned Project" })
  ).json.data.sourceId;
  otherProject = (await t.request("POST", "/api/resources/projects", { title: "Other Project" }))
    .json.data.sourceId;
  expect([ownerExpense, ownerEntry, assignedProject, otherProject].every(Boolean)).toBe(true);

  const client = async (organization: string) =>
    (await t.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  projectClient = await client("Acme Inc.");
  expenseClient = await client("Globex Ltd.");
  otherClient = await client("Initech Corp.");
  clientProject = (
    await t.request("POST", "/api/resources/projects", {
      title: "Client Project",
      clientSourceId: projectClient,
    })
  ).json.data.sourceId;
  expect([projectClient, expenseClient, otherClient, clientProject].every(Boolean)).toBe(true);

  for (const role of ROLES.slice(1)) {
    t.setCookie(cookies.owner);
    const invite = await t.request("POST", "/api/team-members", {
      firstName: role[0].toUpperCase() + role.slice(1),
      lastName: "Tester",
      email: `${role}@example.com`,
      role,
      ...(role === "contractor" ? { assignedProjectIds: [assignedProject] } : {}),
      ...(role === "employee" ? { assignedProjectIds: [clientProject, assignedProject] } : {}),
    });
    expect(invite.status).toBe(201);
    memberIds[role] = invite.json.data.userSourceId;
    teamIds[role] = invite.json.data.sourceId;
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    cookies[role] = t.getCookie();
  }
  memberIds.owner = (await as("owner").request("GET", "/api/auth/session")).json.user.sourceId;
  expect(memberIds.owner).toBeTruthy();

  for (const role of ROLES) {
    const exp = await as(role).request("POST", "/api/resources/expenses", {
      vendor: `${role} vendor`,
      amount: 10,
      ...(role === "employee" ? { clientSourceId: expenseClient } : {}),
    });
    if (exp.status === 201) ownExpense[role] = exp.json.data.sourceId;
    const entry = await as(role).request("POST", "/api/resources/timeEntries", {
      duration: 600,
      note: `${role} hours`,
    });
    if (entry.status === 201) ownEntry[role] = entry.json.data.sourceId;
  }
});

afterAll(() => t?.close());

/** Status codes per role, in ROLES order. "-" means the role has no access to the module (403). */
type Expect = [
  owner: number,
  admin: number,
  manager: number,
  accountant: number,
  employee: number,
  contractor: number,
];

const CASES: Array<{ name: string; run: (role: Role) => Promise<number>; expect: Expect }> = [
  {
    name: "GET someone else's expense (REST)",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/expenses/${ownerExpense}`)).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "GET someone else's expense (/api/expenses)",
    run: async (role) => (await as(role).request("GET", `/api/expenses/${ownerExpense}`)).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "PUT someone else's expense",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/expenses/${ownerExpense}`, {
          notes: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "PUT someone else's expense (/api/expenses)",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/expenses/${ownerExpense}`, {
          notes: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "restore someone else's expense (action)",
    run: async (role) =>
      (
        await as(role).request(
          "POST",
          `/api/resources/expenses/${ownerExpense}/actions/restore`,
          {},
        )
      ).status,
    expect: [200, 200, 200, 200, 404, 403],
  },
  {
    name: "GET own expense",
    run: async (role) =>
      ownExpense[role]
        ? (await as(role).request("GET", `/api/resources/expenses/${ownExpense[role]}`)).status
        : 403,
    expect: [200, 200, 200, 200, 200, 403],
  },
  {
    name: "PUT own expense",
    run: async (role) =>
      ownExpense[role]
        ? (
            await as(role).request("PUT", `/api/resources/expenses/${ownExpense[role]}`, {
              notes: "mine",
            })
          ).status
        : 403,
    expect: [200, 200, 200, 200, 200, 403],
  },
  {
    name: "GET someone else's time entry",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/timeEntries/${ownerEntry}`)).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "PUT someone else's time entry",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/timeEntries/${ownerEntry}`, {
          note: `edited by ${role}`,
        })
      ).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "stop someone else's timer (action)",
    run: async (role) =>
      (
        await as(role).request(
          "POST",
          `/api/resources/timeEntries/${ownerEntry}/actions/stop_timer`,
          { duration: 1 },
        )
      ).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "PUT own time entry",
    run: async (role) =>
      ownEntry[role]
        ? (
            await as(role).request("PUT", `/api/resources/timeEntries/${ownEntry[role]}`, {
              note: "mine",
            })
          ).status
        : 403,
    expect: [200, 200, 200, 403, 200, 200],
  },
  {
    name: "GET an assigned project",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/projects/${assignedProject}`)).status,
    expect: [200, 200, 200, 403, 200, 200],
  },
  {
    name: "GET a project that isn't assigned",
    run: async (role) =>
      (await as(role).request("GET", `/api/resources/projects/${otherProject}`)).status,
    expect: [200, 200, 200, 403, 404, 404],
  },
  {
    name: "PUT an assigned project",
    run: async (role) =>
      (
        await as(role).request("PUT", `/api/resources/projects/${assignedProject}`, {
          description: role,
        })
      ).status,
    expect: [200, 200, 200, 403, 200, 403],
  },
  {
    name: "log time on a project that isn't assigned",
    run: async (role) =>
      (
        await as(role).request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: otherProject,
        })
      ).status,
    expect: [201, 201, 201, 403, 403, 403],
  },
  {
    name: "log time on an assigned project",
    run: async (role) =>
      (
        await as(role).request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: assignedProject,
        })
      ).status,
    expect: [201, 201, 201, 403, 201, 201],
  },
  {
    name: "run AI categorization over every expense",
    run: async (role) => (await as(role).request("GET", "/api/expenses/ai/suggestions")).status,
    expect: [200, 200, 200, 200, 403, 403],
  },
];

describe("own-records scoping, per role", () => {
  for (const c of CASES) {
    it.each(ROLES.map((role, i) => [role, c.expect[i]] as const))(
      `${c.name}: %s → %i`,
      async (role, status) => {
        expect(await c.run(role)).toBe(status);
      },
    );
  }
});

describe("lists only hold records in scope", () => {
  const ids = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => String(r.sourceId ?? r.source_id));

  it.each(ROLES.filter((r) => r !== "contractor"))("expenses for %s", async (role) => {
    const rest = ids((await as(role).request("GET", "/api/resources/expenses")).json.data);
    const domain = ids((await as(role).request("GET", "/api/expenses")).json.data);
    const everyone = role !== "employee";
    for (const list of [rest, domain]) {
      expect(list).toContain(ownExpense[role]);
      expect(list.includes(ownerExpense)).toBe(everyone);
      if (!everyone) expect(list).toEqual([ownExpense[role]]);
    }
  });

  it.each(["owner", "admin", "manager", "employee", "contractor"] as const)(
    "time entries for %s",
    async (role) => {
      const rows = (await as(role).request("GET", "/api/resources/timeEntries")).json.data as Array<
        Record<string, unknown>
      >;
      const everyone = role === "owner" || role === "admin" || role === "manager";
      expect(ids(rows)).toContain(ownEntry[role]);
      expect(ids(rows).includes(ownerEntry)).toBe(everyone);
      if (!everyone) expect(rows.every((r) => r.identitySourceId === memberIds[role])).toBe(true);
    },
  );

  it("a record's change history follows the record's scope (#171)", async () => {
    const history = (id: string) =>
      as("employee").request("GET", `/api/resources/expenses/${id}/history`);
    expect((await history(ownExpense.employee!)).status).toBe(200);
    expect((await history(ownerExpense)).status).toBe(404);
    // A record that no longer exists: only members who see every record.
    expect((await history("no-such-expense")).status).toBe(404);
    expect(
      (await as("owner").request("GET", "/api/resources/expenses/no-such-expense/history")).json
        .data,
    ).toEqual([]);
  });

  it("paging counts only visible rows", async () => {
    const page = (await as("employee").request("GET", "/api/resources/expenses?limit=1")).json.data;
    expect(ids(page)).toEqual([ownExpense.employee]);
  });

  it("employees and contractors list only their assigned projects", async () => {
    expect(
      ids((await as("contractor").request("GET", "/api/resources/projects")).json.data),
    ).toEqual([assignedProject]);
    const employee = ids(
      (await as("employee").request("GET", "/api/resources/projects")).json.data,
    );
    expect(employee.sort()).toEqual([assignedProject, clientProject].sort());
  });

  it("an employee can't find someone else's expense through duplicates", async () => {
    const groups = (await as("employee").request("GET", "/api/expenses/duplicates")).json
      .data as Array<{ expenses: Array<Record<string, unknown>> }>;
    expect(
      groups.flatMap((g) => g.expenses).every((e) => e.staff_source_id === memberIds.employee),
    ).toBe(true);
  });
});

describe("employees see only the clients they work with", () => {
  const ids = (rows: Array<Record<string, unknown>>) =>
    rows.map((r) => String(r.sourceId ?? r.source_id));

  it("lists only clients of assigned projects and own expenses", async () => {
    const list = ids((await as("employee").request("GET", "/api/resources/clients")).json.data);
    expect(list.sort()).toEqual([projectClient, expenseClient].sort());
  });

  it("owner and manager still list every client", async () => {
    for (const role of ["owner", "admin", "manager"] as const) {
      const list = ids((await as(role).request("GET", "/api/resources/clients")).json.data);
      expect(list).toEqual(expect.arrayContaining([projectClient, expenseClient, otherClient]));
    }
  });

  it("an unrelated client answers 404, a related one 200", async () => {
    expect(
      (await as("employee").request("GET", `/api/resources/clients/${otherClient}`)).status,
    ).toBe(404);
    expect(
      (await as("employee").request("GET", `/api/resources/clients/${projectClient}`)).status,
    ).toBe(200);
    expect(
      (await as("manager").request("GET", `/api/resources/clients/${otherClient}`)).status,
    ).toBe(200);
  });

  it("logging time on a client's project makes the client visible", async () => {
    const before = ids((await as("employee").request("GET", "/api/resources/clients")).json.data);
    expect(before).not.toContain(otherClient);
    const project = (
      await as("owner").request("POST", "/api/resources/projects", {
        title: "Time Project",
        clientSourceId: otherClient,
      })
    ).json.data.sourceId;
    // A manager logs the hours for them (employees log time only on their assigned projects).
    expect(
      (
        await as("manager").request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: project,
          identitySourceId: memberIds.employee,
        })
      ).status,
    ).toBe(201);
    const after = ids((await as("employee").request("GET", "/api/resources/clients")).json.data);
    expect(after).toContain(otherClient);
  });

  it("clients are read-only to an employee", async () => {
    expect(
      (await as("employee").request("POST", "/api/resources/clients", { organization: "New Co" }))
        .status,
    ).toBe(403);
    expect(
      (
        await as("employee").request("PUT", `/api/resources/clients/${projectClient}`, {
          organization: "Renamed",
        })
      ).status,
    ).toBe(403);
    expect(
      (await as("employee").request("DELETE", `/api/resources/clients/${projectClient}`)).status,
    ).toBe(403);
  });

  it("the endpoint table (and so the UI) knows clients are read-only to an employee", () => {
    const allowed = (role: RoleName, method: string, path: string) =>
      checkApiEndpointPermission(method, path, {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("employee", "GET", "/api/resources/clients")).toBe(true);
    for (const path of ["/api/resources/clients", "/api/resources/clientContacts/c1"])
      for (const method of ["POST", "PUT", "DELETE"]) {
        expect(allowed("employee", method, path)).toBe(false);
        // Managers can't delete records at all (canDeleteRecords); admins can.
        expect(allowed(method === "DELETE" ? "admin" : "manager", method, path)).toBe(true);
      }
  });

  it("an employee can't read a client statement (it lists invoices)", async () => {
    expect(
      (await as("employee").request("GET", `/api/clients/${projectClient}/statement`)).status,
    ).toBe(403);
    expect(
      (await as("manager").request("GET", `/api/clients/${otherClient}/statement`)).status,
    ).toBe(200);
  });
});

describe("employees see only the projects they're assigned to", () => {
  // FreshBooks: Employees see "Projects – only projects they're invited to". Owners, admins,
  // managers and accountants are unchanged.
  let project: string;
  let entry: string;
  const assign = async (projectIds: string[]) =>
    expect(
      (
        await as("owner").request("PUT", `/api/team-members/${teamIds.employee}`, {
          assignedProjectIds: projectIds,
        })
      ).status,
    ).toBe(200);

  beforeAll(async () => {
    project = (
      await as("owner").request("POST", "/api/resources/projects", {
        title: "Removed",
        clientSourceId: expenseClient,
      })
    ).json.data.sourceId;
    await assign([clientProject, assignedProject, project]);
    const res = await as("employee").request("POST", "/api/resources/timeEntries", {
      duration: 900,
      projectSourceId: project,
      note: "before removal",
    });
    expect(res.status).toBe(201);
    entry = res.json.data.sourceId;
    await assign([clientProject, assignedProject]);
  });

  it("a project they were taken off answers 404 and leaves their list", async () => {
    expect((await as("employee").request("GET", `/api/resources/projects/${project}`)).status).toBe(
      404,
    );
    const list = (await as("employee").request("GET", "/api/resources/projects")).json
      .data as Array<Record<string, unknown>>;
    expect(list.map((p) => p.sourceId)).not.toContain(project);
    expect(
      (await as("employee").request("PUT", `/api/resources/projects/${project}`, { title: "x" }))
        .status,
    ).toBe(404);
    expect(
      (
        await as("employee").request(
          "POST",
          `/api/resources/projects/${project}/actions/archive`,
          {},
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await as("employee").request("POST", "/api/resources/projectServices", {
          projectSourceId: project,
          serviceSourceId: "s1",
        })
      ).status,
    ).toBe(404);
  });

  it("the time they logged there stays theirs, and can still be edited", async () => {
    const mine = (await as("employee").request("GET", "/api/resources/timeEntries")).json
      .data as Array<Record<string, unknown>>;
    // The entry carries its project's and client's names: the project isn't in their list any more.
    expect(mine.find((e) => e.sourceId === entry)).toMatchObject({
      projectSourceId: project,
      projectName: "Removed",
      projectClientSourceId: expenseClient,
      clientName: "Globex Ltd.",
    });
    expect(
      (await as("employee").request("GET", `/api/resources/timeEntries/${entry}`)).json.data,
    ).toMatchObject({ projectName: "Removed", clientName: "Globex Ltd." });
    expect(
      (await as("employee").request("GET", `/api/resources/timeEntries/${entry}`)).status,
    ).toBe(200);
    const edit = await as("employee").request("PUT", `/api/resources/timeEntries/${entry}`, {
      note: "after removal",
      projectSourceId: project,
    });
    expect(edit.status).toBe(200);
    expect(edit.json.data.note).toBe("after removal");
    // …but other time can't be moved onto it.
    expect(
      (
        await as("employee").request("PUT", `/api/resources/timeEntries/${ownEntry.employee}`, {
          projectSourceId: project,
        })
      ).status,
    ).toBe(403);
  });

  it("can't add projects; owners, admins and managers still see and add every project", async () => {
    expect(
      (await as("employee").request("POST", "/api/resources/projects", { title: "Mine" })).status,
    ).toBe(403);
    for (const role of ["owner", "admin", "manager"] as const) {
      const list = (await as(role).request("GET", "/api/resources/projects")).json.data as Array<
        Record<string, unknown>
      >;
      expect(list.map((p) => p.sourceId)).toEqual(
        expect.arrayContaining([project, otherProject, assignedProject]),
      );
      expect((await as(role).request("GET", `/api/resources/projects/${project}`)).status).toBe(
        200,
      );
    }
    expect(
      (await as("manager").request("POST", "/api/resources/projects", { title: "Team" })).status,
    ).toBe(201);
  });

  it("MCP list_projects shows only assigned projects", async () => {
    const result = await mcp("employee", "list_projects", {});
    expect(result.isError).toBeFalsy();
    const text = result.content.map((c) => c.text).join("");
    expect(text).toContain("Assigned Project");
    expect(text).not.toContain("Other Project");
    expect(text).not.toContain("Removed");
    const get = await mcp("employee", "list_time_entries", { projectSourceId: project });
    expect(get.content.map((c) => c.text).join("")).toContain(entry);
    expect(get.content.map((c) => c.text).join("")).toContain('"projectName": "Removed"');
  });
});

describe("writes stay attributed to the writer", () => {
  it("an employee can't log time as someone else", async () => {
    const res = await as("employee").request("POST", "/api/resources/timeEntries", {
      duration: 60,
      identitySourceId: memberIds.owner,
    });
    expect(res.status).toBe(201);
    expect(res.json.data.identitySourceId).toBe(memberIds.employee);
  });

  it("a manager may still log time for a teammate", async () => {
    const res = await as("manager").request("POST", "/api/resources/timeEntries", {
      duration: 60,
      identitySourceId: memberIds.employee,
    });
    expect(res.json.data.identitySourceId).toBe(memberIds.employee);
  });

  it("the owner's expense was never changed by an out-of-scope role", async () => {
    const exp = (await as("owner").request("GET", `/api/resources/expenses/${ownerExpense}`)).json
      .data;
    expect(exp.notes).not.toMatch(/employee|contractor/);
  });
});

describe("MCP tools use the same scope", () => {
  it("update_expense on someone else's expense fails for an employee", async () => {
    const result = await mcp("employee", "update_expense", {
      sourceId: ownerExpense,
      data: { notes: "via mcp" },
    });
    expect(result.isError).toBe(true);
    const exp = (await as("owner").request("GET", `/api/resources/expenses/${ownerExpense}`)).json
      .data;
    expect(exp.notes).not.toBe("via mcp");
  });

  it("list_expenses shows an employee only their own", async () => {
    const result = await mcp("employee", "list_expenses", {});
    expect(result.isError).toBeFalsy();
    const text = result.content.map((c) => c.text).join("");
    expect(text).toContain("employee vendor");
    expect(text).not.toContain("Owner Supplies");
  });
});

describe("recordScopeFor", () => {
  const scope = (role: RoleName, custom?: unknown) =>
    recordScopeFor({
      role,
      userSourceId: "u1",
      assignedProjectIds: ["p1"],
      permissions: resolveMemberPermissions(role, custom),
    });

  it.each([
    ["owner", "all", "all", "all", "all"],
    ["admin", "all", "all", "all", "all"],
    ["manager", "all", "all", "all", "all"],
    ["accountant", "all", "own", "all", "all"],
    ["employee", "own", "own", "assigned", "related"],
    ["contractor", "own", "own", "assigned", "related"],
  ] as const)(
    "%s: expenses %s, time %s, projects %s, clients %s",
    (role, expenses, timeEntries, projects, clients) => {
      expect(scope(role)).toMatchObject({ expenses, timeEntries, projects, clients });
    },
  );

  it("custom permissions widen the scope through the same flags", () => {
    expect(scope("employee", { capabilities: { canApproveTimeAndExpenses: true } })).toMatchObject({
      expenses: "all",
      timeEntries: "all",
    });
    expect(scope("contractor", { capabilities: { canViewAllTimeEntries: true } })).toMatchObject({
      timeEntries: "all",
      projects: "all",
    });
  });
});
