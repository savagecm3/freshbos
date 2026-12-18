import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
import { importDomainRecord } from "./index";

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

describe("importing other income", () => {
  it("normalizes records of the otherIncomes endpoint", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const ctx = {
      sqlite,
      importedAt: "2026-01-01T00:00:00.000Z",
      identity: {
        userSourceId: "u-1",
        businessSourceId: "b-1",
        accountSourceId: "acct-1",
        baseCurrency: "EUR",
        timezone: "UTC",
      },
    };
    importDomainRecord(ctx, "otherIncomes", {
      incomeid: 1,
      id: 1,
      category_name: "Interest",
      amount: { amount: "3.50", code: "EUR" },
      date: "2026-01-02",
    });
    expect(
      sqlite
        .prepare("SELECT source_id, category_name, amount, currency_code FROM other_incomes")
        .all(),
    ).toEqual([
      { source_id: "1", category_name: "Interest", amount: "3.50", currency_code: "EUR" },
    ]);
  });
});
