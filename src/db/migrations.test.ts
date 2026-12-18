import Database from "better-sqlite3";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  latestSchemaVersion,
  migrateDatabase,
  MIGRATIONS,
  renameCategorizerId,
} from "./migrations";
import * as schema from "./schema";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function tableColumns(db: Database.Database): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    out[name] = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>)
      .map((c) => c.name)
      .sort();
  }
  return out;
}

describe("migrateDatabase", () => {
  it("creates an empty schema that matches the Drizzle schema exactly", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);

    const actual = tableColumns(sqlite);
    const expected: Record<string, string[]> = {};
    for (const value of Object.values(schema)) {
      if (value instanceof SQLiteTable) {
        const config = getTableConfig(value);
        expected[config.name] = config.columns.map((c) => c.name).sort();
      }
    }
    expect(actual).toEqual(expected);
  });

  it("seeds no data on a fresh install", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    for (const table of Object.keys(tableColumns(sqlite))) {
      if (table === "schema_migrations") continue;
      const { n } = sqlite.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number };
      expect({ table, n }).toEqual({ table, n: 0 });
    }
  });

  it("is idempotent and records the schema version", () => {
    sqlite = new Database(":memory:");
    // Ids may skip numbers (branches reserve them): count the migrations, not the highest id.
    expect(migrateDatabase(sqlite).length).toBe(MIGRATIONS.length);
    expect(migrateDatabase(sqlite)).toEqual([]);
    const { v } = sqlite.prepare("SELECT max(id) AS v FROM schema_migrations").get() as {
      v: number;
    };
    expect(v).toBe(latestSchemaVersion());
  });

  it("upgrades a database created by the old hand-written schema", () => {
    sqlite = new Database(":memory:");
    // An old install: a table missing newer columns and holding bank secrets in raw_json.
    sqlite.exec(`
      CREATE TABLE businesses (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE, name TEXT, raw_json TEXT NOT NULL);
      CREATE TABLE bank_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE, institution_name TEXT,
        account_name TEXT, account_mask TEXT, account_type TEXT, currency_code TEXT, balance TEXT,
        status TEXT, last_synced_at TEXT, raw_json TEXT NOT NULL
      );
      INSERT INTO businesses (source_id, name, raw_json) VALUES ('b1', 'Acme Inc.', '{}');
      INSERT INTO bank_connections (source_id, raw_json)
        VALUES ('plaid-1', '{"provider":"plaid","accessToken":"tok","secret":"s","clientId":"c","account_name":"Checking"}');
    `);
    migrateDatabase(sqlite);

    const columns = tableColumns(sqlite).businesses;
    expect(columns).toContain("date_format");
    expect(columns).toContain("updated_at");
    expect(sqlite.prepare("SELECT name FROM businesses").get()).toEqual({ name: "Acme Inc." });

    const raw = JSON.parse(
      (sqlite.prepare("SELECT raw_json FROM bank_connections").get() as { raw_json: string })
        .raw_json,
    );
    expect(raw).toEqual({ provider: "plaid", account_name: "Checking" });
    const cred = sqlite
      .prepare("SELECT provider, payload FROM bank_connection_credentials")
      .get() as {
      provider: string;
      payload: string;
    };
    expect(cred.provider).toBe("plaid");
    expect(JSON.parse(cred.payload)).toEqual({ accessToken: "tok" });
  });
  it("adds missing columns before creating indexes on them", () => {
    sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE business_resources (
        id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint_id TEXT NOT NULL, source_id TEXT NOT NULL, raw_json TEXT NOT NULL
      );
    `);
    migrateDatabase(sqlite);
    const indexes = sqlite.prepare("PRAGMA index_list(business_resources)").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((i) => i.name)).toContain("business_resources_project_idx");
  });

  it("finds child rows by parent id without scanning the whole table", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const lookups = [
      "DELETE FROM invoice_lines WHERE invoice_source_id = ?",
      "DELETE FROM invoice_payment_options WHERE invoice_source_id = ?",
      "DELETE FROM estimate_lines WHERE estimate_source_id = ?",
      "DELETE FROM expense_taxes WHERE expense_source_id = ? AND slot = ?",
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
      "SELECT * FROM file_links WHERE entity_type = ? AND entity_source_id = ?",
      "DELETE FROM project_services WHERE project_source_id = ?",
      "DELETE FROM service_rates WHERE service_source_id = ?",
      "DELETE FROM credit_note_lines WHERE credit_note_source_id = ?",
      "DELETE FROM report_rows WHERE report_run_source_id = ?",
    ];
    for (const sql of lookups) {
      const params = (sql.match(/\?/g) ?? []).map(() => null);
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
        detail: string;
      }>;
      expect({ sql, plan: plan.map((p) => p.detail) }).toEqual({
        sql,
        plan: [expect.stringMatching(/^SEARCH .* USING INDEX/)],
      });
    }
  });

  it("renames the legacy expense categorizer app id in stored JSON", () => {
    expect(
      renameCategorizerId({
        settings: {
          apps: { connectedApps: ["author-expense-categorizer", "expense-categorizer", "stripe"] },
        },
        autoCategorizedBy: "author-expense-categorizer",
        note: "author-expense-categorizer ran",
      }),
    ).toEqual({
      settings: { apps: { connectedApps: ["expense-categorizer", "stripe"] } },
      autoCategorizedBy: "expense-categorizer",
      note: "author-expense-categorizer ran",
    });

    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    // An install from before migration 3.
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 3;
      INSERT INTO business_settings (raw_json) VALUES ('{"apps":{"connectedApps":["author-expense-categorizer","stripe"]}}');
      INSERT INTO expenses (source_id, raw_json) VALUES ('e1', '{"autoCategorizedBy":"author-expense-categorizer","amount":"1.00"}');
      INSERT INTO expenses (source_id, raw_json) VALUES ('e2', '{"amount":"2.00"}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["3_rename_expense_categorizer_app_id"]);
    const settings = sqlite.prepare("SELECT raw_json FROM business_settings").get() as {
      raw_json: string;
    };
    expect(JSON.parse(settings.raw_json)).toEqual({
      apps: { connectedApps: ["expense-categorizer", "stripe"] },
    });
    const rows = sqlite
      .prepare("SELECT source_id, raw_json FROM expenses ORDER BY source_id")
      .all() as Array<{ source_id: string; raw_json: string }>;
    expect(rows.map((r) => JSON.parse(r.raw_json))).toEqual([
      { autoCategorizedBy: "expense-categorizer", amount: "1.00" },
      { amount: "2.00" },
    ]);
  });
  it("scrubs passwords and secrets from stored activity events", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`DELETE FROM schema_migrations WHERE id = 4;`);
    const insert = sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, '2020-01-01T00:00:00Z')",
    );
    insert.run(
      "settings.profile.update",
      JSON.stringify({
        userSourceId: "u1",
        body: { firstName: "Jane", newPassword: "hunter2hunter2", currentPassword: "old-pass" },
      }),
    );
    insert.run(
      "settings.emails.update",
      JSON.stringify({
        body: { smtpHost: "smtp.example.com", smtpPass: "p", apiKey: "k", smtpPassSet: true },
      }),
    );
    insert.run("auth.login", JSON.stringify({ userSourceId: "u1" }));
    expect(migrateDatabase(sqlite)).toEqual(["4_scrub_secrets_from_app_events"]);
    const rows = sqlite.prepare("SELECT payload_json FROM app_events ORDER BY id").all() as Array<{
      payload_json: string;
    }>;
    expect(rows.map((r) => JSON.parse(r.payload_json))).toEqual([
      { userSourceId: "u1", body: { firstName: "Jane" } },
      { body: { smtpHost: "smtp.example.com", smtpPassSet: true } },
      { userSourceId: "u1" },
    ]);
  });
});
