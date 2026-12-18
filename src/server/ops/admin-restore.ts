/**
 * Restoring a backup (`pnpm run restore`, POST /api/admin/restore). A backup is bigger than one
 * request, so it is loaded in steps:
 *
 *   1. `start`: the backup's tables, columns and row counts. Checked against this database (every
 *      table and column must exist here) before anything is written; then one empty staging table
 *      (`_restore_<table>`) is made per table.
 *   2. `rows`: the rows, a batch at a time, inserted into the staging tables with bound parameters
 *      (binary values never become SQL text, so no statement comes near the 100 KB limit).
 *   3. `commit`: checks every table got all of its rows, then in ONE transaction clears the live
 *      tables, copies the staged rows in and drops the staging tables. If any of it fails the
 *      transaction rolls back and the live data is untouched.
 *
 * Until `commit`, the live data is never touched: a backup that can't be loaded (unknown table or
 * column, bad value, missing rows, an interrupted upload) leaves the target exactly as it was.
 */
import { z } from "zod";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { RESTORE_CLEARED_TABLES } from "../../scripts/lib/backup-file";
import type { AppServices } from "../app-context";
import { forgetAuthInstances } from "../auth/handler";
import { clearMerchantModelCache } from "../services/banking-service";
import { appTables, RESTORE_TABLE_PREFIX } from "./admin";
import { defineOp, OpError } from "./types";

/** Durable Object SQLite allows at most 100 bound parameters per statement. */
const MAX_COLUMNS = 100;
const STATE_TABLE = `${RESTORE_TABLE_PREFIX}state`;
/** A restore signs everyone out (connected MCP apps too): these are cleared even though backups leave them out. */
const ALWAYS_CLEARED = [...RESTORE_CLEARED_TABLES, "auth_sessions", "auth_tokens"];

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const stagingTable = (name: string) => `${RESTORE_TABLE_PREFIX}t_${name}`;

const HexCell = z.object({ $hex: z.string().regex(/^(?:[0-9a-fA-F]{2})*$/, "Invalid hex") });
const Cell = z.union([z.string(), z.number(), z.null(), HexCell]);

const RestoreTable = z.object({
  name: z.string().min(1).max(128),
  columns: z.array(z.string().min(1).max(128)).max(MAX_COLUMNS),
  rows: z.number().int().min(0),
});

export const RestoreInput = z.discriminatedUnion("step", [
  z.object({ step: z.literal("start"), tables: z.array(RestoreTable).min(1).max(1000) }),
  z.object({
    step: z.literal("rows"),
    restoreId: z.string().min(1).max(100),
    table: z.string().min(1).max(128),
    rows: z.array(z.record(z.string(), Cell)).min(1).max(10_000),
  }),
  z.object({ step: z.literal("commit"), restoreId: z.string().min(1).max(100) }),
  z.object({ step: z.literal("abort") }),
]);
export type RestoreInput = z.infer<typeof RestoreInput>;
type RestorePlan = Array<z.infer<typeof RestoreTable>>;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function columnsOf(sqlite: SqliteDatabase, table: string): string[] {
  return (
    sqlite.prepare(`PRAGMA table_info(${ident(table)})`).all() as Array<{ name: string }>
  ).map((c) => c.name);
}

/**
 * `names` ordered parents first: a table comes after every table its foreign keys reference
 * (`PRAGMA foreign_key_list`). Inserts run in this order, deletes in reverse. (Alphabetical order
 * deleted oauth_refresh_token before oauth_access_token, which references it: #116.) Ties, and
 * tables in a reference cycle, keep alphabetical order.
 */
export function foreignKeyOrder(sqlite: SqliteDatabase, names: string[]): string[] {
  const set = new Set(names);
  const parents = new Map<string, Set<string>>();
  for (const name of set) {
    const refs = (
      sqlite.prepare(`PRAGMA foreign_key_list(${ident(name)})`).all() as Array<{ table: string }>
    )
      .map((r) => r.table)
      .filter((t) => t !== name && set.has(t));
    parents.set(name, new Set(refs));
  }
  const ordered: string[] = [];
  const done = new Set<string>();
  const remaining = [...set].sort();
  while (remaining.length) {
    const i = remaining.findIndex((n) => [...parents.get(n)!].every((p) => done.has(p)));
    // A cycle: take the first table left.
    const [next] = remaining.splice(i < 0 ? 0 : i, 1);
    ordered.push(next!);
    done.add(next!);
  }
  return ordered;
}

/** Drops every staging table (an unfinished or finished restore). */
function dropStaging(sqlite: SqliteDatabase): void {
  const names = (
    sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
      name: string;
    }>
  )
    .map((r) => r.name)
    .filter((name) => name.startsWith(RESTORE_TABLE_PREFIX));
  for (const name of names) sqlite.prepare(`DROP TABLE IF EXISTS ${ident(name)}`).run();
}

function loadPlan(sqlite: SqliteDatabase, restoreId: string): RestorePlan {
  const exists = sqlite
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(STATE_TABLE);
  const state = exists
    ? (sqlite.prepare(`SELECT id, plan FROM ${ident(STATE_TABLE)} LIMIT 1`).get() as
        | { id: string; plan: string }
        | undefined)
    : undefined;
  if (!state || state.id !== restoreId)
    throw new OpError(409, "No restore in progress with that id (another restore replaced it?)");
  return JSON.parse(state.plan) as RestorePlan;
}

function stagedCount(sqlite: SqliteDatabase, table: string): number {
  const row = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${ident(stagingTable(table))}`).get() as {
    n: number;
  };
  return Number(row.n);
}

/** Checks the backup's tables and columns against this database. Throws 400 with every problem. */
function validatePlan(sqlite: SqliteDatabase, plan: RestorePlan): void {
  const known = new Set(appTables(sqlite));
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const t of plan) {
    if (seen.has(t.name)) problems.push(`table '${t.name}' is listed twice`);
    seen.add(t.name);
    if (!known.has(t.name)) {
      problems.push(`table '${t.name}' doesn't exist here`);
      continue;
    }
    if (t.rows > 0 && t.columns.length === 0) problems.push(`table '${t.name}' has no columns`);
    if (new Set(t.columns).size !== t.columns.length)
      problems.push(`table '${t.name}' lists a column twice`);
    const have = new Set(columnsOf(sqlite, t.name));
    for (const c of t.columns)
      if (!have.has(c)) problems.push(`column '${t.name}.${c}' doesn't exist here`);
  }
  if (problems.length)
    throw new OpError(
      400,
      `This backup can't be restored here (nothing was changed): ${problems.slice(0, 10).join("; ")}${problems.length > 10 ? `; and ${problems.length - 10} more` : ""}. If it comes from a newer Freshbos, update this one first.`,
      { problems },
    );
}

export const restore = defineOp({
  access: "admin",
  input: RestoreInput,
  run: ({ sqlite, services }, input) => {
    const result = runRestore(sqlite, input);
    if (input.step === "commit") forgetRestoredCaches(services);
    return result;
  },
});

/**
 * After a restore commits: drops in-memory caches built from the replaced data, so nothing keeps
 * serving the old values (Better Auth's secret above all). Both restore paths call it: this op
 * and Settings → Backups (src/server/ops/backups.ts).
 */
export function forgetRestoredCaches(services: AppServices): void {
  forgetAuthInstances(services);
  clearMerchantModelCache(services.db);
}

/** One step of a restore (also Settings → Backups, src/server/ops/backups.ts). */
export function runRestore(sqlite: SqliteDatabase, input: RestoreInput) {
  if (input.step === "abort") {
    dropStaging(sqlite);
    return { ok: true as const, step: input.step };
  }

  if (input.step === "start") {
    validatePlan(sqlite, input.tables);
    const restoreId = crypto.randomUUID();
    sqlite.transaction(() => {
      dropStaging(sqlite);
      sqlite
        .prepare(`CREATE TABLE ${ident(STATE_TABLE)} (id TEXT NOT NULL, plan TEXT NOT NULL)`)
        .run();
      sqlite
        .prepare(`INSERT INTO ${ident(STATE_TABLE)} (id, plan) VALUES (?, ?)`)
        .run(restoreId, JSON.stringify(input.tables));
      for (const t of input.tables) {
        if (!t.columns.length) continue;
        // Untyped columns: values are kept exactly as sent and converted only when copied in.
        sqlite
          .prepare(
            `CREATE TABLE ${ident(stagingTable(t.name))} (${t.columns.map(ident).join(", ")})`,
          )
          .run();
      }
    })();
    return { ok: true as const, step: input.step, restoreId };
  }

  const plan = loadPlan(sqlite, input.restoreId);

  if (input.step === "rows") {
    const table = plan.find((t) => t.name === input.table);
    if (!table) throw new OpError(400, `Table '${input.table}' isn't part of this restore`);
    const allowed = new Set(table.columns);
    const staged = table.columns.length ? stagedCount(sqlite, table.name) : 0;
    if (staged + input.rows.length > table.rows)
      throw new OpError(
        400,
        `Table '${table.name}' got more rows than the backup lists (${table.rows})`,
      );
    sqlite.transaction(() => {
      for (const row of input.rows) {
        const cols = Object.keys(row);
        const unknown = cols.find((c) => !allowed.has(c));
        if (unknown || !cols.length)
          throw new OpError(400, `Row for '${table.name}' has unknown column '${unknown ?? ""}'`);
        const values = cols.map((c) => {
          const v = row[c];
          return v !== null && typeof v === "object" ? hexToBytes(v.$hex) : v;
        });
        sqlite
          .prepare(
            `INSERT INTO ${ident(stagingTable(table.name))} (${cols.map(ident).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .run(...values);
      }
    })();
    return { ok: true as const, step: input.step, staged: staged + input.rows.length };
  }

  // commit
  const missing = plan
    .filter((t) => t.columns.length && stagedCount(sqlite, t.name) !== t.rows)
    .map((t) => `${t.name} (${stagedCount(sqlite, t.name)} of ${t.rows} rows)`);
  if (missing.length)
    throw new OpError(
      400,
      `The backup didn't finish uploading (nothing was changed): ${missing.slice(0, 10).join(", ")}`,
    );
  const existing = new Set(appTables(sqlite));
  // Parents first, by foreign keys: children are deleted before the rows they reference, and
  // parents are inserted before the rows that reference them.
  const order = foreignKeyOrder(sqlite, [
    ...new Set([...ALWAYS_CLEARED.filter((n) => existing.has(n)), ...plan.map((t) => t.name)]),
  ]);
  const byName = new Map(plan.map((t) => [t.name, t]));
  const inserts = order.flatMap((name) => byName.get(name) ?? []);
  let rows = 0;
  try {
    sqlite.transaction(() => {
      for (const name of [...order].reverse()) sqlite.prepare(`DELETE FROM ${ident(name)}`).run();
      for (const t of inserts) {
        if (!t.columns.length || !t.rows) continue;
        const cols = t.columns.map(ident).join(", ");
        rows += sqlite
          .prepare(
            `INSERT OR REPLACE INTO ${ident(t.name)} (${cols}) SELECT ${cols} FROM ${ident(stagingTable(t.name))} ORDER BY rowid`,
          )
          .run().changes;
      }
      dropStaging(sqlite);
    })();
  } catch (err) {
    dropStaging(sqlite);
    throw new OpError(
      400,
      `Restore failed and was rolled back (nothing was changed): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { ok: true as const, step: input.step, tables: plan.length, rows };
}
