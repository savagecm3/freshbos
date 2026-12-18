import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzleDurableSqlite } from "drizzle-orm/durable-sqlite";
import { drizzle as drizzleSqliteProxy } from "drizzle-orm/sqlite-proxy";
import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { migrateDatabase } from "./migrations";
import type { MigratableDatabase } from "./migrations";
import * as schema from "./schema";
import { BASELINE_SCHEMA_SQL } from "./schema-sql";

/** The synchronous SQLite handle (better-sqlite3 API; the Durable Object adapter implements it). */
export type SqliteDatabase = Database.Database;
/** Drizzle client over that handle. */
export type DatabaseClient = BetterSQLite3Database<typeof schema>;

export type SqlStorageValue = ArrayBuffer | string | number | null;

export interface SqlStorageCursor<
  T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>,
> {
  toArray(): T[];
  one(): T;
  raw<U extends SqlStorageValue[] = SqlStorageValue[]>(): IterableIterator<U> & {
    toArray?: () => U[];
  };
  next(): IteratorResult<T>;
  [Symbol.iterator](): IterableIterator<T>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface CloudflareSqlStorage {
  exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): SqlStorageCursor<T>;
  readonly databaseSize?: number;
}

export interface CloudflareDurableObjectStorage {
  readonly sql: CloudflareSqlStorage;
  transactionSync?: <T>(closure: () => T) => T;
}

export interface CloudflareD1PreparedStatement {
  bind(...values: unknown[]): CloudflareD1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean }>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  raw<T = unknown[]>(): Promise<T[]>;
  run(): Promise<{ success: boolean; meta?: Record<string, unknown> }>;
}

export interface CloudflareD1Database {
  prepare(query: string): CloudflareD1PreparedStatement;
  batch<T = unknown>(statements: CloudflareD1PreparedStatement[]): Promise<T[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
}

export interface CloudflareDurableObjectContext {
  storage: CloudflareDurableObjectStorage;
  id: { toString(): string; name?: string };
  waitUntil(promise: Promise<unknown>): void;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export type RunResultLike = {
  changes: number;
  lastInsertRowid: number | bigint;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value) || value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return false;
  return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
}

function normalizeBindingValue(value: unknown): SqlStorageValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number" || typeof value === "string") return value;
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
  }
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

/**
 * Translates named parameters (@foo, :foo, $foo) when a plain object is bound,
 * or normalizes positional parameters for Cloudflare SqlStorage.exec().
 *
 * Quoted strings/identifiers and SQL comments are copied verbatim, so `-- @foo` or
 * `'a:b'` are never mistaken for parameters. Like better-sqlite3, a named parameter
 * missing from the bound object throws instead of silently binding NULL.
 */
export function prepareQueryAndBindings(
  sqlText: string,
  rawArgs: unknown[],
): { sql: string; bindings: SqlStorageValue[] } {
  if (rawArgs.length === 0) {
    return { sql: sqlText, bindings: [] };
  }

  if (rawArgs.length === 1 && isPlainObject(rawArgs[0])) {
    const namedParams = rawArgs[0];
    const bindings: SqlStorageValue[] = [];
    let convertedSql = "";
    let i = 0;
    const len = sqlText.length;

    const copyQuoted = (quote: string) => {
      convertedSql += sqlText[i];
      i++;
      while (i < len) {
        const c = sqlText[i];
        convertedSql += c;
        i++;
        if (c === quote) {
          if (i < len && sqlText[i] === quote) {
            convertedSql += sqlText[i];
            i++;
          } else {
            break;
          }
        }
      }
    };

    while (i < len) {
      const ch = sqlText[i];
      // Quoted string literals and identifiers ('', "", ``) are preserved as-is.
      if (ch === "'" || ch === '"' || ch === "`") {
        copyQuoted(ch);
        continue;
      }
      // [bracketed identifiers]
      if (ch === "[") {
        const end = sqlText.indexOf("]", i);
        const stop = end === -1 ? len : end + 1;
        convertedSql += sqlText.slice(i, stop);
        i = stop;
        continue;
      }
      // -- line comment
      if (ch === "-" && sqlText[i + 1] === "-") {
        const end = sqlText.indexOf("\n", i);
        const stop = end === -1 ? len : end;
        convertedSql += sqlText.slice(i, stop);
        i = stop;
        continue;
      }
      // /* block comment */
      if (ch === "/" && sqlText[i + 1] === "*") {
        const end = sqlText.indexOf("*/", i + 2);
        const stop = end === -1 ? len : end + 2;
        convertedSql += sqlText.slice(i, stop);
        i = stop;
        continue;
      }
      // Named parameter: @param, :param, $param
      if (
        (ch === "@" || ch === ":" || ch === "$") &&
        i + 1 < len &&
        /[a-zA-Z_]/.test(sqlText[i + 1])
      ) {
        let j = i + 1;
        while (j < len && /[a-zA-Z0-9_]/.test(sqlText[j])) {
          j++;
        }
        const paramName = sqlText.slice(i + 1, j);
        if (!Object.hasOwn(namedParams, paramName)) {
          throw new RangeError(`Missing named parameter "${paramName}"`);
        }
        convertedSql += "?";
        bindings.push(normalizeBindingValue(namedParams[paramName]));
        i = j;
        continue;
      }
      convertedSql += ch;
      i++;
    }

    return { sql: convertedSql, bindings };
  }

  const flatArgs =
    rawArgs.length === 1 && Array.isArray(rawArgs[0]) ? (rawArgs[0] as unknown[]) : rawArgs;

  return {
    sql: sqlText,
    bindings: flatArgs.map(normalizeBindingValue),
  };
}

/**
 * Splits a multi-statement SQL script into individual statements while respecting
 * single-quoted strings, double-quoted identifiers, line comments, and block comments.
 */
export function splitSqlStatements(sqlScript: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  const len = sqlScript.length;

  while (i < len) {
    const ch = sqlScript[i];

    // Single-line comment --
    if (ch === "-" && i + 1 < len && sqlScript[i + 1] === "-") {
      while (i < len && sqlScript[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && i + 1 < len && sqlScript[i + 1] === "*") {
      i += 2;
      while (i < len && !(sqlScript[i] === "*" && i + 1 < len && sqlScript[i + 1] === "/")) {
        i++;
      }
      i += 2;
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      current += ch;
      i++;
      while (i < len) {
        const c = sqlScript[i];
        current += c;
        i++;
        if (c === "'") {
          if (i < len && sqlScript[i] === "'") {
            current += sqlScript[i];
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      current += ch;
      i++;
      while (i < len) {
        const c = sqlScript[i];
        current += c;
        i++;
        if (c === '"') {
          if (i < len && sqlScript[i] === '"') {
            current += sqlScript[i];
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  const trailing = current.trim();
  if (trailing.length > 0) {
    statements.push(trailing);
  }

  return statements;
}

function cursorRawToArray(cursor: SqlStorageCursor): SqlStorageValue[][] {
  const rawIter = cursor.raw();
  if (typeof rawIter.toArray === "function") {
    return rawIter.toArray();
  }
  return Array.from(rawIter);
}

export class SqliteStatementAdapter {
  private readonly sqlStorage: CloudflareSqlStorage;
  private readonly queryText: string;
  private isRawMode: boolean;

  constructor(sqlStorage: CloudflareSqlStorage, queryText: string, isRawMode = false) {
    this.sqlStorage = sqlStorage;
    this.queryText = queryText;
    this.isRawMode = isRawMode;
  }

  raw(rawMode = true): SqliteStatementAdapter {
    return new SqliteStatementAdapter(this.sqlStorage, this.queryText, rawMode);
  }

  all(...params: unknown[]): unknown[] {
    const { sql, bindings } = prepareQueryAndBindings(this.queryText, params);
    const cursor =
      bindings.length > 0 ? this.sqlStorage.exec(sql, ...bindings) : this.sqlStorage.exec(sql);
    if (this.isRawMode) {
      return cursorRawToArray(cursor);
    }
    return cursor.toArray();
  }

  get(...params: unknown[]): unknown {
    const { sql, bindings } = prepareQueryAndBindings(this.queryText, params);
    const cursor =
      bindings.length > 0 ? this.sqlStorage.exec(sql, ...bindings) : this.sqlStorage.exec(sql);
    if (this.isRawMode) {
      const rows = cursorRawToArray(cursor);
      return rows[0];
    }
    const rows = cursor.toArray();
    return rows[0];
  }

  values(...params: unknown[]): SqlStorageValue[][] {
    const { sql, bindings } = prepareQueryAndBindings(this.queryText, params);
    const cursor =
      bindings.length > 0 ? this.sqlStorage.exec(sql, ...bindings) : this.sqlStorage.exec(sql);
    return cursorRawToArray(cursor);
  }

  /**
   * Runs a write statement and reports the same values better-sqlite3 does:
   * `changes()` (rows actually inserted/updated/deleted, not index writes) and
   * `last_insert_rowid()`.
   */
  run(...params: unknown[]): RunResultLike {
    const { sql, bindings } = prepareQueryAndBindings(this.queryText, params);
    const cursor =
      bindings.length > 0 ? this.sqlStorage.exec(sql, ...bindings) : this.sqlStorage.exec(sql);
    // Drain the cursor so the statement has fully executed before reading changes().
    cursor.toArray();
    const info = this.sqlStorage
      .exec<{ changes: number; rowid: number }>(
        "SELECT changes() AS changes, last_insert_rowid() AS rowid",
      )
      .toArray()[0];
    return {
      changes: Number(info?.changes ?? 0),
      lastInsertRowid: Number(info?.rowid ?? 0),
    };
  }
}

export class SqliteStorageAdapter {
  readonly sqlStorage: CloudflareSqlStorage;
  private readonly doStorage?: CloudflareDurableObjectStorage;

  constructor(sqlOrStorage: CloudflareSqlStorage | CloudflareDurableObjectStorage) {
    if ("sql" in sqlOrStorage && sqlOrStorage.sql) {
      this.doStorage = sqlOrStorage;
      this.sqlStorage = sqlOrStorage.sql;
    } else {
      this.sqlStorage = sqlOrStorage as CloudflareSqlStorage;
    }
  }

  prepare(queryText: string): SqliteStatementAdapter {
    return new SqliteStatementAdapter(this.sqlStorage, queryText);
  }

  exec(sqlScript: string): this {
    const statements = splitSqlStatements(sqlScript);
    for (const stmt of statements) {
      this.sqlStorage.exec(stmt);
    }
    return this;
  }

  /**
   * Runs a PRAGMA. Errors propagate (as in better-sqlite3) so a failing or
   * unsupported pragma is never silently ignored.
   */
  pragma(pragmaStr: string, options?: { simple?: boolean }): unknown {
    const cursor = this.sqlStorage.exec(`PRAGMA ${pragmaStr}`);
    const rows = cursor.toArray();
    if (options?.simple) {
      const first = rows[0];
      if (!first) return undefined;
      const firstKey = Object.keys(first)[0];
      return firstKey ? first[firstKey] : undefined;
    }
    return rows;
  }

  transaction<F extends (...args: any[]) => any>(
    fn: F,
  ): F & { deferred: F; immediate: F; exclusive: F } {
    const wrapped = ((...args: Parameters<F>): ReturnType<F> => {
      // Durable Object SQL rejects BEGIN/SAVEPOINT statements, so the only way to
      // get atomicity is the storage API's transactionSync().
      if (this.doStorage && typeof this.doStorage.transactionSync === "function") {
        return this.doStorage.transactionSync(() => fn(...args));
      }
      throw new Error(
        "Transactions require Durable Object storage with transactionSync(); pass ctx.storage, not ctx.storage.sql.",
      );
    }) as F & { deferred: F; immediate: F; exclusive: F };

    wrapped.deferred = wrapped;
    wrapped.immediate = wrapped;
    wrapped.exclusive = wrapped;
    return wrapped;
  }

  close(): void {
    // Durable Object SQLite lifecycle is managed by the Cloudflare Workers runtime
  }
}

/**
 * Normalizes a CloudflareSqlStorage / DurableObjectStorage into the exact
 * interface expected by `drizzle-orm/durable-sqlite`.
 */
function createNormalizedDurableObjectStorage(
  sqlOrStorage: CloudflareSqlStorage | CloudflareDurableObjectStorage,
  adapter: SqliteStorageAdapter,
): CloudflareDurableObjectStorage {
  const rawSql = adapter.sqlStorage;

  const normalizedSql: CloudflareSqlStorage = {
    get databaseSize() {
      return rawSql.databaseSize;
    },
    exec<T extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(
      query: string,
      ...bindings: unknown[]
    ): SqlStorageCursor<T> {
      const normalizedBindings = bindings.map(normalizeBindingValue);
      const cursor =
        normalizedBindings.length > 0
          ? rawSql.exec<T>(query, ...normalizedBindings)
          : rawSql.exec<T>(query);

      return {
        toArray: () => cursor.toArray(),
        one: () => cursor.one(),
        next: () => cursor.next(),
        [Symbol.iterator]: () => cursor[Symbol.iterator](),
        get columnNames() {
          return cursor.columnNames;
        },
        get rowsRead() {
          return cursor.rowsRead;
        },
        get rowsWritten() {
          return cursor.rowsWritten;
        },
        raw<U extends SqlStorageValue[] = SqlStorageValue[]>() {
          const rawIter = cursor.raw<U>();
          if (typeof rawIter.toArray === "function") {
            return rawIter;
          }
          return Object.assign(rawIter, {
            toArray: () => Array.from(rawIter),
          });
        },
      };
    },
  };

  return {
    sql: normalizedSql,
    transactionSync<T>(closure: () => T): T {
      const tx = adapter.transaction(closure);
      return tx();
    },
  };
}

/**
 * Node enables `PRAGMA foreign_keys = ON` in createDatabase(); do the same here so
 * FK cascades behave identically on both runtimes. Durable Object SQLite already
 * enforces foreign keys by default (and cannot turn them off), but it may refuse
 * PRAGMA statements it does not allow-list. A refusal is tolerated; foreign keys
 * reported as explicitly OFF is not.
 */
function enableForeignKeys(adapter: SqliteStorageAdapter): void {
  try {
    adapter.pragma("foreign_keys = ON");
  } catch {
    // Not allow-listed in this runtime; Durable Object SQLite enforces FKs by default.
  }
  let enabled: unknown;
  try {
    enabled = adapter.pragma("foreign_keys", { simple: true });
  } catch {
    return;
  }
  if (enabled !== undefined && Number(enabled) === 0) {
    throw new Error("SQLite foreign key enforcement is off and could not be enabled.");
  }
}

/**
 * Creates a `{ sqlite, db }` pair backed by Cloudflare Workers Durable Object SQLite (`ctx.storage.sql`)
 * that is 100% API-compatible and type-compatible with Node.js `better-sqlite3` + Drizzle ORM.
 */
export function createWorkerSqliteDatabase(
  sqlOrStorage: CloudflareSqlStorage | CloudflareDurableObjectStorage,
): {
  sqlite: Database.Database;
  db: BetterSQLite3Database<typeof schema>;
} {
  const adapter = new SqliteStorageAdapter(sqlOrStorage);
  enableForeignKeys(adapter);
  const doStorage = createNormalizedDurableObjectStorage(sqlOrStorage, adapter);
  const db = drizzleDurableSqlite(doStorage as unknown as DurableObjectStorage, {
    schema,
  }) as unknown as BetterSQLite3Database<typeof schema>;

  return {
    sqlite: adapter as unknown as Database.Database,
    db,
  };
}

/**
 * Optional Drizzle `sqlite-proxy` adapter for asynchronous Cloudflare D1 (`env.D1_DB`)
 * or remote SQLite execution.
 */
export function createD1ProxyDatabase(
  d1OrSql: CloudflareD1Database | CloudflareSqlStorage,
): SqliteRemoteDatabase<typeof schema> {
  if ("prepare" in d1OrSql) {
    return drizzleSqliteProxy(
      async (sql, params, method) => {
        const stmt = d1OrSql.prepare(sql).bind(...params.map(normalizeBindingValue));
        if (method === "run") {
          await stmt.run();
          return { rows: [] };
        }
        const rawRows = await stmt.raw();
        if (method === "get") {
          return { rows: rawRows[0] };
        }
        return { rows: rawRows };
      },
      { schema },
    );
  }

  const adapter = new SqliteStorageAdapter(d1OrSql);
  return drizzleSqliteProxy(
    async (sql, params, method) => {
      const stmt = adapter.prepare(sql);
      if (method === "run") {
        stmt.run(...params);
        return { rows: [] };
      }
      const rawRows = stmt.values(...params);
      if (method === "get") {
        return { rows: rawRows[0] };
      }
      return { rows: rawRows };
    },
    { schema },
  );
}

/**
 * @deprecated The schema now lives in `./schema-sql` and is applied through the
 * versioned migrator in `./migrations`. Kept as an alias for existing imports.
 */
export const WORKER_SCHEMA_DDL = BASELINE_SCHEMA_SQL;

/** Create or upgrade the schema inside the Durable Object (runs versioned migrations). */
export function ensureWorkerSchema(sqlite: MigratableDatabase): void {
  migrateDatabase(sqlite);
}
