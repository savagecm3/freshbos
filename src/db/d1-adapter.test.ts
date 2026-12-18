import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createWorkerSqliteDatabase,
  prepareQueryAndBindings,
  SqliteStorageAdapter,
} from "./d1-adapter";
import type {
  CloudflareDurableObjectStorage,
  CloudflareSqlStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "./d1-adapter";
import { migrateDatabase } from "./migrations";
import * as schema from "./schema";

/**
 * A stand-in for Durable Object `ctx.storage`, backed by better-sqlite3 and with the
 * same restrictions as the real thing: BEGIN/SAVEPOINT statements are rejected, and
 * `rowsWritten` counts index writes too (so it is NOT the affected-row count).
 */
function fakeDurableObjectStorage(
  sqlite: Database.Database,
  options: { transactionSync?: boolean } = {},
) {
  const sql: CloudflareSqlStorage = {
    exec<T extends Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> {
      if (/^\s*(BEGIN|SAVEPOINT|RELEASE|ROLLBACK|COMMIT)\b/i.test(query)) {
        throw new Error(
          "To execute a transaction, please use the state.storage.transaction() API instead.",
        );
      }
      const stmt = sqlite.prepare(query);
      let rows: T[] = [];
      let rowsWritten = 0;
      if (stmt.reader) {
        rows = stmt.all(...bindings) as T[];
      } else {
        const info = stmt.run(...bindings);
        rowsWritten = info.changes * 3; // pretend index writes inflate the count
      }
      const columnNames = rows[0] ? Object.keys(rows[0]) : [];
      const cursor: SqlStorageCursor<T> = {
        toArray: () => rows,
        one: () => rows[0],
        next: () => ({ done: true, value: undefined }) as IteratorResult<T>,
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        columnNames,
        rowsRead: rows.length,
        rowsWritten,
        raw<U extends SqlStorageValue[]>() {
          const values = rows.map((r) => Object.values(r)) as U[];
          return Object.assign(values[Symbol.iterator](), { toArray: () => values });
        },
      };
      return cursor;
    },
  };
  const storage: CloudflareDurableObjectStorage = { sql };
  if (options.transactionSync !== false) {
    storage.transactionSync = <T>(closure: () => T) => sqlite.transaction(closure)();
  }
  return storage;
}

let sqlite: Database.Database | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

describe("prepareQueryAndBindings", () => {
  it("ignores parameter-like text in comments and quotes", () => {
    const { sql, bindings } = prepareQueryAndBindings(
      "SELECT ':x' AS a, \"@y\" -- @z ignored\n, /* $w */ @id AS b",
      [{ id: 7 }],
    );
    expect(sql).toBe("SELECT ':x' AS a, \"@y\" -- @z ignored\n, /* $w */ ? AS b");
    expect(bindings).toEqual([7]);
  });

  it("throws when a named parameter is missing instead of binding NULL", () => {
    expect(() => prepareQueryAndBindings("SELECT @a, @b", [{ a: 1 }])).toThrow(
      /Missing named parameter "b"/,
    );
  });

  it("binds an explicit undefined/null value as NULL", () => {
    expect(prepareQueryAndBindings("SELECT @a", [{ a: undefined }]).bindings).toEqual([null]);
  });
});

describe("SqliteStorageAdapter", () => {
  it("reports changes() and last_insert_rowid() like better-sqlite3", () => {
    sqlite = new Database(":memory:");
    const adapter = new SqliteStorageAdapter(fakeDurableObjectStorage(sqlite));
    adapter.exec(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX t_name ON t(name);",
    );

    const first = adapter.prepare("INSERT INTO t (name) VALUES (@name)").run({ name: "a" });
    expect(first).toEqual({ changes: 1, lastInsertRowid: 1 });
    const second = adapter.prepare("INSERT INTO t (name) VALUES (?)").run("b");
    expect(second).toEqual({ changes: 1, lastInsertRowid: 2 });
    const update = adapter.prepare("UPDATE t SET name = 'z'").run();
    expect(update.changes).toBe(2);
  });

  it("requires transactionSync instead of issuing SAVEPOINT statements", () => {
    sqlite = new Database(":memory:");
    const adapter = new SqliteStorageAdapter(
      fakeDurableObjectStorage(sqlite, { transactionSync: false }),
    );
    expect(() => adapter.transaction(() => 1)()).toThrow(/transactionSync/);
  });

  it("rolls back through transactionSync on error", () => {
    sqlite = new Database(":memory:");
    const adapter = new SqliteStorageAdapter(fakeDurableObjectStorage(sqlite));
    adapter.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    expect(() =>
      adapter.transaction(() => {
        adapter.prepare("INSERT INTO t (id) VALUES (1)").run();
        throw new Error("boom");
      })(),
    ).toThrow("boom");
    expect(adapter.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 0 });
  });

  it("propagates pragma errors instead of returning []", () => {
    sqlite = new Database(":memory:");
    const adapter = new SqliteStorageAdapter(fakeDurableObjectStorage(sqlite));
    expect(() => adapter.pragma("this is not valid")).toThrow();
  });
});

describe("createWorkerSqliteDatabase", () => {
  it("runs the same migrations and repository code as Node, with foreign keys on", async () => {
    sqlite = new Database(":memory:");
    const worker = createWorkerSqliteDatabase(fakeDurableObjectStorage(sqlite));
    expect(Number(worker.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
    migrateDatabase(worker.sqlite);

    const node = new Database(":memory:");
    try {
      migrateDatabase(node);
      const tables = (db: { prepare(sql: string): { all(): unknown[] } }) =>
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
      expect(tables(worker.sqlite)).toEqual(tables(node));
    } finally {
      node.close();
    }

    const inserted = worker.sqlite
      .prepare(
        "INSERT INTO business_settings (business_source_id, company_name, raw_json) VALUES (@biz, @name, '{}')",
      )
      .run({ biz: "b1", name: "Acme Inc." });
    expect(inserted.changes).toBe(1);
    const rows = await worker.db
      .select()
      .from(schema.businessSettings)
      .where(eq(schema.businessSettings.id, Number(inserted.lastInsertRowid)));
    expect(rows[0]?.companyName).toBe("Acme Inc.");
  });
});
