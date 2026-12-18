/**
 * Time tracking parity (#125): copy the previous week's timesheet, enter time as start and end
 * times (Settings → Time Tracking), and the detailed / grouped / simple invoice formats.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let employeeCookie = "";
let employeeId = "";
let clientId = "";
let assigned = "";
let unassigned = "";
let svcDesign = "";
let svcDev = "";

const as = (cookie: string) => {
  t.setCookie(cookie);
  return t;
};
const post = (cookie: string, path: string, body: unknown) =>
  as(cookie).request("POST", path, body);
const copyWeek = (cookie: string, body: Record<string, unknown>) =>
  post(cookie, "/api/resources/timeEntries/all/actions/copy_previous_week", body);
const listEntries = async () =>
  (await as(ownerCookie).request("GET", "/api/resources/timeEntries?limit=500")).json.data as Array<
    Record<string, any>
  >;

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  clientId = (await post(ownerCookie, "/api/resources/clients", { organization: "Acme Inc." })).json
    .data.sourceId;
  assigned = (
    await post(ownerCookie, "/api/resources/projects", {
      title: "Website",
      clientSourceId: clientId,
      rate: 100,
    })
  ).json.data.sourceId;
  unassigned = (
    await post(ownerCookie, "/api/resources/projects", {
      title: "Mobile App",
      clientSourceId: clientId,
      rate: 100,
    })
  ).json.data.sourceId;
  svcDesign = (await post(ownerCookie, "/api/resources/services", { name: "Design" })).json.data
    .sourceId;
  svcDev = (await post(ownerCookie, "/api/resources/services", { name: "Development" })).json.data
    .sourceId;

  const invite = await post(ownerCookie, "/api/team-members", {
    firstName: "Jane",
    lastName: "Tester",
    email: "employee@example.com",
    role: "employee",
    assignedProjectIds: [assigned],
  });
  expect(invite.status).toBe(201);
  employeeId = invite.json.data.userSourceId;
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
  employeeCookie = t.getCookie();
});

afterAll(() => t?.close());

describe("start and end times", () => {
  it("is a Time Tracking setting, shown to the whole team on the business profile", async () => {
    expect(
      (await as(employeeCookie).request("GET", "/api/business-profile")).json.timeEntryFormat,
    ).toBe("duration");
    const bad = await as(ownerCookie).request("PUT", "/api/settings/time-tracking", {
      entryFormat: "clock",
    });
    expect(bad.status).toBe(400);
    const ok = await as(ownerCookie).request("PUT", "/api/settings/time-tracking", {
      entryFormat: "startEnd",
    });
    expect(ok.status).toBe(200);
    expect(
      (await as(employeeCookie).request("GET", "/api/business-profile")).json.timeEntryFormat,
    ).toBe("startEnd");
  });

  it("logs a start and end time as a start and a duration", async () => {
    const res = await post(employeeCookie, "/api/resources/timeEntries", {
      projectSourceId: assigned,
      date: "2026-03-02",
      startTime: "09:15",
      endTime: "11:45",
      note: "Wireframes",
    });
    expect(res.status).toBe(201);
    const e = res.json.data;
    expect(e.duration).toBe(9000);
    expect(String(e.rawJson.local_started_at)).toBe("2026-03-02T09:15:00");
    expect(e.identitySourceId).toBe(employeeId);

    const upd = await as(employeeCookie).request(
      "PUT",
      `/api/resources/timeEntries/${e.sourceId}`,
      {
        startTime: "1:00 PM",
        endTime: "2:30 PM",
      },
    );
    expect(upd.status).toBe(200);
    expect(upd.json.data.duration).toBe(5400);
    expect(String(upd.json.data.rawJson.local_started_at)).toBe("2026-03-02T13:00:00");
    await as(employeeCookie).request("DELETE", `/api/resources/timeEntries/${e.sourceId}`);
  });

  it("refuses an end time that isn't after the start", async () => {
    const res = await post(ownerCookie, "/api/resources/timeEntries", {
      date: "2026-03-02",
      startTime: "10:00",
      endTime: "09:00",
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.json)).toContain("end time must be after the start");
  });
});

describe("copy previous week", () => {
  it("logs last week's time again a week later, for the member's own timesheet", async () => {
    // Employee: two entries the week of 2026-03-08 (Sunday), one owner entry that week too.
    const mk = async (cookie: string, body: Record<string, unknown>) =>
      (await post(cookie, "/api/resources/timeEntries", body)).json.data;
    const a = await mk(employeeCookie, {
      projectSourceId: assigned,
      serviceSourceId: svcDesign,
      startedAt: "2026-03-09T09:00:00",
      duration: 3600,
      note: "Design review",
    });
    await mk(employeeCookie, {
      projectSourceId: assigned,
      startedAt: "2026-03-11T14:30:00",
      duration: 1800,
      billable: false,
    });
    await mk(ownerCookie, { startedAt: "2026-03-10T12:00:00", duration: 600, note: "Owner" });
    // Billed time copies as new, unbilled time.
    await as(ownerCookie).request(
      "POST",
      `/api/resources/timeEntries/${a.sourceId}/actions/mark_billed`,
      {},
    );

    const res = await copyWeek(employeeCookie, { weekStart: "2026-03-15" });
    expect(res.status).toBe(200);
    expect(res.json.copied).toBe(2);

    const copies = (await listEntries()).filter(
      (e) =>
        String(e.rawJson.local_started_at).slice(0, 10) >= "2026-03-15" &&
        String(e.rawJson.local_started_at).slice(0, 10) <= "2026-03-21",
    );
    expect(copies).toHaveLength(2);
    const byDate = Object.fromEntries(copies.map((e) => [e.rawJson.local_started_at, e]));
    const first = byDate["2026-03-16T09:00:00"];
    expect(first).toBeTruthy();
    expect(first.duration).toBe(3600);
    expect(first.note).toBe("Design review");
    expect(first.serviceSourceId).toBe(svcDesign);
    expect(first.identitySourceId).toBe(employeeId);
    expect(Boolean(first.billed)).toBe(false);
    expect(first.invoiceSourceId ?? null).toBeNull();
    const second = byDate["2026-03-18T14:30:00"];
    expect(Boolean(second.billable)).toBe(false);

    // Copying again into the same week is refused: the week already has time.
    const again = await copyWeek(employeeCookie, { weekStart: "2026-03-15" });
    expect(again.status).toBe(409);
  });

  it("employees always copy their own timesheet", async () => {
    // Asking for someone else's time still copies the employee's own week (2026-03-15's copies).
    const res = await copyWeek(employeeCookie, {
      weekStart: "2026-03-22",
      identitySourceId: "someone-else",
    });
    expect(res.status).toBe(200);
    expect(res.json.copied).toBe(2);
    expect(res.json.data.every((e: any) => e.identitySourceId === employeeId)).toBe(true);
  });

  it("leaves out time on projects the employee is no longer assigned to", async () => {
    await post(ownerCookie, "/api/resources/timeEntries", {
      projectSourceId: unassigned,
      identitySourceId: employeeId,
      startedAt: "2026-04-06T10:00:00",
      duration: 1200,
    });
    await post(employeeCookie, "/api/resources/timeEntries", {
      projectSourceId: assigned,
      startedAt: "2026-04-07T10:00:00",
      duration: 2400,
    });
    const res = await copyWeek(employeeCookie, { weekStart: "2026-04-12" });
    expect(res.status).toBe(200);
    expect(res.json.copied).toBe(1);
    expect(res.json.skipped).toBe(1);
  });

  it("owners copy a team member's week, logged for that member", async () => {
    for (const [pid, day] of [
      [unassigned, "08"],
      [assigned, "09"],
    ])
      await post(ownerCookie, "/api/resources/timeEntries", {
        projectSourceId: pid,
        identitySourceId: employeeId,
        startedAt: `2026-06-${day}T10:00:00`,
        duration: 1800,
      });
    const res = await copyWeek(ownerCookie, {
      weekStart: "2026-06-14",
      identitySourceId: employeeId,
    });
    expect(res.status).toBe(200);
    // Both entries: the owner may use every project.
    expect(res.json.copied).toBe(2);
    expect(res.json.data.every((e: any) => e.identitySourceId === employeeId)).toBe(true);
  });

  it("rejects a bad date and an empty previous week", async () => {
    expect((await copyWeek(ownerCookie, { weekStart: "next week" })).status).toBe(400);
    expect((await copyWeek(ownerCookie, { weekStart: "2030-01-06" })).status).toBe(400);
  });
});

describe("invoice formats", () => {
  let client2 = "";
  let project2 = "";
  beforeAll(async () => {
    client2 = (await post(ownerCookie, "/api/resources/clients", { organization: "Globex Ltd." }))
      .json.data.sourceId;
    project2 = (
      await post(ownerCookie, "/api/resources/projects", {
        title: "Rebrand",
        clientSourceId: client2,
        rate: 120,
      })
    ).json.data.sourceId;
    const log = (svc: string, day: string, duration: number, note: string) =>
      post(ownerCookie, "/api/resources/timeEntries", {
        projectSourceId: project2,
        clientSourceId: client2,
        serviceSourceId: svc,
        startedAt: `2026-05-0${day}T10:00:00`,
        duration,
        note,
      });
    await log(svcDesign, "4", 5400, "Logo sketches"); // 1.5 h
    await log(svcDev, "5", 1200, "Landing page"); // 0.3333 h
    await log(svcDesign, "6", 2700, "Colour palette"); // 0.75 h
  });
  const preview = async (format?: string) => {
    const res = await post(ownerCookie, "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: client2,
      preview: true,
      ...(format ? { format } : {}),
    });
    expect(res.json.ok).toBe(true);
    return res.json.preview as { lines: Array<Record<string, any>>; total: number };
  };

  it("detailed (the default): one line per entry", async () => {
    const p = await preview();
    expect(p.lines.map((l) => [l.qty, l.amount])).toEqual([
      [1.5, 180],
      [0.3333, 40],
      [0.75, 90],
    ]);
    expect(p.total).toBe(310);
  });

  it("grouped: one line per service, listing each entry", async () => {
    const p = await preview("grouped");
    expect(p.lines.map((l) => [l.name, l.qty, l.amount, l.modernTimeEntries.length])).toEqual([
      ["Rebrand — Design", 2.25, 270, 2],
      ["Rebrand — Development", 0.3333, 40, 1],
    ]);
    expect(p.lines[0].description).toBe(
      "2026-05-04 · 1.5 h · Logo sketches\n2026-05-06 · 0.75 h · Colour palette",
    );
  });

  it("simple: one line per project with the total hours", async () => {
    const p = await preview("simple");
    expect(p.lines).toHaveLength(1);
    // 1.5 + 0.3333 + 0.75 = 2.5833 h × 120 = 309.996 → 310.00
    expect([p.lines[0].name, p.lines[0].qty, p.lines[0].amount]).toEqual(["Rebrand", 2.5833, 310]);
    expect(p.lines[0].description).toBe("3 time entries from 2026-05-04 to 2026-05-06");
  });

  it("rejects an unknown format", async () => {
    const res = await post(ownerCookie, "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: client2,
      format: "summary",
    });
    expect(res.status).toBe(400);
  });

  it("a grouped invoice bills every entry, and deleting it unbills them all", async () => {
    const res = await post(ownerCookie, "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: client2,
      format: "grouped",
    });
    expect(res.json.ok).toBe(true);
    const inv = res.json.data;
    expect(inv.lines).toHaveLength(2);
    expect(inv.amount).toBe("310.00");
    const mine = (await listEntries()).filter((e) => e.projectSourceId === project2);
    expect(mine.every((e) => Boolean(e.billed) && e.invoiceSourceId === inv.sourceId)).toBe(true);

    await as(ownerCookie).request("DELETE", `/api/resources/invoices/${inv.sourceId}`);
    const after = (await listEntries()).filter((e) => e.projectSourceId === project2);
    expect(after.every((e) => !e.billed)).toBe(true);
  });
});
