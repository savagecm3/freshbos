/**
 * Live bank connections (Plaid, SimpleFIN): a daily refresh, and telling the owner when one stops
 * working, as FreshBooks does ("most bank connections refresh every 24 hours";
 * https://support.freshbooks.com/hc/en-us/articles/360007323432 on fixing a connection).
 *
 * - The Durable Object alarm refreshes each live connection once a day (runBankRefreshStep).
 * - A sync that fails because the bank needs the owner (signed out, consent revoked or expired,
 *   credentials gone) marks the connection Disconnected and records `banking.connection_broken`,
 *   which emails the owners and sends a push (src/server/notifications). That happens once per
 *   break: a disconnected connection isn't refreshed again until it's reconnected or synced by hand,
 *   and a successful sync marks it Connected again.
 * - Other failures (the bank feed was briefly unreachable) are left for the next day's refresh.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { configureBankingEnv, syncBankConnection } from "../services/banking-service";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type Connection = typeof bankConnections.$inferSelect;

export const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Connections refreshed per alarm run; the rest wait for the next run. */
const BATCH = 3;

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Plaid error codes that need the owner: sign in again, or connect the account again. */
const PLAID_RECONNECT_CODES = new Set([
  "ITEM_LOGIN_REQUIRED",
  "INVALID_ACCESS_TOKEN",
  "ITEM_NOT_FOUND",
  "ACCESS_NOT_GRANTED",
  "USER_PERMISSION_REVOKED",
  "ITEM_LOCKED",
  "PENDING_EXPIRATION",
  "PENDING_DISCONNECT",
  "NO_ACCOUNTS",
]);

/** True when a sync error means the connection has to be fixed by the owner, not retried. */
export function needsReconnect(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { plaidErrorCode?: string | null; httpStatus?: number };
  if (e.plaidErrorCode) return PLAID_RECONNECT_CODES.has(e.plaidErrorCode);
  // SimpleFIN: 403 means the access URL was revoked, 402 that the bridge subscription lapsed.
  if (e.httpStatus === 401 || e.httpStatus === 402 || e.httpStatus === 403) return true;
  return /no stored credentials|could not decrypt the stored bank credentials/i.test(e.message);
}

export function isLiveConnection(conn: Pick<Connection, "rawJson">): boolean {
  const provider = String(isRecord(conn.rawJson) ? (conn.rawJson.provider ?? "") : "");
  return provider === "plaid" || provider === "simplefin";
}

function loadConnection(db: DatabaseClient, sourceId: string): Connection | undefined {
  return db.select().from(bankConnections).where(eq(bankConnections.sourceId, sourceId)).get();
}

function patchConnection(
  db: DatabaseClient,
  conn: Connection,
  values: { status: string; raw: Record<string, unknown> },
) {
  db.update(bankConnections)
    .set({ status: values.status, rawJson: values.raw })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();
}

/**
 * Syncs one connection (by hand from Banking, or the daily refresh) and keeps its health: a break
 * marks it Disconnected and tells the owner once; a successful sync clears it. Rethrows the error.
 */
export async function syncAndTrackHealth(
  deps: { db: DatabaseClient; recordEvent: RecordEvent },
  connectionSourceId: string,
  source: string,
) {
  const { db } = deps;
  const before = loadConnection(db, connectionSourceId);
  const live = before ? isLiveConnection(before) : false;
  const attemptAt = new Date().toISOString();
  try {
    const result = await syncBankConnection(db, connectionSourceId);
    const conn = loadConnection(db, connectionSourceId);
    if (conn && live) {
      const raw = isRecord(conn.rawJson) ? { ...conn.rawJson } : {};
      delete raw.connection_error;
      raw.last_sync_attempt_at = attemptAt;
      patchConnection(db, conn, { status: "connected", raw });
    }
    return result;
  } catch (err) {
    const conn = loadConnection(db, connectionSourceId);
    if (conn && live) {
      const raw = isRecord(conn.rawJson) ? { ...conn.rawJson } : {};
      raw.last_sync_attempt_at = attemptAt;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (needsReconnect(err)) {
        const alreadyBroken = conn.status === "disconnected";
        const brokenAt =
          alreadyBroken && isRecord(raw.connection_error) && raw.connection_error.at
            ? String(raw.connection_error.at)
            : attemptAt;
        raw.connection_error = { message, at: brokenAt };
        patchConnection(db, conn, { status: "disconnected", raw });
        if (!alreadyBroken) {
          deps.recordEvent("banking.connection_broken", source, {
            connectionSourceId: conn.sourceId,
            institutionName: conn.institutionName,
            accountName: conn.accountName,
            message,
            brokenAt,
          });
        }
      } else {
        patchConnection(db, conn, { status: conn.status ?? "connected", raw });
      }
    }
    throw err;
  }
}

/** When a connection is due for its daily refresh (epoch ms), or null when it isn't refreshed. */
function dueAt(conn: Connection): number | null {
  if (!isLiveConnection(conn) || conn.status === "disconnected") return null;
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  const last = [conn.lastSyncedAt, raw.last_sync_attempt_at]
    .map((v) => Date.parse(String(v ?? "")))
    .filter(Number.isFinite);
  if (!last.length) return Date.now();
  return Math.max(...last) + REFRESH_INTERVAL_MS;
}

/** When the next daily bank refresh is due, or null when there are no live connections. */
export function bankRefreshPendingAt(db: DatabaseClient): number | null {
  let next: number | null = null;
  for (const conn of db.select().from(bankConnections).all()) {
    const at = dueAt(conn);
    if (at !== null && (next === null || at < next)) next = at;
  }
  return next;
}

/**
 * Refreshes the live connections that are due (a few per run) and returns when to run next. A
 * SimpleFIN access URL covers several accounts: one sync updates them all, so the others are skipped
 * when they were just refreshed with it. Never throws.
 */
export async function runBankRefreshStep(deps: {
  db: DatabaseClient;
  recordEvent: RecordEvent;
  vars?: Record<string, unknown>;
  now?: Date;
}): Promise<number | null> {
  const now = (deps.now ?? new Date()).getTime();
  try {
    configureBankingEnv(deps.vars);
    const due = deps.db
      .select()
      .from(bankConnections)
      .all()
      .filter((c) => {
        const at = dueAt(c);
        return at !== null && at <= now;
      })
      .slice(0, BATCH);
    for (const conn of due) {
      // An earlier sync in this run may have refreshed it already (SimpleFIN).
      const fresh = loadConnection(deps.db, conn.sourceId);
      const at = fresh ? dueAt(fresh) : null;
      if (at === null || at > now) continue;
      try {
        const result = await syncAndTrackHealth(deps, conn.sourceId, "bank-refresh");
        deps.recordEvent("banking.sync", "bank-refresh", {
          sourceId: conn.sourceId,
          syncedTransactions: (result as Record<string, unknown>).syncedTransactions ?? null,
          automatic: true,
        });
      } catch (err) {
        console.error(
          `[${APP_NAME}] Daily refresh of bank connection ${conn.sourceId} failed`,
          err,
        );
      }
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Bank refresh step failed`, err);
  }
  try {
    return bankRefreshPendingAt(deps.db);
  } catch {
    return null;
  }
}
