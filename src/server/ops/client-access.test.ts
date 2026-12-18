/**
 * Client Access (Team → member → Client Access), as in FreshBooks: owners and admins pick which
 * clients each team member can see, "All Clients Visible" (optionally except some) or "Only
 * Specific Clients Visible". https://support.freshbooks.com/hc/en-us/articles/115002261367
 *
 * Records of a hidden client answer 404 over REST, document and attachment routes, MCP, reports
 * and the dashboard; webhooks set up by such a member don't send them; and nothing can be created
 * for, or moved to, a hidden client.
 */
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner: string;
const cookies: Record<"admin" | "manager" | "employee", string> = {
  admin: "",
  manager: "",
  employee: "",
};
const teamIds: Record<string, string> = {};

let acme: string;
let globex: string;
let initech: string;
let acmeInvoice: string;
let globexInvoice: string;
let globexEstimate: string;
let globexProject: string;
let globexExpense: string;

function as(who: "owner" | keyof typeof cookies) {
  t.setCookie(who === "owner" ? owner : cookies[who]);
  return t;
}

async function invite(role: string, email: string) {
  t.setCookie(owner);
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  teamIds[role] = res.json.data.sourceId;
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: `pw-${crypto.randomUUID()}`,
      })
    ).status,
  ).toBe(200);
  return t.getCookie();
}

async function mcp(who: "admin", name: string, args: Record<string, unknown>) {
  const res = await as(who).request(
    "POST",
    "/api/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    { Accept: "application/json, text/event-stream" },
  );
  const result = res.json.result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join("") };
}

const ids = (rows: Array<{ sourceId: string }>) => rows.map((r) => r.sourceId);

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();

  const client = async (organization: string) =>
    (await t.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  acme = await client("Acme Inc.");
  globex = await client("Globex Ltd.");
  initech = await client("Initech Corp.");

  const invoice = async (clientSourceId: string, unitCost: number) => {
    const res = await t.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: [{ name: "Design", qty: 1, unitCost }],
    });
    expect(res.status).toBe(201);
    const id = res.json.data.sourceId as string;
    expect(
      (await t.request("POST", `/api/resources/invoices/${id}/actions/mark_sent`, {})).status,
    ).toBe(200);
    return id;
  };
  acmeInvoice = await invoice(acme, 100);
  globexInvoice = await invoice(globex, 900);
  globexEstimate = (
    await t.request("POST", "/api/resources/estimates", {
      clientSourceId: globex,
      lines: [{ name: "Plan", qty: 1, unitCost: 50 }],
    })
  ).json.data.sourceId;
  globexProject = (
    await t.request("POST", "/api/resources/projects", {
      title: "Globex Rebrand",
      clientSourceId: globex,
    })
  ).json.data.sourceId;
  globexExpense = (
    await t.request("POST", "/api/resources/expenses", {
      vendor: "Globex Travel",
      amount: 40,
      clientSourceId: globex,
    })
  ).json.data.sourceId;
  expect([globexEstimate, globexProject, globexExpense].every(Boolean)).toBe(true);
  expect(
    (
      await t.request("POST", "/api/resources/payments", {
        invoiceSourceId: globexInvoice,
        amount: 100,
      })
    ).status,
  ).toBe(201);

  cookies.admin = await invite("admin", "admin@example.com");
  cookies.manager = await invite("manager", "manager@example.com");
  cookies.employee = await invite("employee", "employee@example.com");

  // Admin: only Acme. Manager: everyone but Globex. Employee: Initech picked for them.
  t.setCookie(owner);
  for (const [role, clientAccess] of [
    ["admin", { mode: "specific", clientIds: [acme] }],
    ["manager", { mode: "all", clientIds: [globex] }],
    ["employee", { mode: "specific", clientIds: [initech] }],
  ] as const) {
    const res = await t.request("PUT", `/api/team-members/${teamIds[role]}`, { clientAccess });
    expect(res.status).toBe(200);
    expect(res.json.data.clientAccess).toEqual(clientAccess);
  }
});

describe("setting Client Access", () => {
  it("is stored on the member and defaults to every client", async () => {
    const list = (await as("owner").request("GET", "/api/team-members")).json.data as Array<{
      role: string;
      clientAccess: unknown;
    }>;
    expect(list.find((m) => m.role === "owner")?.clientAccess).toEqual({
      mode: "all",
      clientIds: [],
    });
    expect(list.find((m) => m.role === "admin")?.clientAccess).toEqual({
      mode: "specific",
      clientIds: [acme],
    });
  });

  it("members can't change their own, and restricted members can't change anyone's", async () => {
    const self = await as("manager").request("PUT", `/api/team-members/${teamIds.manager}`, {
      clientAccess: { mode: "all", clientIds: [] },
    });
    expect(self.status).toBe(403);
    const other = await as("admin").request("PUT", `/api/team-members/${teamIds.employee}`, {
      clientAccess: { mode: "all", clientIds: [] },
    });
    expect(other.status).toBe(403);
  });
});

describe("REST", () => {
  it("lists only visible clients, and hidden ones answer 404", async () => {
    const admin = (await as("admin").request("GET", "/api/resources/clients")).json.data;
    expect(ids(admin)).toEqual([acme]);
    expect((await as("admin").request("GET", `/api/resources/clients/${globex}`)).status).toBe(404);
    const manager = ids((await as("manager").request("GET", "/api/resources/clients")).json.data);
    expect(manager).toContain(acme);
    expect(manager).toContain(initech);
    expect(manager).not.toContain(globex);
  });

  it("hides a hidden client's invoices, estimates, payments, projects and expenses", async () => {
    const invoices = ids((await as("admin").request("GET", "/api/resources/invoices")).json.data);
    expect(invoices).toEqual([acmeInvoice]);
    expect(
      (await as("admin").request("GET", `/api/resources/invoices/${globexInvoice}`)).status,
    ).toBe(404);
    expect(
      (await as("manager").request("GET", `/api/resources/estimates/${globexEstimate}`)).status,
    ).toBe(404);
    const lines = (await as("admin").request("GET", "/api/resources/invoiceLines")).json
      .data as Array<{ invoiceSourceId: string }>;
    expect(lines.every((l) => l.invoiceSourceId === acmeInvoice)).toBe(true);
    const payments = (await as("admin").request("GET", "/api/resources/payments")).json
      .data as Array<{ invoiceSourceId: string }>;
    expect(payments.some((p) => p.invoiceSourceId === globexInvoice)).toBe(false);
    expect(
      ids((await as("manager").request("GET", "/api/resources/projects")).json.data),
    ).not.toContain(globexProject);
    const expenses = (await as("admin").request("GET", "/api/expenses")).json.data as Array<{
      source_id: string;
    }>;
    expect(expenses.map((e) => e.source_id)).not.toContain(globexExpense);
    expect((await as("admin").request("GET", `/api/expenses/${globexExpense}`)).status).toBe(404);
  });

  it("refuses cross-client changes", async () => {
    // Changing, deleting or acting on a hidden client's invoice.
    expect(
      (
        await as("admin").request("PUT", `/api/resources/invoices/${globexInvoice}`, {
          notes: "x",
        })
      ).status,
    ).toBe(404);
    expect(
      (await as("admin").request("DELETE", `/api/resources/invoices/${globexInvoice}`)).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/invoices/${globexInvoice}/actions/mark_sent`,
          {},
        )
      ).status,
    ).toBe(404);
    // Creating records for a hidden client, or under its invoice.
    expect(
      (
        await as("admin").request("POST", "/api/resources/invoices", {
          clientSourceId: globex,
          lines: [{ name: "Sneaky", qty: 1, unitCost: 1 }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/resources/payments", {
          invoiceSourceId: globexInvoice,
          amount: 1,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/expenses", {
          vendor: "Sneaky",
          amount: 1,
          clientSourceId: globex,
        })
      ).status,
    ).toBe(404);
    // Moving a visible invoice to a hidden client.
    expect(
      (
        await as("admin").request("PUT", `/api/resources/invoices/${acmeInvoice}`, {
          clientSourceId: globex,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request("POST", "/api/resources/timeEntries", {
          duration: 60,
          projectSourceId: globexProject,
        })
      ).status,
    ).toBe(404);
  });

  it("no credits, refunds or client emails for a hidden client", async () => {
    const outbox = () =>
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_emails").get() as { n: number }).n;
    const before = outbox();
    expect(
      (
        await as("admin").request("POST", "/api/resources/creditNotes", {
          clientSourceId: globex,
          amount: 25,
          sendClientNotification: true,
        })
      ).status,
    ).toBe(404);
    const credit = await as("owner").request("POST", "/api/resources/creditNotes", {
      clientSourceId: globex,
      amount: 25,
    });
    expect(credit.status).toBe(201);
    const creditId = credit.json.data.sourceId as string;
    expect(
      (await as("admin").request("GET", `/api/resources/creditNotes/${creditId}`)).status,
    ).toBe(404);
    expect(
      (
        await as("admin").request(
          "POST",
          `/api/resources/creditNotes/${creditId}/actions/refund_credit`,
          { amount: 5, sendClientNotification: true },
        )
      ).status,
    ).toBe(404);
    expect(outbox()).toBe(before);
  });

  it("hides documents, share links, attachments and statements", async () => {
    for (const path of [
      `/api/invoices/${globexInvoice}/pdf`,
      `/api/estimates/${globexEstimate}/pdf`,
      `/api/invoices/${globexInvoice}/attachments`,
      `/api/clients/${globex}/statement`,
      `/api/invoices/${globexInvoice}/share-link`,
      `/api/invoices/${globexInvoice}/charge`,
      `/api/invoices/${globexInvoice}/autopay`,
    ]) {
      expect((await as("admin").request("GET", path)).status, path).toBe(404);
    }
    expect((await as("admin").request("GET", `/api/invoices/${acmeInvoice}/pdf`)).status).toBe(200);
  });

  it("an employee sees the clients picked for them, read-only", async () => {
    const list = ids((await as("employee").request("GET", "/api/resources/clients")).json.data);
    expect(list).toContain(initech);
    expect(list).not.toContain(globex);
    expect(
      (
        await as("employee").request("PUT", `/api/resources/clients/${initech}`, {
          organization: "Renamed",
        })
      ).status,
    ).toBe(403);
  });

  it("a member who sees specific clients keeps the clients they add", async () => {
    const created = await as("admin").request("POST", "/api/resources/clients", {
      organization: "Umbrella Co.",
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    expect((await as("admin").request("GET", `/api/resources/clients/${id}`)).status).toBe(200);
  });
});

describe("reports and dashboard", () => {
  it("client reports count only visible clients; whole-business reports are refused", async () => {
    const owner = await as("owner").request("GET", "/api/reports/revenue-by-client");
    const ownerLabels = (owner.json.rows as Array<{ label: string }>).map((r) => r.label);
    expect(ownerLabels).toContain("Globex Ltd.");
    const res = await as("admin").request("GET", "/api/reports/revenue-by-client");
    expect(res.status).toBe(200);
    const labels = (res.json.rows as Array<{ label: string }>).map((r) => r.label);
    expect(labels).toContain("Acme Inc.");
    expect(labels).not.toContain("Globex Ltd.");
    const details = await as("admin").request("GET", "/api/reports/invoice-details");
    expect(JSON.stringify(details.json)).not.toContain("Globex");
    expect((await as("admin").request("GET", "/api/reports/profit-loss")).status).toBe(403);
    expect((await as("admin").request("GET", "/api/reports/general-ledger")).status).toBe(403);
  });

  it("the dashboard counts only visible clients' invoices", async () => {
    const all = (await as("owner").request("GET", "/api/dashboard")).json;
    const admin = (await as("admin").request("GET", "/api/dashboard")).json;
    const currency = all.currency as string;
    expect(all.byCurrency[currency].invoicedTotal).toBe(1000);
    expect(admin.byCurrency[currency].invoicedTotal).toBe(100);
  });
});

describe("MCP", () => {
  it("uses the same rules", async () => {
    const list = await mcp("admin", "list_invoices", {});
    expect(list.isError).toBe(false);
    expect(list.text).not.toContain(`"sourceId": "${globexInvoice}"`);
    const clients = await mcp("admin", "list_clients", {});
    expect(clients.text).toContain("Acme Inc.");
    expect(clients.text).not.toContain("Globex Ltd.");
    const get = await mcp("admin", "get_invoice", { sourceId: globexInvoice });
    expect(get.isError).toBe(true);
    const create = await mcp("admin", "create_invoice", {
      body: { clientSourceId: globex, lines: [{ name: "Sneaky", qty: 1, unitCost: 1 }] },
    });
    expect(create.isError).toBe(true);
  });
});

describe("webhooks", () => {
  it("don't send a hidden client's records to a webhook its member set up", async () => {
    const hook = await as("admin").request("POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/freshbos",
      events: ["invoice.create"],
    });
    expect(hook.status).toBe(201);
    const before = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    as("owner");
    const hidden = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: globex,
      lines: [{ name: "Hidden", qty: 1, unitCost: 5 }],
    });
    expect(hidden.status).toBe(201);
    const mid = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    expect(mid.n).toBe(before.n);
    const shown = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Shown", qty: 1, unitCost: 5 }],
    });
    expect(shown.status).toBe(201);
    const after = t.sqlite.prepare("SELECT COUNT(*) AS n FROM webhook_deliveries").get() as {
      n: number;
    };
    expect(after.n).toBe(before.n + 1);
  });
});

describe("default Client Access (Settings → Team)", () => {
  const accessOf = async (email: string) => {
    const list = (await as("owner").request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      clientAccess: unknown;
    }>;
    return list.find((m) => m.email === email)?.clientAccess;
  };

  it("only members who see every client can set it, and it's stored checked", async () => {
    expect(
      (
        await as("admin").request("PUT", "/api/settings/team", {
          defaultClientAccess: { mode: "all", clientIds: [] },
        })
      ).status,
    ).toBe(403);
    const res = await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [acme, acme, 42], extra: true },
    });
    expect(res.status).toBe(200);
    expect((await as("owner").request("GET", "/api/settings/team")).json).toEqual({
      defaultClientAccess: { mode: "specific", clientIds: [acme, "42"] },
    });
    await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: [acme] },
    });
  });

  it("applies when an invite without its own access is accepted", async () => {
    const before = await accessOf("manager@example.com");
    const adminBefore = await accessOf("admin@example.com");
    t.setCookie(owner);
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Default",
      email: "default@example.com",
      role: "manager",
    });
    expect(res.status).toBe(201);
    // Not applied yet: the default is read when the invite is accepted.
    expect(await accessOf("default@example.com")).toEqual({ mode: "all", clientIds: [] });
    await as("owner").request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "all", clientIds: [globex] },
    });
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    const cookie = t.getCookie();
    expect(await accessOf("default@example.com")).toEqual({ mode: "all", clientIds: [globex] });
    // The new member is limited by it straight away.
    t.setCookie(cookie);
    expect((await t.request("GET", `/api/resources/clients/${globex}`)).status).toBe(404);
    // Existing members keep theirs.
    expect(await accessOf("manager@example.com")).toEqual(before);
    expect(await accessOf("admin@example.com")).toEqual(adminBefore);
  });

  it("an invite that sets its own access keeps it", async () => {
    t.setCookie(owner);
    const own = { mode: "specific", clientIds: [initech] };
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Own",
      email: "own@example.com",
      role: "employee",
      clientAccess: own,
    });
    expect(res.status).toBe(201);
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(await accessOf("own@example.com")).toEqual(own);
  });

  it("an access set on a pending invite before it's accepted wins over the default", async () => {
    t.setCookie(owner);
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Edited",
      email: "edited@example.com",
      role: "manager",
    });
    const picked = { mode: "specific", clientIds: [acme, initech] };
    expect(
      (
        await t.request("PUT", `/api/team-members/${res.json.data.sourceId}`, {
          clientAccess: picked,
        })
      ).status,
    ).toBe(200);
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    await t.request("POST", "/api/auth/reset-password", {
      token,
      password: `pw-${crypto.randomUUID()}`,
    });
    expect(await accessOf("edited@example.com")).toEqual(picked);
  });
});
