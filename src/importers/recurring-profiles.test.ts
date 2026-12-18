import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { freshBooksEndpoints } from "../shared/freshbooks-endpoints";
import type { ImportContext } from "./context";
import { importDomainRecord } from "./index";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function makeContext(db: Database.Database): ImportContext {
  return {
    sqlite: db,
    importedAt: new Date().toISOString(),
    identity: {
      userSourceId: "u-1",
      businessSourceId: "b-1",
      accountSourceId: "acct-1",
      baseCurrency: "USD",
      timezone: "UTC",
    },
  };
}

describe("recurring invoices from FreshBooks", () => {
  it("are fetched from invoice_profiles, so the import actually reaches the importer", () => {
    const endpoint = freshBooksEndpoints.find((e) => e.id === "invoiceProfiles");
    expect(endpoint).toMatchObject({
      exportable: true,
      base: "accounting",
      path: "/invoice_profiles/invoice_profiles",
      collectionKey: "invoice_profiles",
    });
    expect(endpoint?.includes).toContain("lines");
  });

  it("import with lines and a blank next date when FreshBooks sends none", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    importDomainRecord(ctx, "invoiceProfiles", {
      profileid: 42,
      id: 42,
      customerid: 7,
      create_date: "2024-01-15",
      frequency: "m",
      number_of_invoices: 0,
      occurrences_to_date: 23,
      auto_bill: true,
      disable: false,
      amount: { amount: "1500.00", code: "USD" },
      lines: [
        { name: "Monthly retainer", qty: "1", unit_cost: { amount: "1500.00", code: "USD" } },
      ],
    });
    importDomainRecord(ctx, "invoiceProfiles", {
      profileid: 43,
      id: 43,
      customerid: 8,
      create_date: "2023-05-01",
      next_issue_date: "2027-01-01",
      frequency: "y",
      disable: true,
      amount: { amount: "99.00", code: "USD" },
      lines: [],
    });
    const rows = sqlite
      .prepare(
        "SELECT source_id, client_source_id, status, next_date, frequency, auto_bill, amount, lines_json FROM recurring_profiles ORDER BY source_id",
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      client_source_id: "7",
      status: "paused",
      next_date: null,
      frequency: "m",
      auto_bill: 1,
      amount: "1500.00",
    });
    expect(JSON.parse(String(rows[0].lines_json))[0].name).toBe("Monthly retainer");
    expect(rows[1]).toMatchObject({
      client_source_id: "8",
      status: "disabled",
      next_date: "2027-01-01",
    });
  });

  it("import running templates paused, and a re-import keeps what the owner set in Freshbos", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    const profile = {
      profileid: 50,
      id: 50,
      customerid: 7,
      create_date: "2025-01-01",
      next_issue_date: "2027-02-01",
      frequency: "m",
      disable: false,
      amount: { amount: "10.00", code: "USD" },
      lines: [],
    };
    importDomainRecord(ctx, "invoiceProfiles", profile);
    const row = () =>
      sqlite!
        .prepare("SELECT status, next_date FROM recurring_profiles WHERE source_id = '50'")
        .get() as { status: string; next_date: string | null };
    expect(row()).toEqual({ status: "paused", next_date: "2027-02-01" });

    // The owner stops it in FreshBooks (no next date there any more) and runs it in Freshbos.
    sqlite
      .prepare(
        "UPDATE recurring_profiles SET status = 'Active', next_date = '2027-03-01' WHERE source_id = '50'",
      )
      .run();
    importDomainRecord(ctx, "invoiceProfiles", {
      ...profile,
      next_issue_date: undefined,
      disable: true,
    });
    expect(row()).toEqual({ status: "Active", next_date: "2027-03-01" });
  });
});
