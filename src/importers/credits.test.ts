import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { importDomainRecord } from "./index";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function ctx() {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  return {
    sqlite,
    importedAt: "2026-01-01T00:00:00.000Z",
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

const credit = {
  creditid: 7,
  id: 7,
  clientid: 3,
  credit_number: "0000007",
  credit_type: "Overpayment",
  amount: { amount: "40.95", code: "USD" },
  paid: { amount: "40.95", code: "USD" },
  create_date: "2024-03-10",
};
const payment = {
  paymentid: 11,
  id: 11,
  invoiceid: 5,
  clientid: 3,
  overpaymentid: 7,
  amount: { amount: "300.00", code: "USD" },
  date: "2024-03-10",
  type: "Check",
};

function linked() {
  const row = sqlite!
    .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes WHERE source_id = '7'")
    .get() as { type: string; raw: string };
  const raw = JSON.parse(row.raw);
  return [row.type, raw.overpayment_invoice_source_id ?? null, raw.overpayment_source ?? null];
}

describe("importing FreshBooks overpayment credits", () => {
  it("maps the Overpayment credit type onto the app's overpayment credit, linked to the invoice (credit first)", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", null, "freshbooks"]);
    importDomainRecord(c, "payments", payment);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("links it when the payment was imported first", () => {
    const c = ctx();
    importDomainRecord(c, "payments", payment);
    importDomainRecord(c, "creditNotes", credit);
    expect(linked()).toEqual(["overpayment", "5", "freshbooks"]);
  });

  it("leaves other credit types alone", () => {
    const c = ctx();
    importDomainRecord(c, "creditNotes", { ...credit, credit_type: "Goodwill" });
    importDomainRecord(c, "payments", payment);
    const row = sqlite!
      .prepare("SELECT credit_type AS type, raw_json AS raw FROM credit_notes")
      .get() as { type: string; raw: string };
    expect(row.type).toBe("Goodwill");
    expect(JSON.parse(row.raw).overpayment_invoice_source_id).toBeUndefined();
  });
});
