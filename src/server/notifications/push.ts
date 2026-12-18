/**
 * Push notifications for the owner notification events (the ones Settings → Notifications emails
 * about: online payments, failed automatic charges, accepted estimates, recurring invoices, client
 * comments, invoice views).
 *
 * - The VAPID key pair is made once, on first use, and kept in the Durable Object (`web_push_keys`).
 *   Its private key is sealed with SETTINGS_ENCRYPTION_KEY when that is set. No secret to configure.
 * - Each signed-in user subscribes each browser or installed app under Your account → Push
 *   notifications (`push_subscriptions`). Only active owners receive the owner events.
 * - `queueOwnerPushes` runs inside `recordEvent` with the notification emails (same transaction,
 *   same dedupe rule), writing one row per device to the `notification_pushes` outbox.
 * - `deliverPushNotifications` runs in the Durable Object alarm after the emails. A device the push
 *   service says is gone (404/410) is removed; a busy push service (429/5xx) is retried with backoff.
 */
import { and, asc, eq, lte } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { notificationPushes, pushSubscriptions, webPushKeys } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { openSecret, sealSecret } from "../security/secret-box";
import { listTeamMembers } from "../services/auth-service";
import { getBusinessProfile } from "../settings-store";
import { generateVapidKeys, sendWebPush } from "./web-push";
import type { PushSendResult, VapidKeys } from "./web-push";

type Deps = { db: DatabaseClient; sqlite: SqliteDatabase };
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const MAX_PUSH_ATTEMPTS = 3;
const RETRY_BASE_MS = 60 * 1000;
const STUCK_SENDING_MS = 10 * 60 * 1000;
const BATCH = 50;
/** Devices per user: enough for every phone and browser, small enough to keep a runaway script out. */
export const MAX_SUBSCRIPTIONS_PER_USER = 20;

// ---------------------------------------------------------------------------
// VAPID keys
// ---------------------------------------------------------------------------

/**
 * The VAPID key pair, made on first use. If the stored private key can't be opened (the encryption
 * key changed), a new pair is made and every subscription, which was tied to the old public key,
 * is removed: devices subscribe again from Your account.
 */
export async function getVapidKeys(deps: Deps): Promise<VapidKeys> {
  const row = deps.db.select().from(webPushKeys).where(eq(webPushKeys.id, 1)).get();
  if (row) {
    const opened = openSecret(row.privateKey);
    if (opened) {
      try {
        return { publicKey: row.publicKey, privateKeyJwk: JSON.parse(opened) as JsonWebKey };
      } catch {
        // Unreadable: make a new pair below.
      }
    }
  }
  const keys = await generateVapidKeys();
  const now = new Date().toISOString();
  if (row) {
    deps.db.delete(pushSubscriptions).run();
    deps.db.delete(webPushKeys).run();
  }
  // Two first requests at once: the first insert wins and both use its keys.
  deps.sqlite
    .prepare(
      "INSERT OR IGNORE INTO web_push_keys (id, public_key, private_key, created_at) VALUES (1, ?, ?, ?)",
    )
    .run(keys.publicKey, sealSecret(JSON.stringify(keys.privateKeyJwk)), now);
  const stored = deps.db.select().from(webPushKeys).where(eq(webPushKeys.id, 1)).get()!;
  if (stored.publicKey === keys.publicKey) return keys;
  return getVapidKeys(deps);
}

/** The public key only (for the browser's `applicationServerKey`), made on first use. */
export async function getVapidPublicKey(deps: Deps): Promise<string> {
  return (await getVapidKeys(deps)).publicKey;
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;

export function listUserSubscriptions(db: DatabaseClient, userSourceId: string) {
  return db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userSourceId, userSourceId))
    .orderBy(asc(pushSubscriptions.createdAt))
    .all();
}

/**
 * Saves (or moves to this user) the subscription for `endpoint`. A browser keeps one subscription
 * per site, so signing in as someone else on the same device takes the device over.
 */
export function saveSubscription(
  db: DatabaseClient,
  input: {
    userSourceId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    deviceLabel: string | null;
    appOrigin: string | null;
    replacesEndpoint?: string | null;
  },
): PushSubscriptionRow {
  const now = new Date().toISOString();
  if (input.replacesEndpoint && input.replacesEndpoint !== input.endpoint) {
    db.delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.endpoint, input.replacesEndpoint),
          eq(pushSubscriptions.userSourceId, input.userSourceId),
        ),
      )
      .run();
  }
  const existing = db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, input.endpoint))
    .get();
  const values = {
    userSourceId: input.userSourceId,
    p256dh: input.p256dh,
    auth: input.auth,
    deviceLabel: input.deviceLabel,
    appOrigin: input.appOrigin,
    lastError: null,
  };
  if (existing) {
    db.update(pushSubscriptions).set(values).where(eq(pushSubscriptions.id, existing.id)).run();
    return { ...existing, ...values };
  }
  const row: PushSubscriptionRow = {
    id: `push_${crypto.randomUUID()}`,
    endpoint: input.endpoint,
    createdAt: now,
    lastSuccessAt: null,
    ...values,
  };
  db.insert(pushSubscriptions).values(row).run();
  return row;
}

export function deleteSubscription(db: DatabaseClient, userSourceId: string, id: string): boolean {
  const res = db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userSourceId, userSourceId)))
    .run() as { changes?: number };
  if (res.changes) {
    db.delete(notificationPushes).where(eq(notificationPushes.subscriptionId, id)).run();
  }
  return Boolean(res.changes);
}

/** Subscriptions of active owners: the devices that get the owner notification events. */
function ownerSubscriptions(db: DatabaseClient): PushSubscriptionRow[] {
  const all = db.select().from(pushSubscriptions).all();
  if (!all.length) return [];
  const owners = new Set(
    listTeamMembers(db)
      .filter((m) => m.role === "owner" && m.status === "Active")
      .map((m) => m.userSourceId),
  );
  return all.filter((s) => owners.has(s.userSourceId));
}

/** Cheap check before building messages: does any device subscribe at all? */
export function hasPushSubscriptions(sqlite: SqliteDatabase): boolean {
  return Boolean(sqlite.prepare("SELECT 1 FROM push_subscriptions LIMIT 1").get());
}

// ---------------------------------------------------------------------------
// Outbox
// ---------------------------------------------------------------------------

/** One owner notification as a push: `key` is the event's dedupe key, `url` an in-app path. */
export type OwnerPush = {
  key: string;
  kind: string;
  title: string;
  body: string;
  url: string | null;
};

/** Queues `messages` for every active owner's devices. Returns how many rows were queued. Never throws. */
export function queueOwnerPushes(deps: Deps, messages: OwnerPush[]): number {
  if (!messages.length) return 0;
  try {
    const subs = ownerSubscriptions(deps.db);
    if (!subs.length) return 0;
    const now = new Date().toISOString();
    const insert = deps.sqlite.prepare(
      `INSERT OR IGNORE INTO notification_pushes
        (dedupe_key, kind, subscription_id, title, body, url, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    );
    let queued = 0;
    for (const m of messages) {
      for (const sub of subs) {
        const res = insert.run(
          `push:${m.key}:${sub.id}`,
          m.kind,
          sub.id,
          m.title.slice(0, 200),
          m.body.slice(0, 500),
          m.url,
          now,
          now,
          now,
        ) as { changes?: number };
        queued += res.changes ?? 0;
      }
    }
    return queued;
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't queue push notifications`, err);
    return 0;
  }
}

/** When queued pushes are next due (epoch ms), or null. */
export function pushesPendingAt(db: DatabaseClient): number | null {
  const row = db
    .select({ at: notificationPushes.nextAttemptAt })
    .from(notificationPushes)
    .where(eq(notificationPushes.status, "pending"))
    .orderBy(asc(notificationPushes.nextAttemptAt))
    .limit(1)
    .get();
  if (!row) return null;
  const at = Date.parse(row.at ?? "");
  return Number.isFinite(at) ? at : Date.now();
}

/**
 * The VAPID `sub` claim: how the push service can reach whoever runs this server. APP_URL (or the
 * address the device subscribed from) when it is https, otherwise the business email.
 */
function vapidSubject(
  db: DatabaseClient,
  appUrl: string | null | undefined,
  sub?: PushSubscriptionRow,
) {
  for (const candidate of [appUrl, sub?.appOrigin]) {
    try {
      if (candidate && new URL(candidate).protocol === "https:") return new URL(candidate).origin;
    } catch {
      // Not a URL: try the next one.
    }
  }
  const email = getBusinessProfile(db).email?.trim();
  return email && /^[^\s@]+@[^\s@]+$/.test(email) ? `mailto:${email}` : "mailto:push@example.com";
}

/** The JSON the service worker (public/sw.js) shows: title, body, a same-origin path and a tag. */
export type PushPayload = { title: string; body: string; url: string; tag: string };

/** Sends one message to one device now and records the outcome on the subscription. */
export async function pushToSubscription(
  deps: Deps & { appUrl?: string | null; fetch?: Fetch },
  sub: PushSubscriptionRow,
  payload: PushPayload,
  opts: { vapid?: VapidKeys; urgency?: "normal" | "high"; topic?: string } = {},
): Promise<PushSendResult> {
  const vapid = opts.vapid ?? (await getVapidKeys(deps));
  const result = await sendWebPush(sub, payload, {
    vapid,
    subject: vapidSubject(deps.db, deps.appUrl, sub),
    urgency: opts.urgency,
    topic: opts.topic,
    fetch: deps.fetch as typeof fetch | undefined,
  });
  if (result.gone) {
    deps.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id)).run();
  } else {
    deps.db
      .update(pushSubscriptions)
      .set(
        result.ok
          ? { lastSuccessAt: new Date().toISOString(), lastError: null }
          : { lastError: (result.error ?? "Push failed").slice(0, 300) },
      )
      .where(eq(pushSubscriptions.id, sub.id))
      .run();
  }
  return result;
}

export type PushDeliveryResult = { sent: number; failed: number; retrying: number; gone: number };

/** Sends the queued pushes that are due. Returns when to run next (epoch ms) or null. Never throws. */
export async function deliverPushNotifications(
  deps: Deps & { appUrl?: string | null; fetch?: Fetch },
  opts: { now?: Date; onResult?: (r: PushDeliveryResult) => void } = {},
): Promise<number | null> {
  const { db } = deps;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const result: PushDeliveryResult = { sent: 0, failed: 0, retrying: 0, gone: 0 };
  try {
    db.update(notificationPushes)
      .set({ status: "failed", lastError: "Sending was interrupted.", updatedAt: nowIso })
      .where(
        and(
          eq(notificationPushes.status, "sending"),
          lte(
            notificationPushes.updatedAt,
            new Date(now.getTime() - STUCK_SENDING_MS).toISOString(),
          ),
        ),
      )
      .run();
    const due = db
      .select()
      .from(notificationPushes)
      .where(
        and(
          eq(notificationPushes.status, "pending"),
          lte(notificationPushes.nextAttemptAt, nowIso),
        ),
      )
      .orderBy(asc(notificationPushes.nextAttemptAt))
      .limit(BATCH)
      .all();
    let vapid: VapidKeys | null = null;
    for (const row of due) {
      const attempts = row.attempts + 1;
      const claimed = deps.sqlite
        .prepare(
          "UPDATE notification_pushes SET status = 'sending', attempts = ?, updated_at = ? WHERE dedupe_key = ? AND status = 'pending'",
        )
        .run(attempts, new Date().toISOString(), row.dedupeKey) as { changes?: number };
      if (!claimed.changes) continue;
      const finish = (values: Partial<typeof notificationPushes.$inferInsert>) =>
        db
          .update(notificationPushes)
          .set({ ...values, updatedAt: new Date().toISOString() })
          .where(eq(notificationPushes.dedupeKey, row.dedupeKey))
          .run();
      const sub = db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.id, row.subscriptionId))
        .get();
      if (!sub) {
        finish({ status: "skipped", lastError: "The device was removed." });
        continue;
      }
      vapid ??= await getVapidKeys(deps);
      const sent = await pushToSubscription(
        deps,
        sub,
        { title: row.title, body: row.body, url: row.url || "/", tag: row.kind },
        { vapid, topic: row.kind },
      );
      if (sent.ok) {
        finish({ status: "sent", lastError: null });
        result.sent++;
      } else if (sent.gone) {
        finish({ status: "skipped", lastError: sent.error });
        result.gone++;
      } else if (sent.retry && attempts < MAX_PUSH_ATTEMPTS) {
        finish({
          status: "pending",
          nextAttemptAt: new Date(Date.now() + RETRY_BASE_MS * 2 ** (attempts - 1)).toISOString(),
          lastError: sent.error,
        });
        result.retrying++;
      } else {
        finish({ status: "failed", lastError: sent.error });
        result.failed++;
      }
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Sending push notifications failed`, err);
  }
  opts.onResult?.(result);
  try {
    return pushesPendingAt(db);
  } catch {
    return null;
  }
}
