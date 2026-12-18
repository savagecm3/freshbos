import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../db/migrations";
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
      baseCurrency: "EUR",
      timezone: "UTC",
    },
  };
}

function seedDefault(db: Database.Database, number: string, name: string, type: string) {
  const sourceId = `default-${number}`;
  db.prepare(
    `INSERT INTO journal_entry_accounts (source_id, account_number, name, account_name, account_type, balance, currency_code, custom, created_at, sub_accounts_json, raw_json)
     VALUES (?, ?, ?, ?, ?, '0.00', 'EUR', 0, '2026-01-01', '[]', ?)`,
  ).run(sourceId, number, name, name, type, JSON.stringify({ id: sourceId, seeded: true }));
}

describe("importing the chart of accounts over a fresh install", () => {
  it("merges seeded default accounts into imported ones instead of duplicating them", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    seedDefault(sqlite, "1000", "Cash", "asset");
    seedDefault(sqlite, "4000", "Sales", "income");
    seedDefault(sqlite, "6000", "Operating Expenses", "expense");

    // A ledger line and a manual entry the user posted against the seeded Cash account.
    sqlite
      .prepare(
        "INSERT INTO journal_entry_details (source_id, account_source_id, raw_json) VALUES ('manual-1-0', 'default-1000', '{}')",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO manual_journal_entries (source_id, lines_json, raw_json) VALUES ('manual-1', ?, '{}')",
      )
      .run(JSON.stringify([{ accountSourceId: "default-1000", debit: "10.00" }]));

    const ctx = makeContext(sqlite);
    // Matches by number.
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 501,
      account_number: "1000",
      account_name: "Cash",
      account_type: "asset",
    });
    // Matches by name (different number).
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 502,
      account_number: "4100",
      account_name: "sales",
      account_type: "income",
    });
    // No match: added alongside.
    importDomainRecord(ctx, "journalEntryAccounts", {
      accountid: 503,
      account_number: "7000",
      account_name: "Travel",
      account_type: "expense",
    });

    const ids = (
      sqlite
        .prepare("SELECT source_id FROM journal_entry_accounts ORDER BY source_id")
        .all() as Array<{ source_id: string }>
    ).map((r) => r.source_id);
    expect(ids).toEqual(["501", "502", "503", "default-6000"]);

    const detail = sqlite
      .prepare("SELECT account_source_id FROM journal_entry_details WHERE source_id = 'manual-1-0'")
      .get() as {
      account_source_id: string;
    };
    expect(detail.account_source_id).toBe("501");
    const manual = sqlite
      .prepare("SELECT lines_json FROM manual_journal_entries WHERE source_id = 'manual-1'")
      .get() as { lines_json: string };
    expect(JSON.parse(manual.lines_json)[0].accountSourceId).toBe("501");
  });

  it("re-importing is idempotent", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    seedDefault(sqlite, "1000", "Cash", "asset");
    const ctx = makeContext(sqlite);
    const raw = {
      accountid: 501,
      account_number: "1000",
      account_name: "Cash",
      account_type: "asset",
    };
    importDomainRecord(ctx, "journalEntryAccounts", raw);
    importDomainRecord(ctx, "journalEntryAccounts", raw);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM journal_entry_accounts").get()).toEqual({
      n: 1,
    });
  });
});
