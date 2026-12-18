/**
 * Known money bugs in src/server/repositories/resources.ts, found while adding test coverage.
 * These were bugs found by the QA pass; each test pins the fix.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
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

function setup(rawJson: Record<string, unknown> = {}) {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson })
    .run();
  return t.db;
}
type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const invoice = (db: Db, id: string) => any(getResource(db, "invoices", id));
const newInvoice = (db: Db, body: Record<string, unknown>) =>
  any(createTypedResource(db, "invoices", { status: "sent", dueDate: "2999-12-31", ...body }));

describe("payments", () => {
  // Was a bug (high): updateTypedResource("payments") with a new invoiceSourceId only recomputes the NEW invoice
  // (resources.ts, `case "payments"` in updateTypedResourceImpl, ~line 4495). The old invoice keeps
  // paidAmount/outstanding/status from before, so it still shows as paid with nothing paid against it.
  it("moving a payment to another invoice reopens the invoice it came from", () => {
    const db = setup();
    const a = newInvoice(db, { lines: [{ name: "A", qty: 1, unitCost: 50 }] });
    const b = newInvoice(db, { lines: [{ name: "B", qty: 1, unitCost: 50 }] });
    const p = any(createTypedResource(db, "payments", { invoiceSourceId: a.sourceId, amount: 50 }));
    updateTypedResource(db, "payments", p.sourceId, { invoiceSourceId: b.sourceId });

    expect(invoice(db, b.sourceId).paymentStatus).toBe("paid");
    const old = invoice(db, a.sourceId);
    expect(old.paymentStatus).toBe("unpaid");
    expect(old.outstanding).toBe("50.00");
  });

  // Was a bug (medium): a payment's currency is never compared with the invoice's (resources.ts, `case "payments"`
  // in createTypedResourceImpl, ~line 2881; only credit-note payments check currency). recomputeInvoiceBalances
  // then adds the amounts as if they were the same currency, so 100 EUR settles a 100 USD invoice.
  it("refuses a payment in a different currency than the invoice", () => {
    const db = setup();
    const inv = newInvoice(db, {
      currencyCode: "USD",
      lines: [{ name: "A", qty: 1, unitCost: 100 }],
    });
    expect(() =>
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: 100,
        currencyCode: "EUR",
      }),
    ).toThrow();
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("unpaid");
  });

  // Was a bug (medium): editing the amount of a payment that came from a credit note skips the checks that
  // creating it ran (credit remaining, invoice outstanding). A 10.00 credit application can be edited to
  // 500.00: the 30.00 credit note then shows 500.00 used and the invoice is "paid" with 500.00.
  it("editing a credit-note payment cannot spend more than the credit has", async () => {
    const db = setup();
    const c = any(createTypedResource(db, "clients", { organization: "Acme Inc." }));
    const cn = any(
      createTypedResource(db, "creditNotes", { clientSourceId: c.sourceId, amount: 30 }),
    );
    const inv = newInvoice(db, {
      clientSourceId: c.sourceId,
      lines: [{ name: "A", qty: 1, unitCost: 1000 }],
    });
    const applied = any(
      await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", { amount: 10 }),
    );
    expect(applied.payment.amount).toBe("10.00");

    try {
      updateTypedResource(db, "payments", applied.payment.sourceId, { amount: 500 });
    } catch {
      // Refusing the edit is the correct outcome.
    }
    const credit = any(getResource(db, "creditNotes", cn.sourceId));
    expect(Number(credit.paidAmount)).toBeLessThanOrEqual(30);
    expect(Number(invoice(db, inv.sourceId).paidAmount)).toBeLessThanOrEqual(30);
  });
});

describe("invoice edits", () => {
  // Was a bug (high, tax): changing only the discount of an invoice recomputes the invoice amount but does not
  // rewrite its lines (updateTypedResourceImpl `case "invoices"`: lines are only re-inserted when
  // body.lines is sent, ~line 4245). The stored per-line tax stays at the old, undiscounted value, so the
  // invoice's taxTotal, the tax summary report and the P&L (income = amount − line tax) are all wrong.
  it("changing only the discount recomputes the tax on every line", () => {
    const db = setup();
    // 2 × 50 = 100 at 10% tax = 110. With a 50% discount: taxable 50, tax 5, total 55.
    const inv = newInvoice(db, {
      createDate: "2024-06-01",
      lines: [{ name: "A", qty: 2, unitCost: 50, taxName1: "VAT", taxPercent1: 10 }],
    });
    expect(inv.amount).toBe("110.00");
    const updated = any(updateTypedResource(db, "invoices", inv.sourceId, { discountValue: 50 }));
    expect(updated.amount).toBe("55.00");
    expect(updated.lines[0].taxAmount1).toBe("5.00");
    expect(updated.taxTotal).toBe("5.00");

    const tax = runReport(db, "tax-summary", { start: "2024-01-01", end: "2024-12-31" });
    const vat = tax.rows.find((r) => r.label === "VAT");
    // cells: rate, taxable invoiced, taxes billed, taxes paid, net owing
    expect(vat?.cells[2]).toBe(5);
  });
});

describe("time billing", () => {
  // Was a bug (high): generate_invoice with explicit timeEntryIds (or a single entry id in the URL) does not skip
  // entries that are already billed or not billable (resources.ts `case "generate_invoice"`, ~line 5622:
  // only the "pick by client/project" branch filters `!t.billed && t.billable !== false`). The same hour
  // can be billed on two invoices.
  it("never bills the same time entry twice", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const te = any(createTypedResource(db, "timeEntries", { duration: 3600 }));
    const first = any(
      await executeResourceAction(db, "timeEntries", te.sourceId, "generate_invoice"),
    );
    expect(first.ok).toBe(true);
    const second = any(
      await executeResourceAction(db, "timeEntries", te.sourceId, "generate_invoice", {
        timeEntryIds: [te.sourceId],
      }),
    );
    expect(second.ok).toBe(false);
    expect(db.select().from(schema.invoices).all()).toHaveLength(1);
  });

  // Was a bug (medium): deleting an invoice leaves the time entries it billed marked billed and pointing at the
  // deleted invoice (deleteTypedResourceImpl `case "invoices"`, ~line 4939), so that time can never be
  // invoiced again and project billed status stays "billed".
  it("deleting an invoice releases the time entries it billed", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const p = any(createTypedResource(db, "projects", { title: "Website" }));
    const te = any(
      createTypedResource(db, "timeEntries", { projectSourceId: p.sourceId, duration: 3600 }),
    );
    const res = any(
      await executeResourceAction(db, "timeEntries", te.sourceId, "generate_invoice"),
    );
    deleteTypedResource(db, "invoices", res.invoiceSourceId);

    const after = any(getResource(db, "timeEntries", te.sourceId));
    expect(after.billed).toBe(false);
    expect(after.invoiceSourceId).toBeNull();
    expect(any(getResource(db, "projects", p.sourceId)).billedStatus).toBe("unbilled");
  });

  // Was a bug (low): a running timer (not yet logged, duration 0) is picked up by generate_invoice and billed as
  // the 0.01 h minimum; it is then marked billed while still running.
  it("does not bill a timer that is still running", async () => {
    const db = setup({ defaultHourlyRate: 100 });
    const c = any(createTypedResource(db, "clients", { organization: "Acme Inc." }));
    any(
      await executeResourceAction(db, "timeEntries", "new", "start_timer", {
        clientSourceId: c.sourceId,
      }),
    );
    const res = any(
      await executeResourceAction(db, "timeEntries", "all", "generate_invoice", {
        clientSourceId: c.sourceId,
      }),
    );
    expect(res.ok).toBe(false);
  });
});
