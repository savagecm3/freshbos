/**
 * Regression tests for the invoices / estimates / clients QA pass. Each test names the bug it covers.
 * Expected amounts are worked out by hand in the comments (cents, half away from zero).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { computeDocumentTotals } from "../../client/pages/documents/totals";
import { renderInvoicePdfHtml } from "../services/pdf-service";
import { getOrCreatePublicToken } from "../services/auth-store";
import { createTestApp } from "../test-utils";
import {
  createTypedResource,
  executeResourceAction,
  getResource,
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
const invoice = (db: Db, id: string) => any(getResource(db, "invoices", id));
const estimate = (db: Db, id: string) => any(getResource(db, "estimates", id));
const newClient = (db: Db, extra: Record<string, unknown> = {}) =>
  any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      ...extra,
    }),
  );

describe("unit costs with more than 2 decimals", () => {
  const lines = [
    { name: "Design work", qty: 2.5, unitCost: 123.45, taxName1: "Sales Tax", taxPercent1: 8.5 },
    { name: "Hosting", qty: 3, unitCost: 19.99, taxName1: "Reduced Rate", taxPercent1: 5 },
    { name: "Tiny fractional", qty: 3.333, unitCost: 0.333 },
  ];

  it("keeps the unit cost as entered (up to 4 decimals) and rounds only the line amount", () => {
    const db = setup();
    const inv = any(createTypedResource(db, "invoices", { lines, discountValue: 10 }));
    // 0.333 × 3.333 = 1.109889 → 1.11; 2.5 × 123.45 = 308.625 → 308.63; 3 × 19.99 = 59.97.
    expect(inv.lines.map((l: any) => [l.unitCostAmount, l.amount])).toEqual([
      ["123.45", "308.63"],
      ["19.99", "59.97"],
      ["0.333", "1.11"],
    ]);
    expect(inv.rawJson.lines[2].unit_cost.amount).toBe("0.333");
  });

  it("gives the same line amounts and totals in the editor preview, the server and the PDF", () => {
    const db = setup();
    const inv = any(createTypedResource(db, "invoices", { lines, discountValue: 10 }));
    // Subtotal 308.63 + 59.97 + 1.11 = 369.71; discount 10% = 36.971 → 36.97.
    expect(inv.discountTotal).toBe("-36.97");
    const preview = computeDocumentTotals(
      lines.map((l) => ({
        rate: l.unitCost,
        qty: l.qty,
        taxName1: l.taxName1,
        taxPercent1: l.taxPercent1,
      })),
      { discountPercent: 10 },
    );
    expect(preview.lineTotals).toEqual([308.63, 59.97, 1.11]);
    expect(preview.subtotal).toBe(369.71);
    expect(preview.discountAmount).toBe(36.97);
    expect(preview.taxTotal.toFixed(2)).toBe(inv.taxTotal);
    expect(preview.total.toFixed(2)).toBe(inv.amount);

    const html = renderInvoicePdfHtml(db, inv.sourceId) ?? "";
    expect(html).toContain("$369.71"); // subtotal
    expect(html).toContain("$0.333"); // unit cost as stored, not $0.33
    expect(html).toContain(`$${inv.amount}`);
  });

  it("keeps the line amount when the invoice is re-saved from its stored lines", () => {
    const db = setup();
    const inv = any(createTypedResource(db, "invoices", { lines: [lines[2]] }));
    const resaved = any(
      updateTypedResource(db, "invoices", inv.sourceId, {
        lines: inv.lines.map((l: any) => ({
          name: l.name,
          qty: l.quantity,
          unitCost: l.unitCostAmount,
        })),
      }),
    );
    expect(resaved.lines[0].amount).toBe("1.11");
    expect(resaved.amount).toBe("1.11");
  });
});

describe("Mark as Sent", () => {
  it("moves a draft invoice to sent (it used to snap back to draft)", () => {
    const db = setup();
    const c = newClient(db);
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: c.sourceId,
        dueDate: "2999-12-31",
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      }),
    );
    expect(inv.v3Status).toBe("draft");
    const sent = any(
      updateTypedResource(db, "invoices", inv.sourceId, { status: "sent", displayStatus: "sent" }),
    );
    expect(sent.displayStatus).toBe("sent");
    expect(sent.v3Status).toBe("sent");
    expect(sent.status).toBe("sent");
    // Recorded for the invoice history.
    expect(typeof sent.rawJson.marked_sent_at).toBe("string");
  });

  it("still moves a sent invoice back to draft when asked", () => {
    const db = setup();
    const inv = any(
      createTypedResource(db, "invoices", {
        status: "sent",
        dueDate: "2999-12-31",
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      }),
    );
    const draft = any(updateTypedResource(db, "invoices", inv.sourceId, { status: "draft" }));
    expect(draft.v3Status).toBe("draft");
  });
});

describe("discounts through the API", () => {
  it("accepts discountPercent on create (the editor's own field)", () => {
    const db = setup();
    // 100 − 20% = 80, tax 10% of 80 = 8 → 88.
    const inv = any(
      createTypedResource(db, "invoices", {
        discountPercent: 20,
        lines: [{ name: "A", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
      }),
    );
    expect(inv.discountTotal).toBe("-20.00");
    expect(inv.taxTotal).toBe("8.00");
    expect(inv.amount).toBe("88.00");
  });

  it("keeps the discount when only the lines are updated", () => {
    const db = setup();
    const inv = any(
      createTypedResource(db, "invoices", {
        discountValue: 10,
        lines: [{ name: "A", qty: 1, unitCost: 100 }],
      }),
    );
    const next = any(
      updateTypedResource(db, "invoices", inv.sourceId, {
        lines: [{ name: "A", qty: 2, unitCost: 100 }],
      }),
    );
    expect(next.discountValue).toBe("10");
    expect(next.amount).toBe("180.00");
  });
});

describe("estimate conversion", () => {
  it("refuses to convert the same estimate twice (409)", async () => {
    const db = setup();
    const c = newClient(db);
    const est = any(
      createTypedResource(db, "estimates", {
        clientSourceId: c.sourceId,
        lines: [{ name: "A", qty: 1, unitCost: 50 }],
      }),
    );
    const first = await executeResourceAction(
      db,
      "estimates",
      est.sourceId,
      "convert_to_invoice",
      {},
    );
    expect(first.ok).toBe(true);
    await expect(
      executeResourceAction(db, "estimates", est.sourceId, "convert_to_invoice", {}),
    ).rejects.toMatchObject({ status: 409 });
    const count = db
      .select()
      .from(schema.invoices)
      .all()
      .filter((i) => i.estimateSourceId === est.sourceId).length;
    expect(count).toBe(1);
  });

  it("allows converting again once the invoice it made was deleted", async () => {
    const db = setup();
    const est = any(
      createTypedResource(db, "estimates", { lines: [{ name: "A", qty: 1, unitCost: 50 }] }),
    );
    const first = any(
      await executeResourceAction(db, "estimates", est.sourceId, "convert_to_invoice", {}),
    );
    const { deleteTypedResource } = await import("./resources");
    deleteTypedResource(db, "invoices", first.data.sourceId);
    const again = await executeResourceAction(
      db,
      "estimates",
      est.sourceId,
      "convert_to_invoice",
      {},
    );
    expect(again.ok).toBe(true);
  });
});

describe("document style", () => {
  it("saves the accent colour and font chosen in the editor, on create and on update", () => {
    const db = setup();
    const inv = any(
      createTypedResource(db, "invoices", {
        accentColor: "#7c3aed",
        fontFamily: "serif",
        templateStyle: "modern",
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      }),
    );
    expect(inv.rawJson.accentColor).toBe("#7c3aed");
    expect(inv.rawJson.fontFamily).toBe("serif");
    expect(inv.presentationJson.theme_primary_color).toBe("#7c3aed");

    const next = any(
      updateTypedResource(db, "invoices", inv.sourceId, {
        accentColor: "#0f766e",
        fontFamily: "classic",
      }),
    );
    expect(next.rawJson.accentColor).toBe("#0f766e");
    expect(next.rawJson.fontFamily).toBe("classic");
    expect(next.presentationJson.theme_primary_color).toBe("#0f766e");

    const est = any(
      createTypedResource(db, "estimates", {
        accentColor: "#7c3aed",
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      }),
    );
    expect(est.rawJson.accentColor).toBe("#7c3aed");
    const estNext = any(
      updateTypedResource(db, "estimates", est.sourceId, { fontFamily: "serif" }),
    );
    expect(estNext.rawJson.fontFamily).toBe("serif");
    expect(estNext.rawJson.accentColor).toBe("#7c3aed");
  });

  it("ignores values that aren't a colour or a known font", () => {
    const db = setup();
    const inv = any(
      createTypedResource(db, "invoices", {
        accentColor: "red;x",
        fontFamily: "Comic",
        lines: [{ name: "A", qty: 1, unitCost: 1 }],
      }),
    );
    expect(inv.rawJson.accentColor).toBeUndefined();
    expect(inv.rawJson.fontFamily).toBeUndefined();
  });
});

describe("client contacts", () => {
  it("saves the secondary contacts from the New Client form", () => {
    const db = setup();
    const c = newClient(db, {
      firstName: "Jane",
      lastName: "Doe",
      contacts: [
        {
          id: "contact-123",
          firstName: "John",
          lastName: "Roe",
          email: "john@example.com",
          phone: "555-0100",
        },
      ],
    });
    const secondary = c.contacts.filter((x: any) => !x.isPrimary);
    expect(secondary).toHaveLength(1);
    expect(secondary[0]).toMatchObject({
      firstName: "John",
      lastName: "Roe",
      email: "john@example.com",
      phone: "555-0100",
    });
  });

  it("replaces secondary contacts on update, keeps the primary, and leaves them alone when not sent", () => {
    const db = setup();
    const c = newClient(db, {
      firstName: "Jane",
      contacts: [{ firstName: "John", email: "john@example.com" }],
    });
    const johnId = c.contacts.find((x: any) => !x.isPrimary).sourceId;
    const next = any(
      updateTypedResource(db, "clients", c.sourceId, {
        contacts: [
          { id: johnId, firstName: "Johnny", email: "john@example.com" },
          { id: "contact-new", firstName: "Ann", email: "ann@example.com" },
        ],
      }),
    );
    const names = next.contacts
      .filter((x: any) => !x.isPrimary)
      .map((x: any) => x.firstName)
      .sort();
    expect(names).toEqual(["Ann", "Johnny"]);
    expect(next.contacts.find((x: any) => x.firstName === "Johnny").sourceId).toBe(johnId);
    expect(next.contacts.filter((x: any) => x.isPrimary)).toHaveLength(1);

    const untouched = any(updateTypedResource(db, "clients", c.sourceId, { note: "VIP" }));
    expect(untouched.contacts.filter((x: any) => !x.isPrimary)).toHaveLength(2);
  });

  it("refuses a client with no name, company or email", () => {
    const db = setup();
    expect(() => createTypedResource(db, "clients", { phone: "555-0100" })).toThrow(/needs a name/);
    const c = newClient(db);
    expect(() =>
      updateTypedResource(db, "clients", c.sourceId, { organization: "", email: "" }),
    ).toThrow(/needs a name/);
  });
});

describe("recurring templates", () => {
  it("saves next issue date, client, currency and amount edits", () => {
    const db = setup();
    const a = newClient(db);
    const b = newClient(db, { organization: "Globex Corp." });
    const tpl = any(
      createTypedResource(db, "recurringProfiles", {
        clientSourceId: a.sourceId,
        frequency: "Monthly",
        amount: "100.00",
        currencyCode: "USD",
        nextDate: "2027-01-01",
        description: "Hosting",
      }),
    );
    expect(tpl.nextDate).toBe("2027-01-01");
    const next = any(
      updateTypedResource(db, "recurringProfiles", tpl.sourceId, {
        clientSourceId: b.sourceId,
        currencyCode: "EUR",
        nextDate: "2027-02-15",
        amount: "120.00",
      }),
    );
    expect(next).toMatchObject({
      clientSourceId: b.sourceId,
      currencyCode: "EUR",
      nextDate: "2027-02-15",
      amount: "120.00",
    });
    // Invoices generated from the template bill the new amount.
    expect(next.rawJson.lines[0].unitCost).toBe(120);
  });
});

describe("viewed from the share link", () => {
  it("marks a sent invoice viewed without losing its overdue status", async () => {
    const db = setup();
    const inv = any(
      createTypedResource(db, "invoices", {
        status: "sent",
        dueDate: "2000-01-31",
        lines: [{ name: "A", qty: 1, unitCost: 10 }],
      }),
    );
    expect(inv.v3Status).toBe("overdue");
    const token = getOrCreatePublicToken(t!.sqlite, "invoice", inv.sourceId);
    const res = await t!.request(
      "POST",
      `/api/public/invoices/${token}/viewed`,
      {},
      { Origin: "https://books.example.com" },
    );
    expect(res.status).toBe(200);
    const after = invoice(db, inv.sourceId);
    expect(after.displayStatus).toBe("viewed");
    expect(after.v3Status).toBe("overdue");
    expect(after.rawJson.last_viewed_at).toBeTruthy();
  });
});

describe("discount-only updates", () => {
  it("re-works the stored line taxes so the lines add up to the total", () => {
    const db = setup();
    // 100 taxed 10% + 100 untaxed; 10% discount: 20 → 10 per line; tax 10% of 90 = 9; total 180 + 9 = 189.
    const inv = any(
      createTypedResource(db, "invoices", {
        lines: [
          { name: "A", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 },
          { name: "B", qty: 1, unitCost: 100 },
        ],
      }),
    );
    const next = any(updateTypedResource(db, "invoices", inv.sourceId, { discountValue: 10 }));
    expect(next.amount).toBe("189.00");
    expect(next.lines.map((l: any) => l.taxAmount1)).toEqual(["9.00", "0.00"]);
    const est = any(
      createTypedResource(db, "estimates", {
        lines: [{ name: "A", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
      }),
    );
    const estNext = any(updateTypedResource(db, "estimates", est.sourceId, { discountValue: 10 }));
    expect(estNext.amount).toBe("99.00");
    expect(estNext.lines[0].taxAmount1).toBe("9.00");
  });
});
