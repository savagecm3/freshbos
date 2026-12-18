/**
 * Node-only: opens a SQLite file with better-sqlite3. Used by unit tests (in-memory databases) and
 * the local CLI tools in src/scripts (FreshBooks import/export, backups). The Worker never imports
 * this: it runs on Durable Object SQLite through ./d1-adapter.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type Database from "better-sqlite3";
import type { DatabaseClient } from "./d1-adapter";
import { migrateDatabase } from "./migrations";
import * as schema from "./schema";

/**
 * Open the SQLite database. By default the schema is created/upgraded on open (versioned
 * migrations, see ./migrations.ts), so every script works on a fresh database without a separate
 * `db:migrate` step. In-memory databases (tests) are not migrated unless `migrate: true` is passed.
 */
export function createDatabase(
  databaseUrl = process.env.DATABASE_URL ?? "./data/freshbos.sqlite",
  options: { migrate?: boolean } = {},
): {
  sqlite: Database.Database;
  db: DatabaseClient;
} {
  const filePath = databaseUrl.replace(/^file:/, "");
  if (filePath !== ":memory:") {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  const req = createRequire(import.meta.url);
  const BetterSqlite3 = req("better-sqlite3") as typeof Database;
  const { drizzle } = req(
    "drizzle-orm/better-sqlite3",
  ) as typeof import("drizzle-orm/better-sqlite3");

  const sqlite = new BetterSqlite3(filePath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  if (options.migrate ?? filePath !== ":memory:") migrateDatabase(sqlite);

  return {
    sqlite,
    db: drizzle(sqlite, { schema }),
  };
}
