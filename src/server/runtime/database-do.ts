/**
 * FreshbosDatabaseDO: the single SQLite-backed Durable Object that holds the Freshbos database.
 *
 * - `call(op, input, meta)` is the Workers RPC entry point used by every Start server route
 *   (through `callDb()` in src/server/rpc.ts). Session checks, RBAC and the operation all run here,
 *   in one round trip, against the synchronous SQLite API.
 * - The object has no `fetch` handler: HTTP is only ever served by the Start routes in the Worker.
 * - `alarm()` runs background work: the in-app FreshBooks import advances one bounded step per alarm
 *   (src/server/freshbooks/import-job.ts), and AI categorization works through new uncategorized
 *   expenses in small batches (src/server/ai/categorize.ts). The alarm re-arms for whichever needs
 *   to run next. Recurring invoices and recurring expenses (src/server/recurring) run here too, and
 *   late-payment reminders and late fees (src/server/reminders), and outbound webhook deliveries
 *   (src/server/webhooks).
 * - Start-up saves a restore point (a point-in-time recovery bookmark) before it runs pending
 *   migrations (src/server/backups/restore-points.ts). If start-up throws, the object serves only
 *   recovery mode (src/server/backups/recovery.ts): every op answers 503 and /recovery can restore
 *   the database to before the update.
 */
import { baselineAllInventory } from "../repositories/inventory";
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { createWorkerSqliteDatabase, ensureWorkerSchema } from "../../db/d1-adapter";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { aiCategorizationPendingAt, runAiCategorizationStep } from "../ai/categorize";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import {
  deliverNotificationEmails,
  notificationsPendingAt,
} from "../notifications/notification-emails";
import { deliverPushNotifications, pushesPendingAt } from "../notifications/push";
import { recurringPendingAt, runRecurringStep } from "../recurring/recurring";
import { deliverWebhooks, webhooksPendingAt } from "../webhooks/webhooks";
import { retainersPendingAt, runRetainersStep } from "../recurring/retainers";
import { recordLockedSkips } from "../recurring/locked-skips";
import type { LockedSkip } from "../recurring/locked-skips";
import { remindersPendingAt, runRemindersStep } from "../reminders/reminders";
import { autoBillRetriesPendingAt, runAutoBillRetriesStep } from "../payments/autobill-retries";
import { bankRefreshPendingAt, runBankRefreshStep } from "../banking/bank-refresh";
import {
  recurringExpensesPendingAt,
  runRecurringExpensesStep,
} from "../recurring/recurring-expenses";
import { createServices, prepareDatabase } from "../app-context";
import type { AppServices } from "../app-context";
import { freshbooksHosts } from "../freshbooks/client";
import { pendingAlarmAt, runImportStep } from "../freshbooks/import-job";
import { handleAuthRequest } from "../auth/handler";
import {
  enterRecovery,
  handleRecovery,
  holdApplies,
  r2HoldStore,
  RECOVERY_MESSAGE,
  recoveryOpResult,
} from "../backups/recovery";
import type {
  HoldStore,
  RecoveryInput,
  RecoveryResponse,
  RecoveryState,
} from "../backups/recovery";
import {
  applyRestoreCarry,
  configurePitr,
  createUpdateRestorePoint,
  ensureRestorePointsTable,
  markUpdateCompleted,
} from "../backups/restore-points";
import type { PitrStorage, RestoreCarry } from "../backups/restore-points";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import { executeOp } from "../ops/execute";
import { getStripeCheckoutConfig } from "../ops/public-shared";
import { prepareSetupCode } from "../ops/setup";
import { ingestReceiptEmail } from "../receipts/inbox";
import type { InboundReceiptEmail, IngestResult } from "../receipts/types";
import type { OpResult, RequestMeta } from "../ops/types";
import { configureSecretKey, isEncryptionEnabled } from "../security/secret-box";
import {
  configureEmailBinding,
  configureEmailRuntime,
  configureSmtpConnector,
} from "../services/email-service";
import type { EmailBinding, SmtpConnector } from "../services/email-service";
import { createFileStorage } from "../storage/sqlite-file-storage";
import { loadRuntimeConfig } from "./env";
import type { RuntimeConfig, WorkerEnv } from "./env";

export class FreshbosDatabaseDO extends DurableObject<WorkerEnv> {
  private db!: DatabaseClient;
  private sqlite: SqliteDatabase | null = null;
  private readonly config: RuntimeConfig;
  private services!: AppServices;
  /** Set when start-up failed (or a restore holds this version back): recovery mode only. */
  private recovery: RecoveryState | null = null;
  private readonly hold: HoldStore | null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.config = loadRuntimeConfig(env);

    // Process-wide runtime settings (this isolate only ever hosts this one object).
    configureSecretKey(this.config.settingsEncryptionKey);
    configureEmailRuntime({ runtime: "worker", env: this.config.vars });
    configureSmtpConnector(connect as unknown as SmtpConnector);
    configureEmailBinding((env as { EMAIL?: unknown }).EMAIL as EmailBinding | undefined);
    configureAiBinding((env as { AI?: unknown }).AI as WorkersAiBinding | undefined);
    // Local development (workerd) hands out bookmarks but can't restore them: no restore points there.
    configurePitr(
      this.config.runtimeEnv.production ? (ctx.storage as unknown as Partial<PitrStorage>) : null,
    );
    this.hold = r2HoldStore((env as { FILES?: R2Bucket }).FILES);

    // No request is delivered until start-up has finished (it awaits the restore point bookmark).
    void ctx.blockConcurrencyWhile(() => this.start());
  }

  /** Opens the database, saves a restore point and migrates, then starts the services. Never throws. */
  private async start(): Promise<void> {
    try {
      const database = createWorkerSqliteDatabase(this.ctx.storage);
      this.db = database.db;
      this.sqlite = database.sqlite;
      ensureRestorePointsTable(this.sqlite);
      if (schemaStatus(this.sqlite).pending.length) {
        // A restore from /recovery holds this version back from migrating the restored data again.
        const hold = await this.hold?.get().catch(() => null);
        if (holdApplies(hold ?? null, { appVersion: APP_VERSION, commit: APP_COMMIT })) {
          this.recovery = enterRecovery(this.sqlite, null, {
            appVersion: APP_VERSION,
            setupToken: this.config.runtimeEnv.setupToken,
            held: true,
          });
          return;
        }
        await createUpdateRestorePoint(this.sqlite, APP_VERSION);
      }
      ensureWorkerSchema(this.sqlite);
      // Every migration ran: the update is done. Recovery never offers its restore point for a
      // later start-up failure, which isn't the update's.
      markUpdateCompleted(this.sqlite);
      this.startServices();
    } catch (err) {
      this.recovery = enterRecovery(this.sqlite, err, {
        appVersion: APP_VERSION,
        setupToken: this.config.runtimeEnv.setupToken,
      });
    }
  }

  private startServices(): void {
    const sqlite = this.sqlite!;
    prepareDatabase({ db: this.db, sqlite, env: this.config.runtimeEnv });
    if (!isEncryptionEnabled() && this.config.runtimeEnv.production) {
      console.warn(
        `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
      );
    }
    if (this.config.runtimeEnv.production && !this.config.runtimeEnv.appUrl) {
      console.warn(
        `[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`,
      );
    }

    this.services = createServices({
      db: this.db,
      sqlite,
      storage: createFileStorage((this.env as { FILES?: R2Bucket }).FILES, sqlite),
      env: this.config.runtimeEnv,
      scheduleAlarm: (atMs) => this.scheduleAlarm(atMs),
      defer: (task) => this.ctx.waitUntil(task),
    });
    prepareSetupCode(this.services);

    // Resume background work after a restart or deploy: re-arm the alarm if a job is still active.
    let pending = earliest(
      earliest(pendingAlarmAt(sqlite), this.aiPendingAt()),
      earliest(this.recurringAt(), earliest(this.notificationsAt(), this.remindersAt())),
    );
    pending = earliest(earliest(pending, this.webhooksAt()), this.bankRefreshAt());
    pending = earliest(pending, this.autoBillRetriesAt());
    if (pending !== null) this.ctx.waitUntil(this.scheduleAlarm(pending));
  }

  /** Sets the alarm to `atMs` unless one is already set to fire sooner. */
  private async scheduleAlarm(atMs: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > atMs) await this.ctx.storage.setAlarm(atMs);
  }

  /** When background AI categorization should run, or null. Never throws. */
  private aiPendingAt(): number | null {
    try {
      return aiCategorizationPendingAt({ db: this.db, sqlite: this.sqlite! });
    } catch {
      return null;
    }
  }

  /** When recurring invoices, recurring expenses or retainer periods are next due, or null. Never throws. */
  private recurringAt(): number | null {
    let invoicesAt: number | null = null;
    let expensesAt: number | null = null;
    try {
      invoicesAt = recurringPendingAt(this.db);
    } catch {
      invoicesAt = null;
    }
    try {
      expensesAt = recurringExpensesPendingAt(this.db);
    } catch {
      expensesAt = null;
    }
    let retainersAt: number | null = null;
    try {
      retainersAt = retainersPendingAt(this.db);
    } catch {
      retainersAt = null;
    }
    return earliest(earliest(invoicesAt, expensesAt), retainersAt);
  }

  /** When a late-payment reminder or late fee is next due, or null. Never throws. */
  private remindersAt(): number | null {
    try {
      return remindersPendingAt(this.db, this.sqlite!);
    } catch {
      return null;
    }
  }

  /** When queued notification emails or push notifications are next due, or null. Never throws. */
  private notificationsAt(): number | null {
    let emailsAt: number | null = null;
    let pushesAt: number | null = null;
    try {
      emailsAt = notificationsPendingAt(this.db);
    } catch {
      emailsAt = null;
    }
    try {
      pushesAt = pushesPendingAt(this.db);
    } catch {
      pushesAt = null;
    }
    return earliest(emailsAt, pushesAt);
  }

  /** When the next retry of a failed automatic charge is due, or null. Never throws. */
  private autoBillRetriesAt(): number | null {
    try {
      return autoBillRetriesPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** When a live bank connection's daily refresh is next due, or null. Never throws. */
  private bankRefreshAt(): number | null {
    try {
      return bankRefreshPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** When the next outbound webhook delivery is due, or null. Never throws. */
  private webhooksAt(): number | null {
    try {
      return webhooksPendingAt(this.sqlite!);
    } catch {
      return null;
    }
  }

  /** Durable Object alarm: one step of the in-app FreshBooks import, one AI batch, any due recurring invoices and expenses, reminders and late fees, and queued notification emails, then the next alarm. */
  async alarm(): Promise<void> {
    if (this.recovery) return;
    const { nextRunAt: importAt } = await runImportStep({
      sqlite: this.sqlite!,
      storage: this.services.storage,
      fetch: this.services.fetch,
      hosts: freshbooksHosts(this.config.runtimeEnv),
      // Imported invoices already took their stock in FreshBooks: record it without changing counts.
      onCompleted: () => baselineAllInventory(this.db),
    });
    let aiAt: number | null = null;
    try {
      aiAt = await runAiCategorizationStep({
        db: this.db,
        sqlite: this.sqlite!,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] AI categorization step failed`, err);
    }
    // Catch-up dates skipped because the books are locked: one notification for all three steps.
    const lockedSkips: LockedSkip[] = [];
    let recurringAt: number | null = null;
    try {
      recurringAt = await runRecurringStep({
        db: this.db,
        sqlite: this.sqlite!,
        stripe: getStripeCheckoutConfig(this.services),
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring invoices step failed`, err);
    }
    try {
      recurringAt = earliest(
        recurringAt,
        await runRetainersStep({
          db: this.db,
          sqlite: this.sqlite!,
          stripe: getStripeCheckoutConfig(this.services),
          recordEvent: this.services.recordEvent,
          lockedSkips,
        }),
      );
    } catch (err) {
      console.error(`[${APP_NAME}] Retainer periods step failed`, err);
    }
    let recurringExpensesAt: number | null = null;
    try {
      recurringExpensesAt = await runRecurringExpensesStep({
        db: this.db,
        sqlite: this.sqlite!,
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring expenses step failed`, err);
    }
    try {
      recordLockedSkips(this.services.recordEvent, lockedSkips);
    } catch (err) {
      console.error(`[${APP_NAME}] Recording skipped locked dates failed`, err);
    }
    // After recurring invoices, so an invoice issued today is looked at too.
    let remindersAt: number | null = null;
    try {
      remindersAt = await runRemindersStep({
        db: this.db,
        sqlite: this.sqlite!,
        appUrl: this.config.runtimeEnv.appUrl,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Reminders and late fees step failed`, err);
    }
    // Retries of failed automatic charges (FreshBooks: once, 24 hours later). Never throws.
    const retriesAt = await runAutoBillRetriesStep({
      db: this.db,
      sqlite: this.sqlite!,
      stripe: getStripeCheckoutConfig(this.services),
      recordEvent: this.services.recordEvent,
    });
    // Live bank connections: the daily refresh. A connection that broke queues the owner's email.
    const bankAt = await runBankRefreshStep({
      db: this.db,
      recordEvent: this.services.recordEvent,
      vars: this.config.runtimeEnv.vars,
    });
    // Last, so emails queued by the steps above (a recurring invoice sent) go out in this run.
    const emailsAt = await deliverNotificationEmails({ db: this.db, sqlite: this.sqlite! });
    const pushesAt = await deliverPushNotifications({
      db: this.db,
      sqlite: this.sqlite!,
      appUrl: this.config.runtimeEnv.appUrl,
      fetch: this.services.fetch,
    });
    const notifyAt = earliest(emailsAt, pushesAt);
    // Webhooks for every change above (and the ops since the last run).
    const webhooksAt = await deliverWebhooks({ db: this.db, sqlite: this.sqlite! });
    const next = earliest(
      earliest(earliest(importAt, aiAt), earliest(webhooksAt, bankAt)),
      earliest(
        earliest(earliest(recurringAt, recurringExpensesAt), earliest(remindersAt, notifyAt)),
        retriesAt,
      ),
    );
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Workers RPC: run one registered op. Never throws; errors come back as `{ ok: false, status }`. */
  async call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult> {
    if (this.recovery) return recoveryOpResult();
    const result = await executeOp(
      {
        services: this.services,
        adminToken: this.config.adminSeedToken,
        databaseSize: () => this.ctx.storage.sql.databaseSize,
      },
      op,
      input,
      meta,
    );
    // A change may have added uncategorized expenses (an import, a bank sync, a new expense) or
    // turned AI categorization on: wake the background categorizer if it has work.
    // A template (invoice or expense) created, edited or resumed may move the next recurring date.
    // An invoice sent, paid or given a new due date (or new reminder settings) moves its reminders.
    if (result.ok && meta.method !== "GET") {
      // A failed automatic charge (a Stripe webhook) schedules its retry.
      const next = earliest(
        earliest(earliest(this.aiPendingAt(), this.recurringAt()), this.autoBillRetriesAt()),
        earliest(this.remindersAt(), this.bankRefreshAt()),
      );
      if (next !== null) await this.scheduleAlarm(next);
    }
    // Any call can queue a notification email (a webhook, a client opening an invoice): send it soon.
    // Any change can queue a webhook delivery too.
    const notifyAt = earliest(this.notificationsAt(), this.webhooksAt());
    if (notifyAt !== null) await this.scheduleAlarm(notifyAt);
    return result;
  }

  /** Better Auth (/api/auth/*, OAuth discovery): runs against this object's database. */
  async auth(request: SerializedRequest): Promise<SerializedResponse> {
    if (this.recovery)
      return {
        status: 503,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: JSON.stringify({ ok: false, recovery: true, error: RECOVERY_MESSAGE }),
      };
    return handleAuthRequest(this.services, request);
  }

  /**
   * Workers RPC from the Worker's `email()` handler (src/server/receipts/email-handler.ts): a receipt
   * emailed in by a team member becomes an expense draft to review, or an upload.
   */
  async receiveReceiptEmail(email: InboundReceiptEmail): Promise<IngestResult> {
    if (this.recovery) return { ok: false, reason: RECOVERY_MESSAGE };
    return ingestReceiptEmail(this.services, email);
  }

  /** Workers RPC for /api/recovery (src/routes/api/recovery.ts): GET with no input, POST with input. */
  async recoveryRequest(
    input: RecoveryInput | null,
    meta: Pick<RequestMeta, "clientIp">,
  ): Promise<RecoveryResponse> {
    return handleRecovery(this.recovery, input, {
      sqlite: this.sqlite,
      clientIp: meta.clientIp,
      setupToken: this.config.runtimeEnv.setupToken,
      hold: this.hold,
      current: { appVersion: APP_VERSION, commit: APP_COMMIT },
    });
  }

  /**
   * Workers RPC: restarts the object, which applies a restore set with
   * `onNextSessionRestoreBookmark`. Only called by routes after an op allowed it. The call itself
   * rejects (the object is gone); the caller ignores that.
   */
  async restart(): Promise<void> {
    this.ctx.abort("Restarting to restore the database");
  }

  /** Workers RPC, on the restarted object: puts back the restore points list and logs the restore. */
  async afterRestore(carry: RestoreCarry): Promise<void> {
    if (!this.sqlite) return;
    applyRestoreCarry(this.sqlite, carry, this.recovery ? undefined : this.services.recordEvent);
  }
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}
