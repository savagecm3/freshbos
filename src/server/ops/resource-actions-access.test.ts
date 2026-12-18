/**
 * Access control for the generic resource write endpoints, mainly the actions endpoint
 * (POST /api/resources/:resource/:sourceId/actions/:action).
 *
 * RBAC is checked against the URL's `:resource` (checkApiEndpointPermission), but several actions in
 * executeSyncResourceAction (src/server/repositories/resources.ts) ignore `resource` and always act on
 * estimates / invoices / credit notes: `accept`, `decline`, `convert_to_invoice`, `apply_credit` and
 * `generate_invoice`. A contractor or employee (time tracking module only) can therefore call
 * /api/resources/timeEntries/<estimateId>/actions/convert_to_invoice and create an invoice, accept or
 * decline an estimate, or apply a client's credit to an invoice, none of which their role allows.
 *
 * Fixed in domain-resources.ts: each such action is limited to its own resource and also needs the
 * invoice permission; an update that sets the deleted state goes through DELETE's checks.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function ownerAndMember(role: string) {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  const estimate = (
    await t.request("POST", "/api/resources/estimates", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Build", qty: 1, unitCost: 500 }],
    })
  ).json.data;
  const invite = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    email: "casey@example.com",
    role,
  });
  expect(invite.status).toBe(201);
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
  const memberCookie = t.getCookie();
  expect(memberCookie).toBeTruthy();
  return { t, ownerCookie, memberCookie, client, estimate };
}

const countInvoices = (app: NonNullable<typeof t>) =>
  (app.sqlite.prepare("select count(*) as n from invoices").get() as { n: number }).n;

describe("resource actions respect the role of the resource they act on", () => {
  it("baseline: a contractor cannot convert an estimate through the estimates URL", async () => {
    const { t, estimate } = await ownerAndMember("contractor");
    const res = await t.request(
      "POST",
      `/api/resources/estimates/${estimate.sourceId}/actions/convert_to_invoice`,
      {},
    );
    expect(res.status).toBe(403);
    expect(countInvoices(t)).toBe(0);
  });

  // Was a bug (high): convert_to_invoice ignores :resource, so a contractor creates an invoice.
  it("a contractor cannot convert an estimate to an invoice through the timeEntries URL", async () => {
    const { t, estimate } = await ownerAndMember("contractor");
    const res = await t.request(
      "POST",
      `/api/resources/timeEntries/${estimate.sourceId}/actions/convert_to_invoice`,
      {},
    );
    expect(countInvoices(t)).toBe(0);
    expect(res.status).not.toBe(200);
  });

  // Was a bug (high): accept ignores :resource, so an employee accepts a client's estimate.
  it("an employee cannot accept an estimate through the clients URL", async () => {
    const { t, ownerCookie, estimate } = await ownerAndMember("employee");
    await t.request("POST", `/api/resources/clients/${estimate.sourceId}/actions/accept`, {});
    t.setCookie(ownerCookie);
    const after = (await t.request("GET", `/api/resources/estimates/${estimate.sourceId}`)).json
      .data;
    expect(after.accepted).not.toBe(true);
  });

  // Was a bug (high): apply_credit ignores :resource, so a contractor moves client credit onto an invoice.
  it("a contractor cannot apply a credit note to an invoice through the projects URL", async () => {
    const { t, ownerCookie, memberCookie, client } = await ownerAndMember("contractor");
    t.setCookie(ownerCookie);
    const invoice = (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        lines: [{ name: "A", qty: 1, unitCost: 40 }],
      })
    ).json.data;
    const credit = (
      await t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: client.sourceId,
        amount: 25,
      })
    ).json.data;

    t.setCookie(memberCookie);
    await t.request("POST", "/api/resources/projects/1/actions/apply_credit", {
      invoiceSourceId: invoice.sourceId,
      creditNoteSourceId: credit.sourceId,
    });

    t.setCookie(ownerCookie);
    const after = (await t.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(after.paidAmount).toBe("0.00");
  });

  // Was a bug (high): generate_invoice is reachable with only the time tracking module.
  it("a contractor cannot create an invoice from time entries", async () => {
    const { t } = await ownerAndMember("contractor");
    const entry = (
      await t.request("POST", "/api/resources/timeEntries", { duration: 3600, note: "Work" })
    ).json.data;
    expect(entry.sourceId).toBeTruthy();
    await t.request(
      "POST",
      `/api/resources/timeEntries/${entry.sourceId}/actions/generate_invoice`,
      { rate: 100 },
    );
    expect(countInvoices(t)).toBe(0);
  });
});

describe("soft-deleting through an update", () => {
  // Was a bug (medium): PUT /api/resources/:resource/:id accepts
  // `visibilityState: 1` (deleted). That is a DELETE in disguise: it skips the canDeleteRecords check
  // in checkApiEndpointPermission (managers and accountants may not delete) and the "invoice has
  // payments" 409 guard in deleteTypedResourceImpl. (updateTypedResourceImpl, `case "invoices"`
  // ~line 4206 and `case "payments"` ~line 4461 in src/server/repositories/resources.ts.)
  it("a manager cannot delete an invoice by setting visibilityState to 1", async () => {
    const { t, ownerCookie } = await ownerAndMember("manager");
    const invoice = (
      await t.request("POST", "/api/resources/invoices", {
        status: "sent",
        lines: [{ name: "A", qty: 1, unitCost: 40 }],
      })
    ).json.data;
    expect(invoice.sourceId).toBeTruthy();
    expect((await t.request("DELETE", `/api/resources/invoices/${invoice.sourceId}`)).status).toBe(
      403,
    );
    await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, { visibilityState: 1 });
    t.setCookie(ownerCookie);
    const after = (await t.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(after.visibilityState).not.toBe(1);
  });

  it("an invoice with payments cannot be deleted by setting visibilityState to 1", async () => {
    const { t, ownerCookie } = await ownerAndMember("employee");
    t.setCookie(ownerCookie);
    const invoice = (
      await t.request("POST", "/api/resources/invoices", {
        status: "sent",
        lines: [{ name: "A", qty: 1, unitCost: 40 }],
      })
    ).json.data;
    await t.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: 40,
    });
    expect((await t.request("DELETE", `/api/resources/invoices/${invoice.sourceId}`)).status).toBe(
      409,
    );
    await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, { vis_state: 1 });
    const after = (await t.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(after.visibilityState).not.toBe(1);
  });
});
