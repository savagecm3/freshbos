/**
 * Overpayments become client credit (FreshBooks "Overpayment" credit type, issue #41).
 *
 * Amounts are worked out by hand in the comments. Accounting treatment checked here:
 *  - receive $300 on a $259.05 invoice: Dr Cash 300 / Cr AR 300, then Dr AR 40.95 / Cr Client Credits 40.95
 *  - apply the credit to another invoice: Dr Client Credits / Cr AR (no cash, no income)
 *  - refund the credit: Dr Client Credits / Cr Cash
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { sql } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  listResources,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const AS_OF = { asOf: "2024-12-31" };
const any = (v: unknown) => v as Record<string, any>;

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const db = t.db;
  const client = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  const newInvoice = (amount: number, extra: Record<string, unknown> = {}) =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2024-03-01",
        dueDate: "2024-03-31",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
        ...extra,
      }),
    );
  // The acceptance-criteria invoice: 259.05 owed.
  const inv = newInvoice(259.05);
  const pay = (
    invoiceSourceId: string,
    amount: number,
    date = "2024-03-10",
    extra: Record<string, unknown> = {},
  ) =>
    any(
      createTypedResource(db, "payments", {
        invoiceSourceId,
        amount,
        date,
        type: "Check",
        ...extra,
      }),
    );
  return { db, client, inv, newInvoice, pay };
}
type Ctx = ReturnType<typeof setup>;

const invoice = (db: Ctx["db"], id: string) => any(getResource(db, "invoices", id));
const credit = (db: Ctx["db"], id: string) => any(getResource(db, "creditNotes", id));
const overpaymentCredits = (db: Ctx["db"], all = false) =>
  db
    .select()
    .from(schema.creditNotes)
    .all()
    .filter((c) => c.creditType === "overpayment" && (all || c.visibilityState !== 1));
const clientCredit = (db: Ctx["db"], clientId: string) =>
  (
    any(getResource(db, "clients", clientId)).creditBalanceJson as Array<{
      amount: { amount: string; code: string };
    }>
  ).map((b) => `${b.amount.amount} ${b.amount.code}`);

const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const rowCells = (r: Report, label: string | RegExp) =>
  r.rows.find((x) => (typeof label === "string" ? x.label === label : label.test(x.label)))
    ?.cells ?? [];
const bsLine = (r: Report, label: RegExp) => Number(rowCells(r, label)[0] ?? 0);

async function expectStatus(fn: () => unknown, status: number, message?: RegExp) {
  let err: any;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  expect(err, "expected the call to be refused").toBeTruthy();
  expect(err.status).toBe(status);
  if (message) expect(err.message).toMatch(message);
}

describe("an overpayment becomes client credit", () => {
  it("paying 300.00 on an invoice that owes 259.05 marks it paid and creates a 40.95 Overpayment credit", () => {
    const { db, client, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.outstanding, cur.paidAmount]).toEqual([
      "paid",
      "0.00",
      "300.00",
    ]);

    const credits = overpaymentCredits(db);
    expect(credits).toHaveLength(1);
    const cn = credits[0];
    expect([cn.amount, cn.remainingAmount, cn.currencyCode, cn.clientSourceId, cn.date]).toEqual([
      "40.95",
      "40.95",
      "USD",
      client.sourceId,
      "2024-03-10",
    ]);
    expect(any(cn.rawJson).overpayment_invoice_source_id).toBe(inv.sourceId);
    expect(clientCredit(db, client.sourceId)).toEqual(["40.95 USD"]);
  });

  it("an exact payment creates no credit, and a second payment that tips it over does", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 259.05);
    expect(overpaymentCredits(db)).toHaveLength(0);
    pay(inv.sourceId, 10, "2024-04-02");
    const [cn] = overpaymentCredits(db);
    expect([cn.amount, cn.date]).toEqual(["10.00", "2024-04-02"]);
  });

  it("the credit can be applied to the client's next invoice; both update", async () => {
    const { db, client, inv, newInvoice, pay } = setup();
    pay(inv.sourceId, 300);
    const next = newInvoice(100);
    // No credit picked: apply_credit finds the client's available credit.
    const res = any(await executeResourceAction(db, "invoices", next.sourceId, "apply_credit", {}));
    expect(res.ok).toBe(true);
    expect(res.payment.amount).toBe("40.95");
    expect(res.payment.fromCredit).toBe(true);
    // 100 − 40.95 = 59.05 still owed.
    expect([res.data.paymentStatus, res.data.outstanding]).toEqual(["partial", "59.05"]);
    expect([res.creditNote.paidAmount, res.creditNote.remainingAmount]).toEqual(["40.95", "0.00"]);
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);
    // The overpaid invoice is untouched.
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("paid");
  });
});

describe("the credit follows the payments", () => {
  it("editing the payment resizes the credit, and removes it when nothing is overpaid", () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);

    updateTypedResource(db, "payments", p.sourceId, { amount: 280 });
    // 280 − 259.05 = 20.95
    expect(credit(db, cn.sourceId).amount).toBe("20.95");
    expect(clientCredit(db, client.sourceId)).toEqual(["20.95 USD"]);

    updateTypedResource(db, "payments", p.sourceId, { amount: 250 });
    expect(overpaymentCredits(db)).toHaveLength(0);
    expect(invoice(db, inv.sourceId).outstanding).toBe("9.05");
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);

    // Overpaid again: the same credit comes back (one credit per invoice).
    updateTypedResource(db, "payments", p.sourceId, { amount: 300 });
    const again = overpaymentCredits(db);
    expect(again.map((c) => [c.sourceId, c.amount])).toEqual([[cn.sourceId, "40.95"]]);
    expect(overpaymentCredits(db, true)).toHaveLength(1);
  });

  it("deleting the payment removes an unspent credit", () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
    expect(clientCredit(db, client.sourceId)).toEqual(["0.00 USD"]);
    expect(invoice(db, inv.sourceId).outstanding).toBe("259.05");
  });

  it("moving the payment to another invoice moves the overpayment with it", () => {
    const { db, inv, newInvoice, pay } = setup();
    const other = newInvoice(200);
    const p = pay(inv.sourceId, 300);
    updateTypedResource(db, "payments", p.sourceId, { invoiceSourceId: other.sourceId });
    const credits = overpaymentCredits(db);
    // 300 − 200 = 100, now from the other invoice.
    expect(credits.map((c) => [c.amount, any(c.rawJson).overpayment_invoice_source_id])).toEqual([
      ["100.00", other.sourceId],
    ]);
    expect(invoice(db, inv.sourceId).outstanding).toBe("259.05");
  });

  it("a higher invoice total shrinks the credit; a lower one grows it", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 280 }],
    });
    expect(overpaymentCredits(db)[0].amount).toBe("20.00");
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 250 }],
    });
    expect(overpaymentCredits(db)[0].amount).toBe("50.00");
  });
});

describe("a spent credit can't be taken back", () => {
  async function spent() {
    const ctx = setup();
    const p = ctx.pay(ctx.inv.sourceId, 300);
    const next = ctx.newInvoice(100, { invoiceNumber: "0000042" });
    any(
      await executeResourceAction(ctx.db, "invoices", next.sourceId, "apply_credit", {
        amount: 30,
      }),
    );
    const [cn] = overpaymentCredits(ctx.db);
    return { ...ctx, p, next, cn };
  }

  it("refuses to delete the payment, naming where the credit went, and changes nothing", async () => {
    const { db, inv, p, cn } = await spent();
    await expectStatus(
      () => deleteTypedResource(db, "payments", p.sourceId),
      409,
      /applied to invoice #0000042 \(30\.00 USD\)/,
    );
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("paid");
    expect(any(getResource(db, "payments", p.sourceId)).visibilityState).toBe(0);
    expect([credit(db, cn.sourceId).amount, credit(db, cn.sourceId).remainingAmount]).toEqual([
      "40.95",
      "10.95",
    ]);
  });

  it("refuses an edit that leaves less overpayment than was used, allows one that doesn't", async () => {
    const { db, p, cn } = await spent();
    // 280 → 20.95 overpaid, but 30.00 was used.
    await expectStatus(
      () => updateTypedResource(db, "payments", p.sourceId, { amount: 280 }),
      409,
      /already applied/,
    );
    expect(credit(db, cn.sourceId).amount).toBe("40.95");
    // 290 → 30.95 overpaid ≥ 30.00 used.
    updateTypedResource(db, "payments", p.sourceId, { amount: 290 });
    expect([credit(db, cn.sourceId).amount, credit(db, cn.sourceId).remainingAmount]).toEqual([
      "30.95",
      "0.95",
    ]);
  });

  it("refuses to move the payment away or to raise the invoice total past it", async () => {
    const { db, inv, p, newInvoice } = await spent();
    const other = newInvoice(500);
    await expectStatus(
      () => updateTypedResource(db, "payments", p.sourceId, { invoiceSourceId: other.sourceId }),
      409,
    );
    await expectStatus(
      () =>
        updateTypedResource(db, "invoices", inv.sourceId, {
          lines: [{ name: "Work", qty: 1, unitCost: 290 }],
        }),
      409,
    );
    expect(invoice(db, inv.sourceId).amount).toBe("259.05");
  });

  it("works again once the credit is taken off the other invoice", async () => {
    const { db, p, next } = await spent();
    const creditPay = (listResources(db, "payments") as any[]).find(
      (x) => x.invoiceSourceId === next.sourceId,
    );
    deleteTypedResource(db, "payments", creditPay.sourceId);
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("the credit itself can't be deleted or resized while the invoice is overpaid", async () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);
    await expectStatus(
      () => deleteTypedResource(db, "creditNotes", cn.sourceId),
      409,
      /overpayment on invoice/,
    );
    await expectStatus(
      () => updateTypedResource(db, "creditNotes", cn.sourceId, { amount: 5 }),
      409,
    );
    // The description can still be edited.
    updateTypedResource(db, "creditNotes", cn.sourceId, { description: "Kept for the next order" });
    expect(credit(db, cn.sourceId).description).toBe("Kept for the next order");
  });
});

describe("refunding a credit", () => {
  it("reduces the credit, can't exceed what is left, and blocks taking the overpayment back", async () => {
    const { db, client, inv, pay } = setup();
    const p = pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);

    const res = any(
      await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", {
        amount: 15,
        date: "2024-04-01",
        method: "Check",
      }),
    );
    expect(res.ok).toBe(true);
    // 40.95 − 15 = 25.95
    expect([res.data.paidAmount, res.data.remainingAmount]).toEqual(["15.00", "25.95"]);
    expect(clientCredit(db, client.sourceId)).toEqual(["25.95 USD"]);

    await expectStatus(
      () => executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", { amount: 30 }),
      400,
      /25\.95 USD remaining/,
    );
    await expectStatus(
      () => deleteTypedResource(db, "payments", p.sourceId),
      409,
      /refunded 15\.00 USD/,
    );

    // Undo the refund: the payment can go, and the credit with it.
    const refundId = res.refund.id;
    any(await executeResourceAction(db, "creditNotes", cn.sourceId, "delete_refund", { refundId }));
    deleteTypedResource(db, "payments", p.sourceId);
    expect(overpaymentCredits(db)).toHaveLength(0);
  });

  it("refunds the whole remaining credit by default", async () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const [cn] = overpaymentCredits(db);
    const res = any(
      await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", {
        date: "2024-04-01",
      }),
    );
    expect(res.refund.amount).toBe("40.95");
    expect(res.data.remainingAmount).toBe("0.00");
  });
});

describe("the books", () => {
  // Invoice 259.05 (no tax), paid 300 on 2024-03-10. A second invoice of 100 gets 30 of the credit;
  // 5 of the credit is refunded on 2024-04-01. Left: 40.95 − 30 − 5 = 5.95.
  async function books() {
    const ctx = setup();
    ctx.pay(ctx.inv.sourceId, 300);
    const next = ctx.newInvoice(100);
    const [cn] = overpaymentCredits(ctx.db);
    any(
      await executeResourceAction(ctx.db, "invoices", next.sourceId, "apply_credit", {
        amount: 30,
      }),
    );
    ctx.db
      .update(schema.payments)
      .set({ date: "2024-03-20" })
      .where(sql`from_credit = 1`)
      .run();
    any(
      await executeResourceAction(ctx.db, "creditNotes", cn.sourceId, "refund_credit", {
        amount: 5,
        date: "2024-04-01",
      }),
    );
    return { ...ctx, next, cn };
  }

  it("profit and loss (accrual) only shows the invoices: overpayment and its use are not income", async () => {
    const { db } = await books();
    const pl = runReport(db, "profit-loss", YEAR);
    // 259.05 + 100 = 359.05
    expect(card(pl, "Total Income")).toBe(359.05);
    expect(card(pl, "Net Profit (USD)")).toBe(359.05);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Current Year Earnings/)).toBe(359.05);
  });

  it("balance sheet balances, with the unused credit as a Client Credits liability", async () => {
    const { db } = await books();
    const bs = runReport(db, "balance-sheet", AS_OF);
    // Cash 300 − 5 = 295. AR: invoice 1 settled (0), invoice 2 owes 100 − 30 = 70.
    expect(bsLine(bs, /^Cash/)).toBe(295);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(70);
    expect(bsLine(bs, /^Client Credits/)).toBe(5.95);
    expect(bsLine(bs, /^Total Assets/)).toBe(365);
    // 5.95 + 359.05 = 365
    expect(bsLine(bs, /^Total Liabilities & Equity/)).toBe(365);
    const tb = runReport(db, "trial-balance", AS_OF);
    expect(card(tb, "Total Debits")).toBe(card(tb, "Total Credits"));
  });

  it("before the credit is used, AR is zero and the whole 40.95 is a liability", () => {
    const { db, inv, pay } = setup();
    pay(inv.sourceId, 300);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(card(runReport(db, "accounts-aging", AS_OF), "Total Outstanding")).toBe(0);
  });

  it("aging agrees with Accounts Receivable", async () => {
    const { db } = await books();
    const aging = runReport(db, "accounts-aging", AS_OF);
    expect(card(aging, "Total Outstanding")).toBe(70);
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Accounts Receivable/)).toBe(70);
  });

  it("payments collected and cash basis count the cash once, when it came in", async () => {
    const { db } = await books();
    expect(card(runReport(db, "payments-collected", YEAR), "Total Collected")).toBe(300);
    const cashPl = runReport(db, "profit-loss", { ...YEAR, method: "cash" });
    // The 40.95 paid beyond invoice 1 is client credit, a liability, not income. It becomes
    // income as it pays invoice 2 (30), and refunding 5 of it only reduces the liability:
    // 259.05 + 30 = 289.05. Cash on hand ties: 295 = 289.05 income + 5.95 Client Credits.
    expect(card(cashPl, "Total Income")).toBe(289.05);
    expect(
      card(cashPl, "Total Income") +
        bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/),
    ).toBeCloseTo(bsLine(runReport(db, "balance-sheet", AS_OF), /^Cash/), 2);
    const flow = runReport(db, "cash-flow", YEAR);
    expect(card(flow, "Total Cash In")).toBe(300);
    expect(card(flow, "Total Cash Out")).toBe(5);
  });

  it("the Credit Balance report shows issued, applied, refunded and remaining per client, matching the balance sheet", async () => {
    const { db } = await books();
    const cb = runReport(db, "credit-balance", YEAR);
    expect(rowCells(cb, "Acme Inc.")).toEqual([40.95, 40.95, 30, 5, 5.95]);
    expect(card(cb, "Available Credit")).toBe(
      bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/),
    );
  });

  it("a credit note is still a sales reduction, unlike an overpayment", () => {
    const { db, client, inv, pay } = setup();
    pay(inv.sourceId, 300);
    createTypedResource(db, "creditNotes", {
      clientSourceId: client.sourceId,
      amount: 10,
      date: "2024-06-01",
    });
    // 259.05 − 10 = 249.05
    expect(card(runReport(db, "profit-loss", YEAR), "Total Income")).toBe(249.05);
    // Client Credits: 40.95 + 10 = 50.95
    expect(bsLine(runReport(db, "balance-sheet", AS_OF), /^Client Credits/)).toBe(50.95);
  });
});

describe("currencies", () => {
  it("the credit stays in the invoice's currency and only applies to invoices in that currency", async () => {
    const { db, client, newInvoice, pay } = setup();
    const eur = newInvoice(80, { currencyCode: "EUR" });
    pay(eur.sourceId, 100, "2024-03-10", { currencyCode: "EUR" });
    const [cn] = overpaymentCredits(db);
    expect([cn.amount, cn.currencyCode]).toEqual(["20.00", "EUR"]);
    expect(clientCredit(db, client.sourceId)).toContain("20.00 EUR");

    const usd = newInvoice(50);
    const auto = any(await executeResourceAction(db, "invoices", usd.sourceId, "apply_credit", {}));
    expect(auto.ok).toBe(false);
    await expectStatus(
      () =>
        executeResourceAction(db, "invoices", usd.sourceId, "apply_credit", {
          creditNoteSourceId: cn.sourceId,
        }),
      400,
      /EUR/,
    );

    const eur2 = newInvoice(50, { currencyCode: "EUR" });
    const ok = any(await executeResourceAction(db, "invoices", eur2.sourceId, "apply_credit", {}));
    expect([ok.ok, ok.payment.amount, ok.payment.currencyCode]).toEqual([true, "20.00", "EUR"]);

    // Each currency's books balance on their own.
    const bsEur = runReport(db, "balance-sheet", { currency: "EUR" });
    expect(bsLine(bsEur, /^Client Credits/)).toBe(0);
    expect(bsLine(bsEur, /^Accounts Receivable/)).toBe(30);
    expect(bsLine(bsEur, /^Total Assets/)).toBe(bsLine(bsEur, /^Total Liabilities & Equity/));
  });
});

describe("imported FreshBooks overpayment credits", () => {
  function imported(db: Ctx["db"], clientId: string, invoiceSourceId: string, amount: string) {
    db.insert(schema.creditNotes)
      .values({
        sourceId: "900",
        clientSourceId: clientId,
        creditNumber: "0000900",
        creditType: "overpayment",
        amount,
        paidAmount: "0.00",
        remainingAmount: amount,
        currencyCode: "USD",
        date: "2024-03-10",
        status: "created",
        visibilityState: 0,
        rawJson: {
          credit_type: "Overpayment",
          overpayment_invoice_source_id: invoiceSourceId,
          overpayment_source: "freshbooks",
        },
      })
      .run();
  }

  it("keeps FreshBooks' figures (no second credit) and the books balance either way the payment was recorded", () => {
    const { db, client, inv, pay } = setup();
    // FreshBooks recorded the payment for the invoice amount only; the extra 40.95 is the credit.
    imported(db, client.sourceId, inv.sourceId, "40.95");
    pay(inv.sourceId, 259.05);
    expect(overpaymentCredits(db).map((c) => c.sourceId)).toEqual(["900"]);
    const bs = runReport(db, "balance-sheet", AS_OF);
    // The credit's cash came in on account: Dr Cash 40.95 / Cr Client Credits 40.95.
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
    expect(bsLine(bs, /^Total Assets/)).toBe(bsLine(bs, /^Total Liabilities & Equity/));
    expect(card(runReport(db, "profit-loss", YEAR), "Total Income")).toBe(259.05);
  });

  it("when the imported payment includes the extra, the credit settles the receivable instead", () => {
    const { db, client, inv, pay } = setup();
    imported(db, client.sourceId, inv.sourceId, "40.95");
    pay(inv.sourceId, 300);
    expect(overpaymentCredits(db).map((c) => c.sourceId)).toEqual(["900"]);
    const bs = runReport(db, "balance-sheet", AS_OF);
    expect(bsLine(bs, /^Cash/)).toBe(300);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(40.95);
  });
});
