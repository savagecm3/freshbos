/**
 * Expenses, receipts, categories, bills and vendors: bugs found by the QA pass, one test per fix.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { ExpenseWriteSchema } from "../ops/domain-expenses";
import { createTestApp } from "../test-utils";
import { deleteFileRecord } from "./files";
import {
  createTypedResource,
  deleteTypedResource,
  getResource,
  listResources,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  return t.db;
}
type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;

function storeFile(db: Db, sourceId: string) {
  db.insert(schema.files)
    .values({
      sourceId,
      originalFilename: `${sourceId}.pdf`,
      mediaType: "application/pdf",
      localPath: `uploads/${sourceId}.pdf`,
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
}

/** What the New/Edit Expense form sends: the total, with each tax amount. */
function formPayload(
  subtotal: number,
  tax: { name: string; percent: number; amount: number } | null,
  extra: Record<string, unknown> = {},
) {
  return {
    vendor: "Paper Co",
    amount: (subtotal + (tax?.amount ?? 0)).toFixed(2),
    taxInclusive: true,
    taxName1: tax?.name ?? null,
    taxPercent1: tax ? String(tax.percent) : null,
    taxAmount1: tax ? tax.amount.toFixed(2) : null,
    taxName2: null,
    taxPercent2: null,
    taxAmount2: null,
    ...extra,
  };
}

describe("expense subtotal and taxes", () => {
  // Was a bug (critical): the subtotal was never stored or derived, so the edit page loaded the
  // total as the subtotal and every save added the tax again (133.94 -> 144.43 -> ...).
  it("re-saving the edit form keeps the total", () => {
    const db = setup();
    const tax = { name: "Sales Tax", percent: 8.5, amount: 10.49 };
    const created = any(createTypedResource(db, "expenses", formPayload(123.45, tax)));
    expect(created.amount).toBe("133.94");
    expect(created.subtotalAmount).toBe("123.45");
    expect(created.taxes).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      // The edit page loads subtotalAmount + the tax rows and sends them back unchanged.
      const loaded = any(getResource(db, "expenses", created.sourceId));
      const tx = loaded.taxes[0];
      updateTypedResource(
        db,
        "expenses",
        created.sourceId,
        formPayload(Number(loaded.subtotalAmount), {
          name: tx.taxName,
          percent: Number(tx.taxPercent),
          amount: Number(tx.taxAmount),
        }),
      );
    }
    const after = any(getResource(db, "expenses", created.sourceId));
    expect(after.amount).toBe("133.94");
    expect(after.subtotalAmount).toBe("123.45");
    expect(after.taxes.map((x: any) => x.taxAmount)).toEqual(["10.49"]);
  });

  it("editing the subtotal or removing the tax rewrites the tax rows", () => {
    const db = setup();
    const created = any(
      createTypedResource(
        db,
        "expenses",
        formPayload(100, { name: "VAT", percent: 10, amount: 10 }),
      ),
    );
    updateTypedResource(
      db,
      "expenses",
      created.sourceId,
      formPayload(200, { name: "VAT", percent: 10, amount: 20 }),
    );
    let e = any(getResource(db, "expenses", created.sourceId));
    expect([e.amount, e.subtotalAmount, e.taxes[0].taxAmount]).toEqual([
      "220.00",
      "200.00",
      "20.00",
    ]);

    updateTypedResource(db, "expenses", created.sourceId, formPayload(200, null));
    e = any(getResource(db, "expenses", created.sourceId));
    expect([e.amount, e.subtotalAmount, e.taxes.length]).toEqual(["200.00", "200.00", 0]);
  });

  it("a drawer edit of the total keeps the taxes", () => {
    const db = setup();
    const created = any(
      createTypedResource(
        db,
        "expenses",
        formPayload(100, { name: "VAT", percent: 10, amount: 10 }),
      ),
    );
    updateTypedResource(db, "expenses", created.sourceId, { amount: 121 });
    const e = any(getResource(db, "expenses", created.sourceId));
    expect([e.amount, e.subtotalAmount, e.taxes[0].taxAmount]).toEqual([
      "121.00",
      "111.00",
      "10.00",
    ]);
  });

  // Was a bug: /api/expenses dropped taxInclusive, so with "amounts exclude tax" the form's total got tax added again.
  it("the expenses API keeps the fields the form sends", () => {
    const parsed = ExpenseWriteSchema.parse({
      amount: "10",
      taxInclusive: true,
      receiptFileSourceId: "local-file:1",
    });
    expect(parsed).toMatchObject({ taxInclusive: true, receiptFileSourceId: "local-file:1" });
  });
});

describe("expense receipts", () => {
  // Was a bug (major): the receipt uploaded in the New/Edit Expense form was never linked to the expense.
  it("links the receipt sent with the form, replaces it and detaches it", () => {
    const db = setup();
    storeFile(db, "local-file:a");
    storeFile(db, "local-file:b");
    const created = any(
      createTypedResource(db, "expenses", {
        ...formPayload(20, null),
        receiptFileSourceId: "local-file:a",
      }),
    );
    expect(created.hasReceipt).toBe(true);
    expect(created.attachments.map((a: any) => a.fileSourceId)).toEqual(["local-file:a"]);

    updateTypedResource(db, "expenses", created.sourceId, { receiptFileSourceId: "local-file:b" });
    let e = any(getResource(db, "expenses", created.sourceId));
    expect(e.attachments.map((a: any) => a.fileSourceId)).toEqual(["local-file:b"]);

    // Saving without the field leaves the receipt alone.
    updateTypedResource(db, "expenses", created.sourceId, { vendor: "Paper Co." });
    expect(any(getResource(db, "expenses", created.sourceId)).attachments).toHaveLength(1);

    updateTypedResource(db, "expenses", created.sourceId, { receiptFileSourceId: null });
    e = any(getResource(db, "expenses", created.sourceId));
    expect(e.attachments).toHaveLength(0);
    expect(e.hasReceipt).toBe(false);
  });

  // Was a bug: uploaded files could never be deleted.
  it("deleting a file detaches it from its expense", () => {
    const db = setup();
    storeFile(db, "local-file:a");
    const created = any(
      createTypedResource(db, "expenses", {
        ...formPayload(20, null),
        receiptFileSourceId: "local-file:a",
      }),
    );
    expect(deleteFileRecord(db, "local-file:a").storageKey).toBe("uploads/local-file:a.pdf");
    const e = any(getResource(db, "expenses", created.sourceId));
    expect(e.attachments).toHaveLength(0);
    expect(e.hasReceipt).toBe(false);
    expect(db.select().from(schema.files).all()).toHaveLength(0);
  });

  it("refuses a receipt file that doesn't exist", () => {
    const db = setup();
    expect(() =>
      createTypedResource(db, "expenses", {
        ...formPayload(20, null),
        receiptFileSourceId: "nope",
      }),
    ).toThrow(/not found/);
    expect(db.select().from(schema.expenses).all()).toHaveLength(0);
  });
});

describe("expense validation", () => {
  // Was a bug: an empty form saved a $0 expense, and negative or absurd amounts and unknown categories were accepted.
  it("refuses missing, zero, negative and absurd amounts and unknown categories", () => {
    const db = setup();
    expect(() => createTypedResource(db, "expenses", { vendor: "X" })).toThrow(/amount/i);
    expect(() => createTypedResource(db, "expenses", { vendor: "X", amount: 0 })).toThrow(
      /greater than zero/,
    );
    expect(() => createTypedResource(db, "expenses", { vendor: "X", amount: -5 })).toThrow(
      /negative/,
    );
    expect(() =>
      createTypedResource(db, "expenses", { vendor: "X", amount: "99999999999999" }),
    ).toThrow(/too large/);
    expect(() =>
      createTypedResource(db, "expenses", { vendor: "X", amount: 5, categorySourceId: "9999" }),
    ).toThrow(/category not found/i);
    expect(db.select().from(schema.expenses).all()).toHaveLength(0);

    const ok = any(createTypedResource(db, "expenses", { vendor: "X", amount: 5 }));
    expect(() => updateTypedResource(db, "expenses", ok.sourceId, { amount: -1 })).toThrow(
      /negative/,
    );
    expect(() =>
      updateTypedResource(db, "expenses", ok.sourceId, { categorySourceId: "9999" }),
    ).toThrow(/category not found/i);
  });
});

describe("expense categories", () => {
  // Was a bug: categories could not be renamed, hidden or deleted.
  it("renames, hides and shows a category", () => {
    const db = setup();
    const cat = any(createTypedResource(db, "expenseCategories", { category: "Snacks" }));
    createTypedResource(db, "expenseCategories", { category: "Travel" });
    updateTypedResource(db, "expenseCategories", cat.sourceId, { category: "Coffee & Snacks" });
    expect(any(getResource(db, "expenseCategories", cat.sourceId)).category).toBe(
      "Coffee & Snacks",
    );
    expect(() =>
      updateTypedResource(db, "expenseCategories", cat.sourceId, { category: " travel " }),
    ).toThrow(/already exists/);
    expect(() =>
      updateTypedResource(db, "expenseCategories", cat.sourceId, { category: "  " }),
    ).toThrow(/name/);

    updateTypedResource(db, "expenseCategories", cat.sourceId, { visibilityState: 2 });
    expect(listResources(db, "expenseCategories").map((c: any) => c.category)).toEqual(["Travel"]);
    expect(
      listResources(db, "expenseCategories", undefined, { includeArchived: true }),
    ).toHaveLength(2);
    updateTypedResource(db, "expenseCategories", cat.sourceId, { visibilityState: 0 });
    expect(listResources(db, "expenseCategories")).toHaveLength(2);
  });

  it("deletes an unused category but refuses one that expenses use", () => {
    const db = setup();
    const used = any(createTypedResource(db, "expenseCategories", { category: "Rent" }));
    const unused = any(createTypedResource(db, "expenseCategories", { category: "Snacks" }));
    createTypedResource(db, "expenses", {
      vendor: "Landlord",
      amount: 900,
      categorySourceId: used.sourceId,
    });
    expect(() => deleteTypedResource(db, "expenseCategories", used.sourceId)).toThrow(
      /1 expense uses this category/,
    );
    deleteTypedResource(db, "expenseCategories", unused.sourceId);
    expect(listResources(db, "expenseCategories").map((c: any) => c.category)).toEqual(["Rent"]);
    // A deleted category can't be picked for an expense.
    expect(() =>
      createTypedResource(db, "expenses", {
        vendor: "X",
        amount: 5,
        categorySourceId: unused.sourceId,
      }),
    ).toThrow(/category not found/i);
  });
});

describe("bills and vendors", () => {
  // Was a bug (major): the New Bill form sends `vendor`, the server only read vendorSourceId.
  it("keeps the vendor the New Bill form sends", () => {
    const db = setup();
    const v = any(createTypedResource(db, "billVendors", { name: "Northstar Office Rentals" }));
    const bill = any(
      createTypedResource(db, "bills", {
        vendor: v.sourceId,
        billNumber: "NOR-1",
        amount: "300",
        issueDate: "2026-12-01",
      }),
    );
    expect(bill.vendorSourceId).toBe(v.sourceId);
    expect(() => createTypedResource(db, "bills", { vendor: "9999", amount: 5 })).toThrow(
      /Vendor not found/,
    );
    // An explicit vendorSourceId wins over `vendor` (the Bills page sends the vendor's name there).
    const named = any(
      createTypedResource(db, "bills", {
        vendor: "Northstar Office Rentals",
        vendorSourceId: v.sourceId,
        amount: 5,
        category: "Rent",
      }),
    );
    expect([named.vendorSourceId, named.rawJson.category]).toEqual([v.sourceId, "Rent"]);
  });

  it("refuses an empty bill, a negative amount and a due date before the issue date", () => {
    const db = setup();
    expect(() => createTypedResource(db, "bills", {})).toThrow(/amount/i);
    expect(() => createTypedResource(db, "bills", { amount: -1 })).toThrow(/negative/);
    expect(() =>
      createTypedResource(db, "bills", {
        amount: 10,
        issueDate: "2026-12-16",
        dueDate: "2026-12-10",
      }),
    ).toThrow(/due date/);
  });

  // Was a bug (major): New Vendor dropped contact name, website, account number and currency; an empty form saved as "Vendor".
  it("stores every New Vendor field and refuses an empty name", () => {
    const db = setup();
    expect(() => createTypedResource(db, "billVendors", { name: "  " })).toThrow(/vendor name/);
    const v = any(
      createTypedResource(db, "billVendors", {
        name: "Paper Co",
        contactName: "Jane Doe",
        email: "jane@example.com",
        website: "https://example.com",
        accountNumber: "ACC-42",
        currencyCode: "eur",
      }),
    );
    expect(v.rawJson).toMatchObject({
      primary_contact_name: "Jane Doe",
      website: "https://example.com",
      account_number: "ACC-42",
      currency_code: "EUR",
    });
    updateTypedResource(db, "billVendors", v.sourceId, { website: "https://example.org" });
    expect(any(getResource(db, "billVendors", v.sourceId)).rawJson).toMatchObject({
      website: "https://example.org",
      account_number: "ACC-42",
    });
    // A bill for this vendor defaults to the vendor's currency.
    expect(
      any(createTypedResource(db, "bills", { vendor: v.sourceId, amount: 10 })).currencyCode,
    ).toBe("EUR");
  });
});

describe("billable expenses on invoices", () => {
  // Was a gap (major): billable expenses could never be billed. An invoice line that carries
  // expenseSourceId now marks the expense billed (status 2), and deleting the invoice releases it.
  it("marks an invoiced expense billed, refuses billing it twice, and releases it with the invoice", () => {
    const db = setup();
    const c = any(createTypedResource(db, "clients", { organization: "Northwind Cycles" }));
    const e = any(
      createTypedResource(db, "expenses", {
        vendor: "Paper Co",
        amount: 100,
        billable: true,
        clientSourceId: c.sourceId,
        markupPercent: 10,
      }),
    );
    expect(e.status).toBe(1);
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: c.sourceId,
        status: "draft",
        lines: [{ name: "Paper Co", qty: 1, unitCost: 110, expenseSourceId: e.sourceId }],
      }),
    );
    let after = any(getResource(db, "expenses", e.sourceId));
    expect([after.status, after.invoiceSourceId]).toEqual([2, inv.sourceId]);
    // Editing the expense keeps it billed.
    updateTypedResource(db, "expenses", e.sourceId, { notes: "printer paper" });
    expect(any(getResource(db, "expenses", e.sourceId)).status).toBe(2);

    expect(() =>
      createTypedResource(db, "invoices", {
        clientSourceId: c.sourceId,
        lines: [{ name: "again", qty: 1, unitCost: 110, expenseSourceId: e.sourceId }],
      }),
    ).toThrow(/already on another invoice/);

    deleteTypedResource(db, "invoices", inv.sourceId);
    after = any(getResource(db, "expenses", e.sourceId));
    expect([after.status, after.invoiceSourceId]).toEqual([1, null]);
  });
});
