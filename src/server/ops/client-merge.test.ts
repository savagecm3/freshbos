/**
 * Merging two clients (src/server/ops/client-merge.ts): FreshBooks' "move every document to the
 * original client, then delete the duplicate", in one transaction.
 */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { storeSavedCard } from "../payments/saved-cards";
import { resolveMemberPermissions } from "../services/auth-service";
import type { RoleName } from "../services/auth-service";
import { CLIENT_LINKED_TABLES } from "./client-merge";
import { setup } from "./client-portal-test-setup";

/** Globex (the duplicate) gets a record in every table that belongs to a client. */
function addGlobexRecords(t: Awaited<ReturnType<typeof setup>>["t"]) {
  const raw = (extra: Record<string, unknown>) => ({ ...extra });
  t.db
    .insert(schema.expenses)
    .values({
      sourceId: "exp-g1",
      clientSourceId: "c-globex",
      amount: "10.00",
      rawJson: raw({ clientid: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId: "te-g1",
      clientSourceId: "c-globex",
      rawJson: raw({ client_id: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "prj-g1",
      clientSourceId: "c-globex",
      title: "Site",
      rawJson: raw({ client_id: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.retainers)
    .values({ sourceId: "ret-g1", clientSourceId: "c-globex", rawJson: raw({}) })
    .run();
  t.db
    .insert(schema.recurringProfiles)
    .values({
      sourceId: "rec-g1",
      clientSourceId: "c-globex",
      rawJson: raw({ customerid: "c-globex" }),
    })
    .run();
  t.db
    .insert(schema.documentComments)
    .values({
      sourceId: "cm-g1",
      entityType: "invoice",
      entitySourceId: "inv-g1",
      clientSourceId: "c-globex",
      authorType: "client",
      authorName: "Globex",
      body: "Hello",
      createdAt: "2026-11-02T00:00:00.000Z",
    })
    .run();
  t.db
    .update(schema.invoices)
    .set({ rawJson: { customerid: "c-globex", note: "kept" } })
    .where(eq(schema.invoices.sourceId, "inv-g1"))
    .run();
  t.db
    .insert(schema.clientContacts)
    .values([
      // Already on Acme (same address): not added twice.
      { clientSourceId: "c-globex", sourceId: "ct-9", email: "SAM@acme.example.com", rawJson: {} },
      // New, with a source id Acme already uses: moved under a new id.
      {
        clientSourceId: "c-globex",
        sourceId: "ct-1",
        email: "pat@globex.example.com",
        rawJson: {},
      },
    ])
    .run();
  t.db
    .insert(schema.mileageTrips)
    .values({
      sourceId: "trip-g1",
      date: "2026-11-03",
      distance: "12",
      unit: "mi",
      rateId: "US",
      rate: "0.70",
      amount: "8.40",
      currencyCode: "USD",
      clientSourceId: "c-globex",
      expenseSourceId: "exp-g1",
      billable: 1,
      createdAt: "2026-11-03T00:00:00.000Z",
      updatedAt: "2026-11-03T00:00:00.000Z",
    })
    .run();
  t.db
    .insert(schema.clientPortalMembers)
    .values({
      sourceId: "cpm-g1",
      clientSourceId: "c-globex",
      email: "lee@globex.example.com",
      createdAt: "2026-11-01T00:00:00.000Z",
    })
    .run();
}

const count = (t: Awaited<ReturnType<typeof setup>>["t"], sql: string, ...args: unknown[]) =>
  (t.sqlite.prepare(sql).get(...args) as { n: number }).n;

describe("merging clients", () => {
  it("moves every record, contact, card and portal access onto the kept client and deletes the duplicate", async () => {
    const { t, staffCookie, signIn } = await setup();
    addGlobexRecords(t);
    storeSavedCard(t.db, "c-globex", {
      customerId: "cus_test",
      paymentMethodId: "pm_globex",
      brand: "visa",
      last4: "4242",
      expMonth: 1,
      expYear: 2030,
    });
    // Globex's own address is signed in to the portal before the merge.
    const globexBrowser = await signIn("billing@globex.example.com");

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data).toMatchObject({
      sourceId: "c-acme",
      mergedSourceId: "c-globex",
      mergedName: "Globex",
      moved: {
        invoices: 1,
        estimates: 1,
        credits: 1,
        expenses: 1,
        timeEntries: 1,
        projects: 1,
        retainers: 1,
        recurringTemplates: 1,
        comments: 1,
        savedCard: 1,
        portalTeam: 1,
        mileageTrips: 1,
      },
    });
    // pay-g1 and pay-mixed both pointed at an Acme or Globex client; only pay-g1 was Globex's.
    expect(res.json.data.moved.payments).toBe(1);

    for (const [table] of CLIENT_LINKED_TABLES) {
      expect(
        count(t, `SELECT count(*) AS n FROM "${table}" WHERE client_source_id = ?`, "c-globex"),
        table,
      ).toBe(0);
    }
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-acme"),
    ).toBe(5);
    // The FreshBooks client id inside the stored record moved too; the rest of it is kept.
    const inv = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .get();
    expect(inv?.rawJson).toEqual({ customerid: "c-acme", note: "kept" });
    const te = t.db
      .select()
      .from(schema.timeEntries)
      .where(eq(schema.timeEntries.sourceId, "te-g1"))
      .get();
    expect((te!.rawJson as any).client_id).toBe("c-acme");

    // Contacts: no duplicate address, a clashing id renamed, and Globex's own email kept as a contact.
    const contacts = t.db
      .select()
      .from(schema.clientContacts)
      .where(eq(schema.clientContacts.clientSourceId, "c-acme"))
      .all();
    const emails = contacts
      .map((c) => String(c.email).toLowerCase())
      .sort((a, b) => a.localeCompare(b));
    expect(emails).toEqual([
      "billing@globex.example.com",
      "pat@globex.example.com",
      "sam@acme.example.com",
    ]);
    expect(new Set(contacts.map((c) => c.sourceId)).size).toBe(contacts.length);
    expect(
      count(t, "SELECT count(*) AS n FROM client_contacts WHERE client_source_id = ?", "c-globex"),
    ).toBe(0);

    // Saved card and portal team moved.
    expect(
      count(
        t,
        "SELECT count(*) AS n FROM client_payment_methods WHERE client_source_id = ?",
        "c-acme",
      ),
    ).toBe(1);
    expect(
      count(
        t,
        "SELECT count(*) AS n FROM client_portal_members WHERE client_source_id = ?",
        "c-acme",
      ),
    ).toBe(1);

    // The duplicate is deleted and marked as merged.
    const dup = t.db
      .select()
      .from(schema.clients)
      .where(eq(schema.clients.sourceId, "c-globex"))
      .get();
    expect(dup?.visibilityState).toBe(1);
    expect((dup!.rawJson as any).merged_into).toBe("c-acme");

    // Activity log.
    const event = t.sqlite
      .prepare("SELECT payload_json FROM app_events WHERE type = 'clients.merged'")
      .get() as { payload_json: string };
    expect(JSON.parse(event.payload_json)).toMatchObject({
      clientSourceId: "c-acme",
      mergedClientSourceId: "c-globex",
      mergedClientName: "Globex",
    });

    // Globex's portal session carries on, now on the kept client, which shows everything.
    const docs = await globexBrowser.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    expect(docs.json.data.client.name).toBe("Acme Inc.");
    expect(docs.json.data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual([
      "A-001",
      "A-002",
      "G-001",
    ]);

    // A merged client can't be merged again.
    const again = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(again.status).toBe(404);
  });

  it("readdresses the duplicate's drafts to the kept client; sent documents keep what they were issued with", async () => {
    const { t, staffCookie } = await setup();
    t.db
      .update(schema.clients)
      .set({ pStreet: "1 Main St", pCity: "Springfield", pCountry: "US", vatNumber: "VAT-1" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    const issuedTo = {
      organization: "Globex",
      street: "9 Old Rd",
      city: "Shelbyville",
      vatNumber: "OLD-9",
    };
    // inv-g1 (sent) was issued to Globex's old address; add a draft invoice and a draft estimate.
    t.db
      .update(schema.invoices)
      .set({ ...issuedTo, rawJson: { organization: "Globex", street: "9 Old Rd" } })
      .where(eq(schema.invoices.sourceId, "inv-g1"))
      .run();
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-g-draft",
        clientSourceId: "c-globex",
        invoiceNumber: "G-DRAFT",
        status: "draft",
        amount: "10.00",
        ...issuedTo,
        rawJson: { organization: "Globex", street: "9 Old Rd", notes: "kept" },
      })
      .run();
    t.db
      .insert(schema.estimates)
      .values({
        sourceId: "est-g-draft",
        clientSourceId: "c-globex",
        estimateNumber: "E-GDRAFT",
        status: "draft",
        ...issuedTo,
        rawJson: { organization: "Globex" },
      })
      .run();

    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.moved.draftsReaddressed).toBe(2);

    const inv = (id: string) =>
      t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
    const draft = inv("inv-g-draft");
    expect(draft).toMatchObject({
      clientSourceId: "c-acme",
      organization: "Acme Inc.",
      street: "1 Main St",
      city: "Springfield",
      vatNumber: "VAT-1",
    });
    expect(draft.rawJson).toMatchObject({
      organization: "Acme Inc.",
      street: "1 Main St",
      notes: "kept",
      contacts: [{ email: "ap@acme.example.com" }],
    });
    const est = t.db
      .select()
      .from(schema.estimates)
      .where(eq(schema.estimates.sourceId, "est-g-draft"))
      .get()!;
    expect(est).toMatchObject({ organization: "Acme Inc.", street: "1 Main St" });

    // The sent invoice still shows who it was issued to.
    expect(inv("inv-g1")).toMatchObject({ clientSourceId: "c-acme", ...issuedTo });
    expect(inv("inv-g1").rawJson).toMatchObject({ organization: "Globex", street: "9 Old Rd" });
    // Acme's own draft is left alone.
    expect(inv("inv-a3").organization).toBeNull();
  });

  it("keeps the kept client's card when both have one", async () => {
    const { t, staffCookie } = await setup();
    const card = (client: string, pm: string, last4: string) =>
      storeSavedCard(t.db, client, {
        customerId: `cus_${client}`,
        paymentMethodId: pm,
        brand: "visa",
        last4,
        expMonth: 1,
        expYear: 2030,
      });
    card("c-acme", "pm_acme", "1111");
    card("c-globex", "pm_globex", "2222");
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status).toBe(200);
    expect(res.json.data.removedCard).toContain("2222");
    const rows = t.sqlite
      .prepare("SELECT client_source_id, payment_method_id FROM client_payment_methods")
      .all();
    expect(rows).toEqual([{ client_source_id: "c-acme", payment_method_id: "pm_acme" }]);
  });

  it("gives team members' Client Access to the duplicate to the kept client", async () => {
    const { t, staffCookie } = await setup();
    const invite = async (email: string, clientAccess: unknown) => {
      const res = await t.request("POST", "/api/team-members", {
        firstName: "Pat",
        lastName: "Member",
        email,
        role: "employee",
        clientAccess,
      });
      expect(res.status).toBe(201);
    };
    t.setCookie(staffCookie);
    await invite("only-globex@example.com", { mode: "specific", clientIds: ["c-globex"] });
    await invite("both@example.com", { mode: "specific", clientIds: ["c-acme", "c-globex"] });
    await invite("not-globex@example.com", { mode: "all", clientIds: ["c-globex"] });
    await invite("only-acme@example.com", { mode: "specific", clientIds: ["c-acme"] });
    expect(
      (
        await t.request("PUT", "/api/settings/team", {
          defaultClientAccess: { mode: "specific", clientIds: ["c-globex"] },
        })
      ).status,
    ).toBe(200);

    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.data.moved.clientAccess).toBe(3);

    const members = (await t.request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      clientAccess: unknown;
    }>;
    const access = (email: string) => members.find((m) => m.email === email)?.clientAccess;
    expect(access("only-globex@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    expect(access("both@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    expect(access("not-globex@example.com")).toEqual({ mode: "all", clientIds: ["c-acme"] });
    expect(access("only-acme@example.com")).toEqual({ mode: "specific", clientIds: ["c-acme"] });
    const team = (await t.request("GET", "/api/settings/team")).json;
    expect(team.defaultClientAccess).toEqual({ mode: "specific", clientIds: ["c-acme"] });
  });

  it("refuses the same client twice, unknown and deleted clients", async () => {
    const { t, staffCookie } = await setup();
    t.setCookie(staffCookie);
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-acme" }))
        .status,
    ).toBe(400);
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-none" }))
        .status,
    ).toBe(404);
    expect(
      (await t.request("POST", "/api/clients/c-none/merge", { duplicateSourceId: "c-acme" }))
        .status,
    ).toBe(404);
    t.db
      .update(schema.clients)
      .set({ visibilityState: 1 })
      .where(eq(schema.clients.sourceId, "c-globex"))
      .run();
    expect(
      (await t.request("POST", "/api/clients/c-acme/merge", { duplicateSourceId: "c-globex" }))
        .status,
    ).toBe(404);
    // Nothing moved.
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-globex"),
    ).toBe(1);
  });

  it("rolls everything back when a step fails", async () => {
    const { t, staffCookie } = await setup();
    // A trigger makes the last step (deleting the duplicate) fail.
    t.sqlite.exec(`CREATE TRIGGER fail_merge BEFORE UPDATE OF visibility_state ON clients
      BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    t.setCookie(staffCookie);
    const res = await t.request("POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(
      count(t, "SELECT count(*) AS n FROM invoices WHERE client_source_id = ?", "c-globex"),
    ).toBe(1);
    expect(count(t, "SELECT count(*) AS n FROM app_events WHERE type = 'clients.merged'")).toBe(0);
  });

  it("is for owners and admins only", () => {
    const allowed = (role: RoleName) =>
      checkApiEndpointPermission("POST", "/api/clients/c-acme/merge", {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("owner")).toBe(true);
    expect(allowed("admin")).toBe(true);
    for (const role of ["manager", "accountant", "employee", "contractor"] as const)
      expect(allowed(role), role).toBe(false);
  });
});
