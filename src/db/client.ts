/**
 * Database entry point. The app runs on Durable Object SQLite (./d1-adapter), which exposes the same
 * synchronous API as the local SQLite used by tests and CLI tools, so the repositories run unchanged
 * on both. `createDatabase` (local SQLite files) is for tests and src/scripts only.
 */
export {
  type CloudflareD1Database,
  type CloudflareDurableObjectContext,
  type CloudflareDurableObjectStorage,
  type CloudflareSqlStorage,
  type DatabaseClient,
  type SqliteDatabase,
  createD1ProxyDatabase,
  createWorkerSqliteDatabase,
  ensureWorkerSchema,
  SqliteStorageAdapter,
  splitSqlStatements,
  WORKER_SCHEMA_DDL,
} from "./d1-adapter";
export { latestSchemaVersion, migrateDatabase } from "./migrations";
export { BASELINE_SCHEMA_SQL } from "./schema-sql";
export { createDatabase } from "./node-sqlite";
