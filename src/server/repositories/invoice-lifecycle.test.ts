/**
 * Money and status rules for invoices, estimates, credit notes, payments and client balances,
 * exercised through the repository layer against an in-memory database.
 *
 * Every expected amount is worked out by hand in the comments (cents, half away from zero),
 * never copied from what the code returned.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const PAST = "2000-01-31";
const FUTURE = "2999-12-31";

function setup(baseCurrency = "USD", rawJson: Record<string, unknown> = {}) {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency, rawJson })
    .run();
  return t.db;
}

type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const invoice = (db: Db, id: string) => any(getResource(db, "invoices", id));
const creditNote = (db: Db, id: string) => any(getResource(db, "creditNotes", id));
const client = (db: Db, id: string) => any(getResource(db, "clients", id));
const newClient = (db: Db, extra: Record<string, unknown> = {}) =>
  any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      ...extra,
    }),
  );
const newInvoice = (db: Db, body: Record<string, unknown>) =>
  any(createTypedResource(db, "invoices", body));
const pay = (db: Db, body: Record<string, unknown>) =>
  any(createTypedResource(db, "payments", body));
const balance = (list: unknown) =>
  (list as Array<{ amount: { amount: string; code: string } }>).map(
    (b) => `${b.amount.amount} ${b.amount.code}`,
  );

describe("invoice totals", () => {
  it("sums line subtotals, then adds tax per line", () => {
    const db = setup();
    // 2 × 12.50 = 25.00 (+13% = 3.25); 3 × 9.99 = 29.97 (+13% = 3.8961 -> 3.90); 1 × 5 untaxed.
    const inv = newInvoice(db, {
      lines: [
        { name: "Design", qty: 2, unitCost: 12.5, taxName1: "HST", taxPercent1: 13 },
        { name: "Hosting", qty: 3, unitCost: 9.99, taxName1: "HST", taxPercent1: 13 },
        { name: "Stickers", qty: 1, unitCost: 5 },
      ],
    });
    expect(inv.lines.map((l: any) => [l.amount, l.taxAmount1])).toEqual([
      ["25.00", "3.25"],
      ["29.97", "3.90"],
      ["5.00", "0.00"],
    ]);
    expect(inv.taxTotal).toBe("7.15");
    // 25 + 29.97 + 5 + 7.15
    expect(inv.amount).toBe("67.12");
    expect(inv.outstanding).toBe("67.12");
    expect(inv.paidAmount).toBe("0.00");
    expect(inv.discountTotal).toBe("0.00");
  });

  it("rounds tax per line, half away from zero (not banker's rounding)", () => {
    const db = setup();
    // 0.50 × 5% = 0.025 -> 0.03 (banker's would give 0.02). 2.50 × 5% = 0.125 -> 0.13.
    const inv = newInvoice(db, {
      lines: [
        { name: "A", qty: 1, unitCost: 0.5, taxName1: "GST", taxPercent1: 5 },
        { name: "B", qty: 1, unitCost: 2.5, taxName1: "GST", taxPercent1: 5 },
      ],
    });
    expect(inv.lines.map((l: any) => l.taxAmount1)).toEqual(["0.03", "0.13"]);
    expect(inv.amount).toBe("3.16");
  });

  it("rounds each line subtotal to the cent before tax (qty × unit cost)", () => {
    const db = setup();
    // 1.5 h × 33.33 = 49.995 -> 50.00; 0.333 × 10 = 3.33.
    const inv = newInvoice(db, {
      lines: [
        { name: "Consulting", qty: 1.5, unitCost: 33.33 },
        { name: "Fraction", qty: 0.333, unitCost: 10 },
      ],
    });
    expect(inv.lines.map((l: any) => l.amount)).toEqual(["50.00", "3.33"]);
    expect(inv.amount).toBe("53.33");
  });

  it("applies two independent taxes on the same base", () => {
    const db = setup();
    // 100 × 5% = 5.00, 100 × 9.975% = 9.975 -> 9.98 (not compounded).
    const inv = newInvoice(db, {
      lines: [
        {
          name: "Service",
          qty: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "QST",
          taxPercent2: 9.975,
        },
      ],
    });
    expect([inv.lines[0].taxAmount1, inv.lines[0].taxAmount2]).toEqual(["5.00", "9.98"]);
    expect(inv.taxTotal).toBe("14.98");
    expect(inv.amount).toBe("114.98");
  });

  it("compounds the second tax on top of the first when asked", () => {
    const db = setup();
    // Tax 2 base = 100 + 5 = 105; 105 × 9.975% = 10.47375 -> 10.47.
    const inv = newInvoice(db, {
      lines: [
        {
          name: "Service",
          qty: 1,
          unitCost: 100,
          taxName1: "GST",
          taxPercent1: 5,
          taxName2: "QST",
          taxPercent2: 9.975,
          compoundedTax: true,
        },
      ],
    });
    expect([inv.lines[0].taxAmount1, inv.lines[0].taxAmount2]).toEqual(["5.00", "10.47"]);
    expect(inv.lines[0].compoundedTax).toBe(true);
    expect(inv.amount).toBe("115.47");
  });

  it("applies a percentage discount before tax and allocates it across lines in whole cents", () => {
    const db = setup();
    // Subtotal 30.00 + 70.01 = 100.01. 15% = 15.0015 -> 15.00 discount.
    // Allocation: 30.00 share = 4.4996 -> 4.49 + remainder, 70.01 share = 10.5004 -> 10.50.
    // Floors 449 + 1050 = 1499, 1 cent left goes to the larger remainder (line 1: .96 vs .04) -> 4.50 / 10.50.
    // Taxable: 25.50 and 59.51. Tax 10%: 2.55 and 5.951 -> 5.95. Tax total 8.50.
    const inv = newInvoice(db, {
      discountValue: 15,
      lines: [
        { name: "A", qty: 1, unitCost: 30, taxName1: "VAT", taxPercent1: 10 },
        { name: "B", qty: 1, unitCost: 70.01, taxName1: "VAT", taxPercent1: 10 },
      ],
    });
    expect(inv.discountValue).toBe("15");
    expect(inv.discountTotal).toBe("-15.00");
    expect(inv.lines.map((l: any) => l.taxAmount1)).toEqual(["2.55", "5.95"]);
    expect(inv.taxTotal).toBe("8.50");
    // 100.01 − 15.00 + 8.50
    expect(inv.amount).toBe("93.51");
  });

  it("accepts a fixed discount amount and caps any discount at the subtotal", () => {
    const db = setup();
    const fixed = newInvoice(db, {
      discountTotal: 12.34,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    expect(fixed.discountTotal).toBe("-12.34");
    expect(fixed.amount).toBe("87.66");

    // A 150% discount can never make the invoice negative.
    const capped = newInvoice(db, {
      discountValue: 150,
      lines: [{ name: "A", qty: 1, unitCost: 40, taxName1: "VAT", taxPercent1: 20 }],
    });
    expect(capped.discountTotal).toBe("-40.00");
    expect(capped.taxTotal).toBe("0.00");
    expect(capped.amount).toBe("0.00");
  });

  it("supports negative (credit) lines and never produces a negative total", () => {
    const db = setup();
    const withCredit = newInvoice(db, {
      lines: [
        { name: "Work", qty: 1, unitCost: 100 },
        { name: "Goodwill credit", qty: 1, unitCost: -25 },
      ],
    });
    expect(withCredit.amount).toBe("75.00");

    const allCredit = newInvoice(db, { lines: [{ name: "Refund", qty: 1, unitCost: -10 }] });
    expect(allCredit.amount).toBe("0.00");
  });

  it("drops empty lines and turns a bare amount into a single line", () => {
    const db = setup();
    const inv = newInvoice(db, {
      lines: [
        { name: "", description: "", qty: 1, unitCost: 0 },
        { name: "Real", qty: 2, unitCost: 4 },
      ],
    });
    expect(inv.lines).toHaveLength(1);
    expect(inv.amount).toBe("8.00");

    const bare = newInvoice(db, { amount: 250, description: "Retainer" });
    expect(bare.lines).toHaveLength(1);
    expect(bare.lines[0].name).toBe("Retainer");
    expect(bare.amount).toBe("250.00");
  });

  it("numbers invoices sequentially and always generates the ID server-side", () => {
    const db = setup();
    const a = newInvoice(db, { sourceId: "999", lines: [{ name: "A", qty: 1, unitCost: 1 }] });
    const b = newInvoice(db, { lines: [{ name: "B", qty: 1, unitCost: 1 }] });
    expect(a.sourceId).not.toBe("999");
    expect(Number(b.sourceId)).toBe(Number(a.sourceId) + 1);
    expect(a.invoiceNumber).not.toBe(b.invoiceNumber);
  });

  it("recomputes totals when lines are edited and keeps payments already recorded", () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    pay(db, { invoiceSourceId: inv.sourceId, amount: 40 });
    const updated = any(
      updateTypedResource(db, "invoices", inv.sourceId, {
        lines: [{ name: "A", qty: 2, unitCost: 100, taxName1: "VAT", taxPercent1: 10 }],
      }),
    );
    // 200 + 20 tax = 220, 40 already paid.
    expect(updated.amount).toBe("220.00");
    expect(updated.paidAmount).toBe("40.00");
    expect(updated.outstanding).toBe("180.00");
    expect(updated.paymentStatus).toBe("partial");
  });

  it("uses the client's currency when the invoice does not name one", () => {
    const db = setup("USD");
    const c = newClient(db, { currencyCode: "EUR" });
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    expect(inv.currencyCode).toBe("EUR");
    const noClient = newInvoice(db, { lines: [{ name: "A", qty: 1, unitCost: 10 }] });
    expect(noClient.currencyCode).toBe("USD");
  });
});

describe("invoice status", () => {
  it("starts as a draft unless created as sent; a sent invoice past its due date is overdue", () => {
    const db = setup();
    const draft = newInvoice(db, { dueDate: PAST, lines: [{ name: "A", qty: 1, unitCost: 10 }] });
    expect([draft.status, draft.v3Status, draft.displayStatus, draft.paymentStatus]).toEqual([
      "draft",
      "draft",
      "draft",
      "unpaid",
    ]);

    const sent = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    expect([sent.v3Status, sent.displayStatus]).toEqual(["sent", "sent"]);

    const late = newInvoice(db, {
      status: "sent",
      createDate: PAST,
      dueDate: PAST,
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    expect([late.v3Status, late.displayStatus]).toEqual(["overdue", "sent"]);
  });

  it("mark_sent moves a draft to sent (or overdue when past due)", async () => {
    const db = setup();
    const a = newInvoice(db, { dueDate: FUTURE, lines: [{ name: "A", qty: 1, unitCost: 10 }] });
    const res = any(await executeResourceAction(db, "invoices", a.sourceId, "mark_sent"));
    expect(res.ok).toBe(true);
    expect([res.data.v3Status, res.data.displayStatus, res.data.sentId]).toEqual([
      "sent",
      "sent",
      "1",
    ]);

    const b = newInvoice(db, {
      createDate: PAST,
      dueDate: PAST,
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    const late = any(await executeResourceAction(db, "invoices", b.sourceId, "mark_sent"));
    expect(late.data.v3Status).toBe("overdue");

    expect(any(await executeResourceAction(db, "invoices", "404", "mark_sent")).ok).toBe(false);
  });

  it("goes unpaid -> partial -> paid as payments arrive, and back when a payment is deleted", () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });

    const p1 = pay(db, { invoiceSourceId: inv.sourceId, amount: 30.1, date: "2024-05-01" });
    let cur = invoice(db, inv.sourceId);
    expect([
      cur.paymentStatus,
      cur.v3Status,
      cur.paidAmount,
      cur.outstanding,
      cur.datePaid,
    ]).toEqual(["partial", "partial", "30.10", "69.90", null]);

    pay(db, { invoiceSourceId: inv.sourceId, amount: 69.9, date: "2024-05-03" });
    cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.v3Status, cur.status, cur.paidAmount, cur.outstanding]).toEqual([
      "paid",
      "paid",
      "paid",
      "100.00",
      "0.00",
    ]);
    // The paid date is the latest payment's date.
    expect(cur.datePaid).toBe("2024-05-03");

    deleteTypedResource(db, "payments", p1.sourceId);
    cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.paidAmount, cur.outstanding, cur.datePaid]).toEqual([
      "partial",
      "69.90",
      "30.10",
      null,
    ]);
  });

  it("a partially paid invoice past its due date is overdue; a paid one never is", () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      createDate: PAST,
      dueDate: PAST,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    pay(db, { invoiceSourceId: inv.sourceId, amount: 50 });
    expect(invoice(db, inv.sourceId).v3Status).toBe("overdue");
    pay(db, { invoiceSourceId: inv.sourceId, amount: 50 });
    expect(invoice(db, inv.sourceId).v3Status).toBe("paid");
  });

  it("a payment on a draft invoice marks it sent", () => {
    const db = setup();
    const inv = newInvoice(db, { dueDate: FUTURE, lines: [{ name: "A", qty: 1, unitCost: 100 }] });
    pay(db, { invoiceSourceId: inv.sourceId, amount: 10 });
    const cur = invoice(db, inv.sourceId);
    expect(cur.displayStatus).toBe("sent");
    expect(cur.paymentStatus).toBe("partial");
  });

  it("records an overpayment as paid and flags the excess", () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    const p = pay(db, { invoiceSourceId: inv.sourceId, amount: 120 });
    expect(p.rawJson.overpaid_amount).toBe("20.00");
    const cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.outstanding]).toEqual(["paid", "0.00"]);
  });

  it("archive hides an invoice from balances, restore brings it back", async () => {
    const db = setup();
    const c = newClient(db);
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 80 }],
    });
    expect(balance(client(db, c.sourceId).outstandingBalanceJson)).toEqual(["80.00 USD"]);

    await executeResourceAction(db, "invoices", inv.sourceId, "archive");
    expect(invoice(db, inv.sourceId).visibilityState).toBe(2);
    expect(balance(client(db, c.sourceId).outstandingBalanceJson)).toEqual(["0.00 USD"]);

    await executeResourceAction(db, "invoices", inv.sourceId, "restore");
    expect(invoice(db, inv.sourceId).visibilityState).toBe(0);
    expect(balance(client(db, c.sourceId).outstandingBalanceJson)).toEqual(["80.00 USD"]);
  });

  it("deleting is refused while payments exist, allowed after they are removed, and undelete restores the status", async () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 50 }],
    });
    const p = pay(db, { invoiceSourceId: inv.sourceId, amount: 10 });
    expect(() => deleteTypedResource(db, "invoices", inv.sourceId)).toThrow(/payments recorded/);
    expect(invoice(db, inv.sourceId).visibilityState).toBe(0);

    deleteTypedResource(db, "payments", p.sourceId);
    deleteTypedResource(db, "invoices", inv.sourceId);
    expect([invoice(db, inv.sourceId).visibilityState, invoice(db, inv.sourceId).status]).toEqual([
      1,
      "deleted",
    ]);

    await executeResourceAction(db, "invoices", inv.sourceId, "undelete");
    const back = invoice(db, inv.sourceId);
    expect(back.visibilityState).toBe(0);
    expect(back.status).toBe("sent");
  });
});

describe("payments", () => {
  it("rejects zero, negative and non-numeric amounts and unknown invoices", () => {
    const db = setup();
    const inv = newInvoice(db, { status: "sent", lines: [{ name: "A", qty: 1, unitCost: 10 }] });
    for (const amount of [0, -5, undefined]) {
      expect(() => pay(db, { invoiceSourceId: inv.sourceId, amount })).toThrow(/greater than 0/);
    }
    expect(() => pay(db, { invoiceSourceId: inv.sourceId, amount: "abc" })).toThrow(/amount/);
    expect(() => pay(db, { invoiceSourceId: "does-not-exist", amount: 5 })).toThrow(
      /Invoice not found/,
    );
    const p = pay(db, { invoiceSourceId: inv.sourceId, amount: 5 });
    expect(() => updateTypedResource(db, "payments", p.sourceId, { amount: 0 })).toThrow(
      /greater than 0/,
    );
    expect(invoice(db, inv.sourceId).paidAmount).toBe("5.00");
  });

  it("rounds the stored amount to the cent and inherits the invoice's currency and client", () => {
    const db = setup("USD");
    const c = newClient(db, { currencyCode: "CAD" });
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      lines: [{ name: "A", qty: 1, unitCost: 10 }],
    });
    const p = pay(db, { invoiceSourceId: inv.sourceId, amount: "3.335" });
    expect(p.amount).toBe("3.34");
    expect(p.currencyCode).toBe("CAD");
    expect(p.clientSourceId).toBe(c.sourceId);
    expect(p.type).toBe("Check");
  });

  it("editing a payment amount updates the invoice balance", () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    const p = pay(db, { invoiceSourceId: inv.sourceId, amount: 100 });
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("paid");
    updateTypedResource(db, "payments", p.sourceId, { amount: 60 });
    const cur = invoice(db, inv.sourceId);
    expect([cur.paymentStatus, cur.paidAmount, cur.outstanding]).toEqual([
      "partial",
      "60.00",
      "40.00",
    ]);
  });
});

describe("client balances", () => {
  it("tracks outstanding, overdue, draft, credit and grand total per currency", () => {
    const db = setup("USD");
    const c = newClient(db);
    newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    const late = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: PAST,
      dueDate: PAST,
      lines: [{ name: "B", qty: 1, unitCost: 40 }],
    });
    newInvoice(db, { clientSourceId: c.sourceId, lines: [{ name: "Draft", qty: 1, unitCost: 7 }] });
    newInvoice(db, {
      clientSourceId: c.sourceId,
      currencyCode: "EUR",
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "C", qty: 1, unitCost: 15 }],
    });
    pay(db, { invoiceSourceId: late.sourceId, amount: 10 });
    createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 5 });

    const cur = client(db, c.sourceId);
    // Outstanding: 100 + (40 − 10) in USD, 15 in EUR. Drafts never count as outstanding.
    expect(balance(cur.outstandingBalanceJson).sort()).toEqual(["130.00 USD", "15.00 EUR"].sort());
    expect(balance(cur.overdueBalanceJson)).toEqual(["30.00 USD"]);
    expect(balance(cur.draftBalanceJson)).toEqual(["7.00 USD"]);
    expect(balance(cur.creditBalanceJson)).toEqual(["5.00 USD"]);
    expect(balance(cur.grandTotalBalanceJson).sort()).toEqual(["140.00 USD", "15.00 EUR"].sort());
  });

  it("drops a deleted invoice from the client's balances", () => {
    const db = setup();
    const c = newClient(db);
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    deleteTypedResource(db, "invoices", inv.sourceId);
    expect(balance(client(db, c.sourceId).outstandingBalanceJson)).toEqual(["0.00 USD"]);
    expect(balance(client(db, c.sourceId).grandTotalBalanceJson)).toEqual(["0.00 USD"]);
  });
});

describe("credit notes", () => {
  it("computes the credit total like an invoice and starts with the full amount remaining", () => {
    const db = setup();
    // 2 × 15 = 30, 10% discount = 3 -> 27, +5% tax = 1.35 -> 28.35.
    const cn = any(
      createTypedResource(db, "creditNotes", {
        discountValue: 10,
        lines: [{ name: "Refund", qty: 2, unitCost: 15, taxName1: "GST", taxPercent1: 5 }],
      }),
    );
    expect(cn.amount).toBe("28.35");
    expect(cn.remainingAmount).toBe("28.35");
    expect(cn.paidAmount).toBe("0.00");
  });

  it("apply_credit pays an invoice up to the smaller of the credit and the balance", async () => {
    const db = setup();
    const c = newClient(db);
    const cn = any(
      createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 30 }),
    );
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 20 }],
    });

    const res = any(await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {}));
    expect(res.ok).toBe(true);
    expect(res.payment.amount).toBe("20.00");
    expect(res.payment.fromCredit).toBe(true);
    expect(res.payment.type).toBe("Credit");
    expect([res.data.paymentStatus, res.data.outstanding]).toEqual(["paid", "0.00"]);
    expect([res.creditNote.paidAmount, res.creditNote.remainingAmount]).toEqual(["20.00", "10.00"]);
    expect(balance(client(db, c.sourceId).creditBalanceJson)).toEqual(["10.00 USD"]);

    // A second invoice can use the remaining 10.
    const inv2 = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "B", qty: 1, unitCost: 50 }],
    });
    const res2 = any(
      await executeResourceAction(db, "creditNotes", cn.sourceId, "apply_credit", {
        invoiceSourceId: inv2.sourceId,
        amount: 999,
      }),
    );
    expect(res2.payment.amount).toBe("10.00");
    expect(res2.creditNote.remainingAmount).toBe("0.00");
    expect([res2.data.paymentStatus, res2.data.outstanding]).toEqual(["partial", "40.00"]);

    // Nothing left to apply.
    const inv3 = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      lines: [{ name: "C", qty: 1, unitCost: 5 }],
    });
    const res3 = any(
      await executeResourceAction(db, "invoices", inv3.sourceId, "apply_credit", {}),
    );
    expect(res3.ok).toBe(false);
  });

  it("deleting the credit payment gives the credit back and reopens the invoice", async () => {
    const db = setup();
    const c = newClient(db);
    const cn = any(
      createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 30 }),
    );
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      dueDate: FUTURE,
      lines: [{ name: "A", qty: 1, unitCost: 20 }],
    });
    const res = any(await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {}));
    deleteTypedResource(db, "payments", res.payment.sourceId);
    expect(creditNote(db, cn.sourceId).remainingAmount).toBe("30.00");
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("unpaid");
    expect(invoice(db, inv.sourceId).outstanding).toBe("20.00");
  });

  it("refuses a credit payment larger than the credit, in another currency, or beyond the invoice balance", () => {
    const db = setup("USD");
    const c = newClient(db);
    const cn = any(
      createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 30 }),
    );
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    const small = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      lines: [{ name: "B", qty: 1, unitCost: 10 }],
    });
    const eur = newInvoice(db, {
      clientSourceId: c.sourceId,
      currencyCode: "EUR",
      status: "sent",
      lines: [{ name: "C", qty: 1, unitCost: 100 }],
    });

    expect(() =>
      pay(db, { invoiceSourceId: inv.sourceId, creditNoteSourceId: cn.sourceId, amount: 30.01 }),
    ).toThrow(/only has 30.00 remaining/);
    expect(() =>
      pay(db, { invoiceSourceId: eur.sourceId, creditNoteSourceId: cn.sourceId, amount: 5 }),
    ).toThrow(/credit is in USD, not EUR/);
    expect(() =>
      pay(db, { invoiceSourceId: small.sourceId, creditNoteSourceId: cn.sourceId, amount: 11 }),
    ).toThrow(/only has 10.00 outstanding/);
    expect(() =>
      pay(db, { invoiceSourceId: inv.sourceId, creditNoteSourceId: "nope", amount: 1 }),
    ).toThrow(/Credit note not found/);
    expect(creditNote(db, cn.sourceId).remainingAmount).toBe("30.00");
  });

  it("a deleted credit note can no longer be spent and leaves the client's credit balance", () => {
    const db = setup();
    const c = newClient(db);
    const cn = any(
      createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 30 }),
    );
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      status: "sent",
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    deleteTypedResource(db, "creditNotes", cn.sourceId);
    expect(balance(client(db, c.sourceId).creditBalanceJson)).toEqual(["0.00 USD"]);
    expect(() =>
      pay(db, { invoiceSourceId: inv.sourceId, creditNoteSourceId: cn.sourceId, amount: 5 }),
    ).toThrow(/Credit note not found/);
  });
});

describe("estimates", () => {
  const lines = [
    {
      name: "Build",
      qty: 3,
      unitCost: 10,
      taxName1: "GST",
      taxPercent1: 10,
      taxName2: "PST",
      taxPercent2: 5,
      compoundedTax: true,
    },
    { name: "Support", qty: 1, unitCost: 19.99 },
  ];

  it("uses the same math as invoices", () => {
    const db = setup();
    // Subtotal 30 + 19.99 = 49.99; 10% discount = 4.999 -> 5.00.
    // Allocation: 30 share = 3.0006 -> 3.00, 19.99 share = 1.9994 -> 1.99 + 1 cent (larger remainder) = 2.00.
    // Line 1 taxable 27.00: GST 2.70, PST on 29.70 = 1.485 -> 1.49. Total 49.99 − 5.00 + 4.19 = 49.18.
    const est = any(createTypedResource(db, "estimates", { discountValue: 10, lines }));
    expect(est.discountTotal).toBe("-5.00");
    expect(est.taxTotal).toBe("4.19");
    expect(est.amount).toBe("49.18");
  });

  it("convert_to_invoice copies lines, discount and taxes so the totals match, and marks the estimate invoiced", async () => {
    const db = setup();
    const c = newClient(db);
    const est = any(
      createTypedResource(db, "estimates", {
        clientSourceId: c.sourceId,
        discountValue: 10,
        lines,
      }),
    );
    const res = any(
      await executeResourceAction(db, "estimates", est.sourceId, "convert_to_invoice"),
    );
    expect(res.ok).toBe(true);
    expect(res.data.amount).toBe("49.18");
    expect(res.data.taxTotal).toBe("4.19");
    expect(res.data.discountTotal).toBe("-5.00");
    expect(res.data.clientSourceId).toBe(c.sourceId);
    expect(res.data.estimateSourceId).toBe(est.sourceId);
    expect(res.data.lines[0].compoundedTax).toBe(true);
    expect(res.data.v3Status).toBe("draft");
    expect(res.estimate.invoiced).toBe(true);
    expect(res.estimate.uiStatus).toBe("invoiced");
  });

  it("accept and decline record the decision in the audit log", async () => {
    const db = setup();
    const est = any(createTypedResource(db, "estimates", { lines }));
    const acc = any(await executeResourceAction(db, "estimates", est.sourceId, "accept"));
    expect([acc.data.accepted, acc.data.uiStatus]).toEqual([true, "accepted"]);
    const dec = any(await executeResourceAction(db, "estimates", est.sourceId, "decline"));
    expect([dec.data.accepted, dec.data.uiStatus]).toEqual([false, "declined"]);
    expect(dec.data.auditLogsJson.map((l: any) => l.event).slice(-2)).toEqual([
      "Accepted",
      "Declined",
    ]);
  });
});

describe("duplicate", () => {
  it("copies an invoice as a new unpaid draft with the same totals", async () => {
    const db = setup();
    const inv = newInvoice(db, {
      status: "sent",
      discountValue: 10,
      lines: [{ name: "A", qty: 2, unitCost: 50, taxName1: "VAT", taxPercent1: 20 }],
    });
    pay(db, { invoiceSourceId: inv.sourceId, amount: 50 });
    const res = any(await executeResourceAction(db, "invoices", inv.sourceId, "duplicate"));
    const dup = invoice(db, res.sourceId);
    // 100 − 10 = 90, +20% = 18 -> 108.
    expect(inv.amount).toBe("108.00");
    expect(dup.amount).toBe("108.00");
    expect(dup.sourceId).not.toBe(inv.sourceId);
    expect(dup.invoiceNumber).not.toBe(inv.invoiceNumber);
    expect([dup.v3Status, dup.paymentStatus, dup.paidAmount, dup.outstanding]).toEqual([
      "draft",
      "unpaid",
      "0.00",
      "108.00",
    ]);
  });
});

describe("recurring profiles", () => {
  it("store their total with the same invoice math and default to monthly", () => {
    const db = setup();
    const profile = any(
      createTypedResource(db, "recurringProfiles", {
        discountValue: 50,
        lines: [{ name: "Retainer", qty: 1, unitCost: 1000, taxName1: "VAT", taxPercent1: 20 }],
      }),
    );
    // 1000 − 500 = 500, +20% = 100 -> 600.
    expect(profile.amount).toBe("600.00");
    expect(profile.discountTotal).toBe("500.00");
    expect(profile.frequency).toBe("m");
    expect(profile.status).toBe("active");
  });
});

describe("deposit requested", () => {
  it("keeps the editor's deposit on an invoice through create and update", () => {
    const db = setup();
    // 50% of 200.00 = 100.00; the editor sends both, as forms.tsx does.
    const inv = newInvoice(db, {
      lines: [{ name: "Work", qty: 1, unitCost: 200 }],
      depositPercent: 50,
      depositAmount: 100,
    });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: "50",
      depositAmount: "100.00",
    });
    expect(invoice(db, inv.sourceId).rawJson).toMatchObject({
      depositPercent: 50,
      depositAmount: 100,
    });

    // New total 300.00, deposit not mentioned: still 50%, now 150.00.
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 300 }],
    });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: "50",
      depositAmount: "150.00",
    });

    // An update that doesn't mention the deposit leaves it alone; 0% clears it.
    updateTypedResource(db, "invoices", inv.sourceId, { notes: "Thanks" });
    expect(invoice(db, inv.sourceId).rawJson).toMatchObject({
      depositPercent: 50,
      depositAmount: 150,
    });
    updateTypedResource(db, "invoices", inv.sourceId, { depositPercent: 0 });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: null,
      depositAmount: null,
    });
  });

  it("keeps the deposit on an estimate", async () => {
    const db = setup();
    // 25% of 200.00 = 50.00.
    const est = any(
      createTypedResource(db, "estimates", {
        lines: [{ name: "Work", qty: 1, unitCost: 200 }],
        depositPercent: 25,
      }),
    );
    expect(any(getResource(db, "estimates", est.sourceId)).rawJson).toMatchObject({
      depositPercent: 25,
      depositAmount: 50,
    });
    updateTypedResource(db, "estimates", est.sourceId, { depositPercent: 40 });
    expect(any(getResource(db, "estimates", est.sourceId)).rawJson).toMatchObject({
      depositPercent: 40,
      depositAmount: 80,
    });

    // Converting it carries the deposit to the invoice: 40% of 200.00 = 80.00.
    const res = any(
      await executeResourceAction(db, "estimates", est.sourceId, "convert_to_invoice"),
    );
    expect(invoice(db, res.data.sourceId)).toMatchObject({
      depositPercentage: "40",
      depositAmount: "80.00",
    });
    // So does duplicating either one.
    const dupInv = any(await executeResourceAction(db, "invoices", res.data.sourceId, "duplicate"));
    expect(invoice(db, dupInv.sourceId)).toMatchObject({
      depositPercentage: "40",
      depositAmount: "80.00",
    });
    const dupEst = any(await executeResourceAction(db, "estimates", est.sourceId, "duplicate"));
    expect(any(getResource(db, "estimates", dupEst.sourceId)).rawJson).toMatchObject({
      depositPercent: 40,
      depositAmount: 80,
    });
  });

  it("doesn't wipe a deposit imported from FreshBooks when the editor saves 0, and clears it all when one it set is removed", () => {
    const db = setup();
    const inv = newInvoice(db, { lines: [{ name: "Work", qty: 1, unitCost: 200 }] });
    // A fixed deposit as the FreshBooks importer stores it: snake_case raw fields and the deposit column.
    db.update(schema.invoices)
      .set({
        depositAmount: "75.00",
        rawJson: {
          ...invoice(db, inv.sourceId).rawJson,
          deposit_amount: { amount: "75.00", code: "USD" },
        },
      })
      .run();
    // The editor can't show a fixed deposit, so a save sends 0%: the imported deposit stays.
    updateTypedResource(db, "invoices", inv.sourceId, {
      notes: "Edited",
      depositPercent: 0,
      depositAmount: 0,
    });
    expect(invoice(db, inv.sourceId).depositAmount).toBe("75.00");
    expect(invoice(db, inv.sourceId).rawJson.deposit_amount).toEqual({
      amount: "75.00",
      code: "USD",
    });
    // A 25% deposit set in the editor replaces it (50.00); removing that clears the imported fields too.
    updateTypedResource(db, "invoices", inv.sourceId, { depositPercent: 25 });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: "25",
      depositAmount: "50.00",
    });
    updateTypedResource(db, "invoices", inv.sourceId, { depositPercent: 0, depositAmount: 0 });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: null,
      depositAmount: null,
    });
    expect(invoice(db, inv.sourceId).rawJson).not.toHaveProperty("deposit_amount");
  });

  it("follows a percent deposit imported from FreshBooks: new total, copies, and clearing it in the editor", async () => {
    const db = setup();
    const inv = newInvoice(db, { lines: [{ name: "Work", qty: 1, unitCost: 200 }] });
    db.update(schema.invoices)
      .set({
        depositPercentage: "50",
        depositAmount: "100.00",
        rawJson: {
          ...invoice(db, inv.sourceId).rawJson,
          deposit_percentage: "50",
          deposit_amount: { amount: "100.00", code: "USD" },
        },
      })
      .run();
    // A copy keeps it: 50% of 200.00.
    const dup = any(await executeResourceAction(db, "invoices", inv.sourceId, "duplicate"));
    expect(invoice(db, dup.sourceId)).toMatchObject({
      depositPercentage: "50",
      depositAmount: "100.00",
    });
    // New lines without deposit fields: still 50%, of 300.00.
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [{ name: "Work", qty: 1, unitCost: 300 }],
    });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: "50",
      depositAmount: "150.00",
    });
    // The editor shows it as 50%; set to 0% and saved, it's gone.
    updateTypedResource(db, "invoices", inv.sourceId, { depositPercent: 0, depositAmount: 0 });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: null,
      depositAmount: null,
    });
    expect(invoice(db, inv.sourceId).rawJson).not.toHaveProperty("deposit_percentage");
  });

  it("keeps a fixed deposit set through the API when the editor saves 0%, and clears it on depositAmount 0", () => {
    const db = setup();
    const inv = newInvoice(db, {
      lines: [{ name: "Work", qty: 1, unitCost: 200 }],
      depositAmount: 75,
    });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: null,
      depositAmount: "75.00",
    });
    updateTypedResource(db, "invoices", inv.sourceId, {
      notes: "Edited",
      depositPercent: 0,
      depositAmount: 0,
    });
    expect(invoice(db, inv.sourceId).depositAmount).toBe("75.00");
    updateTypedResource(db, "invoices", inv.sourceId, { depositAmount: 0 });
    expect(invoice(db, inv.sourceId).depositAmount).toBeNull();
  });

  it("saves a flat deposit from the editor, and the invoice's own partial-payment choice", () => {
    const db = setup();
    // The editor's flat deposit: an amount without a percent.
    const inv = newInvoice(db, {
      lines: [{ name: "Work", qty: 1, unitCost: 200 }],
      depositAmount: 50,
      allowPartialPayments: true,
    });
    expect(invoice(db, inv.sourceId)).toMatchObject({
      depositPercentage: null,
      depositAmount: "50.00",
    });
    expect(invoice(db, inv.sourceId).rawJson).toMatchObject({ allowPartialPayments: true });
    // An update that doesn't mention it keeps it; false turns it off; null goes back to the default.
    updateTypedResource(db, "invoices", inv.sourceId, { notes: "Edited" });
    expect(invoice(db, inv.sourceId).rawJson).toMatchObject({ allowPartialPayments: true });
    updateTypedResource(db, "invoices", inv.sourceId, { allowPartialPayments: false });
    expect(invoice(db, inv.sourceId).rawJson).toMatchObject({ allowPartialPayments: false });
    updateTypedResource(db, "invoices", inv.sourceId, { allowPartialPayments: null });
    expect(invoice(db, inv.sourceId).rawJson).not.toHaveProperty("allowPartialPayments");
  });
});
