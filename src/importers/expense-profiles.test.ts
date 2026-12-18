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

const row = (db: Database.Database, id: string) =>
  db.prepare("SELECT * FROM recurring_expenses WHERE source_id = ?").get(id) as Record<string, any>;

/** A FreshBooks expense profile, in the shape of its expense_profile API object. */
const profile = {
  profileid: 3101,
  frequency: "m",
  start_date: "2025-01-13",
  next_issue_date: "2027-02-13",
  end_date: null,
  staffid: 1,
  vendor: "Recurring Expenses Inc.",
  categoryid: "4723650",
  clientid: 0,
  amount: { amount: "113.00", code: "CAD" },
  taxName1: "HST",
  taxPercent1: 13,
  taxAmount1: { amount: "13.00", code: "CAD" },
  notes: "Office internet",
};

describe("recurring expenses from FreshBooks", () => {
  it("are fetched from expense_profiles", () => {
    expect(freshBooksEndpoints.find((e) => e.id === "expenseProfiles")).toMatchObject({
      exportable: true,
      base: "accounting",
      path: "/expense_profiles/expense_profiles",
      collectionKey: "expense_profiles",
    });
    // Expenses also bring their profile along.
    expect(freshBooksEndpoints.find((e) => e.id === "expenses")?.includes).toContain(
      "expense_profile",
    );
  });

  it("import Paused, with FreshBooks' schedule and the expense to create", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenseProfiles", profile);
    const r = row(sqlite, "3101");
    expect(r).toMatchObject({
      status: "paused",
      frequency: "m",
      next_date: "2027-02-13",
      start_date: "2025-01-13",
      staff_source_id: "1",
      vendor: "Recurring Expenses Inc.",
      category_source_id: "4723650",
      amount: "113.00",
      currency_code: "CAD",
      imported: 1,
    });
    expect(JSON.parse(r.template_json)).toMatchObject({
      amount: "113.00",
      taxInclusive: true,
      taxName1: "HST",
      taxAmount1: "13.00",
      clientSourceId: null,
      billable: false,
    });
  });

  it("never use the start date as the next date: an old profile would repeat FreshBooks' expenses", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenseProfiles", {
      ...profile,
      next_issue_date: undefined,
    });
    expect(row(sqlite, "3101").next_date).toBeNull();
  });

  it("a re-import keeps the schedule of a template the owner set running", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = makeContext(sqlite);
    importDomainRecord(ctx, "expenseProfiles", profile);
    sqlite
      .prepare(
        "UPDATE recurring_expenses SET status = 'active', next_date = '2027-03-13', occurrences = 2 WHERE source_id = '3101'",
      )
      .run();
    importDomainRecord(ctx, "expenseProfiles", { ...profile, vendor: "Renamed Inc." });
    expect(row(sqlite, "3101")).toMatchObject({
      status: "active",
      next_date: "2027-03-13",
      occurrences: 2,
      vendor: "Renamed Inc.",
    });
  });

  it("links expenses to their profile, and imports the profile they carry", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    importDomainRecord(makeContext(sqlite), "expenses", {
      expenseid: 9001,
      profileid: 3101,
      vendor: "Recurring Expenses Inc.",
      date: "2027-01-13",
      amount: { amount: "113.00", code: "CAD" },
      expense_profile: { ...profile, profileid: undefined },
    });
    const expense = sqlite
      .prepare("SELECT profile_source_id FROM expenses WHERE source_id = '9001'")
      .get() as { profile_source_id: string };
    expect(expense.profile_source_id).toBe("3101");
    expect(row(sqlite, "3101")).toMatchObject({ status: "paused", frequency: "m" });
  });
});
