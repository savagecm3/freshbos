/**
 * Runtime services shared by every op: the database handles, file storage, configuration and the
 * event recorder. Built once per Durable Object (src/server/runtime/database-do.ts) and once per test
 * database (src/server/test-utils.ts).
 */
import { syncPeriodCloses } from "./repositories/period-closes";
import type { DatabaseClient, SqliteDatabase } from "../db/d1-adapter";
import { appEvents } from "../db/schema";
import { APP_NAME } from "../shared/app-info";
import type { FileStorage } from "./file-storage";
import { queueNotificationEmails } from "./notifications/notification-emails";
import { queueWebhookEvents } from "./webhooks/webhooks";
import { isEncryptionEnabled } from "./security/secret-box";
import type { TeamMemberRecord } from "./services/auth-service";
import { ensureAuthTables, pruneAppEvents, purgeExpiredAuthRows } from "./services/auth-store";
import { sealStoredSecrets } from "./settings-store";
import { configureDocumentAssets } from "./services/document-assets";

/** Prune `app_events` and expired auth rows every this many event inserts (and once at startup). */
const PRUNE_EVERY_INSERTS = 500;

export type RuntimeEnv = {
  runtime: "node" | "worker";
  /** Public base URL of this install (APP_URL), used for links in emails and Stripe redirects. */
  appUrl: string | null;
  production: boolean;
  /** Extra origins allowed to call the API with credentials (ALLOWED_ORIGINS). */
  allowedOrigins: string[];
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
  /**
   * Raw env vars/secrets for runtimes without `process.env` (the Worker passes its bindings here).
   * Used for optional integrations such as email (SMTP_*, EMAIL_PROVIDER, EMAIL_API_KEY).
   */
  vars?: Record<string, unknown>;
  /** Days to keep `app_events` (APP_EVENTS_RETENTION_DAYS). 0 keeps them forever. Default 365. */
  eventRetentionDays?: number;
  /**
   * How first-run setup proves the person runs this deployment (see ops/setup.ts). The Worker always
   * sets it (runtime/env.ts): "token" when SETUP_TOKEN is set, "code" in production (a one-time code
   * printed to the Worker log), "off" in development. Unset (in-process tests) means "off".
   */
  setupProtection?: "token" | "code" | "off";
  /** SETUP_TOKEN, when set. */
  setupToken?: string | null;
};

export type AuthInfo = {
  userSourceId: string;
  member: TeamMemberRecord;
  token: string;
  /** True when authenticated with a read-only personal access token (`fbos_...`). */
  readOnly?: boolean;
  /** ID of the personal access token, when authenticated via one. */
  apiTokenId?: string;
  /** ID of the OAuth grant (connected app), when authenticated with an OAuth access token. */
  oauthGrantId?: string;
};

export type AppDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  storage: FileStorage;
  env: RuntimeEnv;
  /** Outbound HTTP for integrations that run inside the Durable Object (FreshBooks import). Defaults to the global fetch; tests pass a fake. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /**
   * Asks the Durable Object to run background work (`alarm()`) at `atMs` (epoch ms). The Durable
   * Object sets `ctx.storage.setAlarm`; tests record the request and drive the work themselves.
   */
  scheduleAlarm?: (atMs: number) => void | Promise<void>;
  /**
   * Keeps work started by an op running after its response is sent. The Durable Object passes
   * `ctx.waitUntil`; tests may collect the promises. See `runAfterResponse`.
   */
  defer?: (task: Promise<unknown>) => void;
};

export type AppServices = AppDeps & {
  recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void;
};

/**
 * Startup housekeeping for a database: auth tables, expired sessions/tokens, old `app_events`, and
 * sealing any plaintext secrets once SETTINGS_ENCRYPTION_KEY is configured.
 */
export function prepareDatabase(deps: Pick<AppDeps, "db" | "sqlite" | "env">): void {
  ensureAuthTables(deps.sqlite);
  purgeExpiredAuthRows(deps.sqlite);
  pruneAppEvents(deps.sqlite, { retentionDays: deps.env.eventRetentionDays });
  if (isEncryptionEnabled()) sealStoredSecrets(deps.db);
  // Books locked before period closes existed (#170): record today's settings for the locked dates.
  syncPeriodCloses(deps.db);
}

/**
 * Runs `task` after the current op has returned, without the response waiting for it (e.g. sending
 * a sign-in email, so a request for a real account takes as long as one for an unknown address).
 * Errors are logged, never thrown.
 */
export function runAfterResponse(
  services: Pick<AppDeps, "defer">,
  label: string,
  task: () => Promise<unknown>,
): void {
  const promise = Promise.resolve()
    .then(task)
    .catch((err) => {
      console.warn(`[${APP_NAME}] ${label} failed:`, err instanceof Error ? err.message : err);
    });
  services.defer?.(promise);
}

export function createServices(deps: AppDeps): AppServices {
  let insertsSincePrune = 0;
  // Logo bytes for PDFs and portal links in document emails.
  configureDocumentAssets({
    storage: deps.storage,
    sqlite: deps.sqlite,
    appUrl: deps.env.appUrl,
    env: deps.env,
  });
  return {
    ...deps,
    recordEvent(type, source, payload) {
      deps.db
        .insert(appEvents)
        .values({ type, source, payloadJson: payload, receivedAt: new Date().toISOString() })
        .run();
      // Notification emails go into an outbox with the event (same transaction); the Durable Object
      // alarm sends them. Never throws.
      queueNotificationEmails(
        { db: deps.db, sqlite: deps.sqlite, appUrl: deps.env.appUrl },
        type,
        payload,
      );
      // Outbound webhooks (Settings → Webhooks) go into their own outbox the same way. Never throws.
      queueWebhookEvents({ db: deps.db, sqlite: deps.sqlite }, type, payload);
      insertsSincePrune += 1;
      if (insertsSincePrune >= PRUNE_EVERY_INSERTS) {
        insertsSincePrune = 0;
        pruneAppEvents(deps.sqlite, { retentionDays: deps.env.eventRetentionDays });
        purgeExpiredAuthRows(deps.sqlite);
      }
    },
  };
}
