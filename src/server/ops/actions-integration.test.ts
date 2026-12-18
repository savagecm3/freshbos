/**
 * Actions that other features rely on must get through the action op's allowlist and record checks
 * over HTTP (as the UI calls them), not only when called on the repository directly.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data;
  return { t, client };
}

describe("actions over HTTP", () => {
  it("Generate Invoice Now on a recurring template", async () => {
    const { t, client } = await owner();
    const tpl = (
      await t.request("POST", "/api/resources/recurringProfiles", {
        clientSourceId: client.sourceId,
        nextDate: "2999-01-01",
        amount: 100,
      })
    ).json.data;
    const res = await t.request(
      "POST",
      `/api/resources/recurringProfiles/${tpl.sourceId}/actions/generate_now`,
      {},
    );
    expect(res.status).toBe(200);
    expect(res.json.invoiceSourceId).toBeTruthy();
  });

  it("invoicing a client's unbilled time through timeEntries/all", async () => {
    const { t, client } = await owner();
    await t.request("POST", "/api/resources/timeEntries", {
      clientSourceId: client.sourceId,
      duration: 3600,
    });
    const res = await t.request("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: client.sourceId,
      rate: 100,
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
  });

  it("refunding an overpayment credit, and the 409 when its payment would take back a spent credit", async () => {
    const { t, client } = await owner();
    const inv = (
      await t.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        lines: [{ name: "Work", qty: 1, unitCost: 259.05 }],
      })
    ).json.data;
    const pay = (
      await t.request("POST", "/api/resources/payments", {
        invoiceSourceId: inv.sourceId,
        amount: 300,
      })
    ).json.data;
    const credits = (await t.request("GET", "/api/resources/creditNotes")).json.data as Array<{
      sourceId: string;
      creditType: string;
      amount: string;
    }>;
    const cn = credits.find((c) => c.creditType === "overpayment");
    expect(cn?.amount).toBe("40.95");
    const refund = await t.request(
      "POST",
      `/api/resources/creditNotes/${cn!.sourceId}/actions/refund_credit`,
      { amount: 10 },
    );
    expect(refund.status).toBe(200);
    expect(refund.json.data.remainingAmount).toBe("30.95");
    // refund_credit only exists on credits.
    expect(
      (
        await t.request("POST", `/api/resources/invoices/${inv.sourceId}/actions/refund_credit`, {
          amount: 1,
        })
      ).status,
    ).toBe(400);
    const del = await t.request("DELETE", `/api/resources/payments/${pay.sourceId}`);
    expect(del.status).toBe(409);
    expect(String(del.json.error)).toMatch(/refunded 10\.00/);
  });

  it("still refuses actions nobody implements", async () => {
    const { t, client } = await owner();
    expect(
      (
        await t.request(
          "POST",
          `/api/resources/clients/${client.sourceId}/actions/launch_rockets`,
          {},
        )
      ).status,
    ).toBe(400);
  });
});
