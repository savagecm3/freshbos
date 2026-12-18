import { formatMinor, parseScaled } from "../shared/money";
import { BASELINE_SCHEMA_SQL } from "./schema-sql";

/** A line quantity as exact units of 1/10000 (migration 28). */
function scaledQuantity(value: string | null): bigint {
  return parseScaled(value ?? "0", 4) ?? 0n;
}

function formatScaledQuantity(value: bigint): string {
  return formatMinor(value, 4).replace(/\.?0+$/, "");
}

/**
 * Minimal database surface shared by better-sqlite3 and the Durable Object
 * adapter (`SqliteStorageAdapter`), so one migrator runs on both runtimes.
 */
export interface MigratableDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  transaction<F extends (...args: any[]) => any>(fn: F): any;
}

export type Migration = {
  id: number;
  name: string;
  up(db: MigratableDatabase): void;
};

/**
 * Versioned schema history. Applied in order, each in its own transaction, and
 * recorded in `schema_migrations`. Never edit or reorder an entry once released:
 * append a new one.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "baseline",
    // Safe on an empty database and on databases created by the old
    // hand-written migrate.ts / WORKER_SCHEMA_DDL: creates missing tables and
    // indexes and adds any columns older installs are missing.
    up(db) {
      // Indexes go last: on an old install an index may cover a column that
      // addMissingColumns has yet to add.
      const lines = BASELINE_SCHEMA_SQL.split("\n");
      const isIndex = (line: string) => /^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(line);
      db.exec(lines.filter((line) => !isIndex(line)).join("\n"));
      addMissingColumns(db, BASELINE_SCHEMA_SQL);
      db.exec(lines.filter(isIndex).join("\n"));
    },
  },
  {
    id: 2,
    name: "bank_connection_credentials",
    // Bank credentials (Plaid access tokens, SimpleFIN access URLs) move out of
    // bank_connections.raw_json, which is returned by the API, into their own
    // table. Plaid client id/secret are env-only and are dropped.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bank_connection_credentials (
          connection_source_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          encryption TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const rows = db.prepare("SELECT source_id, raw_json FROM bank_connections").all() as Array<{
        source_id: string;
        raw_json: string | null;
      }>;
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT INTO bank_connection_credentials (
          connection_source_id, provider, encryption, payload, created_at, updated_at
        ) VALUES (?, ?, 'legacy-plaintext', ?, ?, ?)
        ON CONFLICT(connection_source_id) DO NOTHING`,
      );
      const update = db.prepare("UPDATE bank_connections SET raw_json = ? WHERE source_id = ?");
      for (const row of rows) {
        let raw: Record<string, unknown>;
        try {
          const parsed = JSON.parse(row.raw_json ?? "{}") as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
          raw = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        const secret: Record<string, string> = {};
        if (typeof raw.accessToken === "string" && raw.accessToken)
          secret.accessToken = raw.accessToken;
        if (typeof raw.accessUrl === "string" && raw.accessUrl) secret.accessUrl = raw.accessUrl;
        const hadSecrets = ["accessToken", "accessUrl", "secret", "clientId"].some(
          (key) => key in raw,
        );
        if (!hadSecrets) continue;
        if (Object.keys(secret).length > 0) {
          insert.run(
            row.source_id,
            String(raw.provider ?? "unknown"),
            JSON.stringify(secret),
            now,
            now,
          );
        }
        const { accessToken: _a, accessUrl: _u, secret: _s, clientId: _c, ...rest } = raw;
        update.run(JSON.stringify(rest), row.source_id);
      }
    },
  },
  {
    id: 3,
    name: "rename_expense_categorizer_app_id",
    // The built-in expense categorizer used an author-prefixed app id
    // ("<name>-expense-categorizer"). Rename it to "expense-categorizer" wherever
    // older installs stored it: the connected
    // apps list in business_settings, and the autoCategorizedBy marker on
    // expenses and bank transactions.
    up(db) {
      for (const table of ["business_settings", "expenses", "bank_transactions"]) {
        const columns = (
          db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        if (!columns.includes("raw_json")) continue;
        const rows = db
          .prepare(`SELECT rowid AS id, raw_json FROM "${table}" WHERE raw_json LIKE ?`)
          .all("%-expense-categorizer%") as Array<{ id: number; raw_json: string | null }>;
        const update = db.prepare(`UPDATE "${table}" SET raw_json = ? WHERE rowid = ?`);
        for (const row of rows) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(row.raw_json ?? "null");
          } catch {
            continue;
          }
          update.run(JSON.stringify(renameCategorizerId(parsed)), row.id);
        }
      }
    },
  },
  {
    id: 4,
    name: "scrub_secrets_from_app_events",
    // Older versions recorded whole request bodies in the activity log, e.g.
    // "settings.profile.update" with the new password, or settings updates with
    // SMTP passwords and API keys. Remove password and secret-looking keys from
    // every stored app_events payload.
    up(db) {
      const columns = (
        db.prepare(`PRAGMA table_info("app_events")`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (!columns.includes("payload_json")) return;
      const rows = db.prepare(`SELECT rowid AS id, payload_json FROM app_events`).all() as Array<{
        id: number;
        payload_json: string | null;
      }>;
      const update = db.prepare(`UPDATE app_events SET payload_json = ? WHERE rowid = ?`);
      for (const row of rows) {
        if (!row.payload_json) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.payload_json);
        } catch {
          continue;
        }
        const scrubbed = scrubSecrets(parsed);
        const next = JSON.stringify(scrubbed);
        if (next !== row.payload_json) update.run(next, row.id);
      }
    },
  },
  {
    id: 5,
    name: "freshbooks_in_app_import",
    // Import from FreshBooks inside the app (src/server/freshbooks): the connection to the user's
    // own FreshBooks app (client secret and tokens sealed with SETTINGS_ENCRYPTION_KEY), single-use
    // OAuth states bound to a session, and the resumable import job driven by Durable Object alarms.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS freshbooks_connections (
          id INTEGER PRIMARY KEY,
          client_id TEXT NOT NULL,
          client_secret TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          access_token TEXT,
          refresh_token TEXT,
          token_expires_at INTEGER,
          scope TEXT,
          identity_id TEXT,
          businesses_json TEXT NOT NULL DEFAULT '[]',
          selected_business_id TEXT,
          connected_by TEXT,
          connected_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS freshbooks_oauth_states (
          state_hash TEXT PRIMARY KEY,
          user_source_id TEXT NOT NULL,
          session_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS freshbooks_import_jobs (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          business_id TEXT NOT NULL,
          business_name TEXT,
          account_id TEXT,
          business_uuid TEXT,
          identity_json TEXT,
          step_index INTEGER NOT NULL DEFAULT 0,
          page INTEGER NOT NULL DEFAULT 1,
          cursor TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_run_at INTEGER,
          progress_json TEXT NOT NULL,
          errors_json TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          started_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS freshbooks_import_jobs_created_idx ON freshbooks_import_jobs (created_at);
      `);
    },
  },
  {
    id: 6,
    name: "ai_category_suggestions",
    // AI categorization (src/server/ai): one row per expense a decision model looked at, so it is
    // never asked twice, and below-threshold results wait for review.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_category_suggestions (
          expense_source_id TEXT PRIMARY KEY,
          category_source_id TEXT,
          probability REAL NOT NULL DEFAULT 0,
          provider TEXT NOT NULL,
          model TEXT,
          status TEXT NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS ai_category_suggestions_status_idx ON ai_category_suggestions (status);
      `);
    },
  },
  {
    id: 7,
    name: "child_record_indexes",
    // Re-importing a record deletes its child rows (invoice lines, expense taxes, ...) by parent id.
    // Without an index each delete scans the whole child table, so an import reads rows quadratically
    // and a Durable Object on the Workers Free plan hits its daily rows-read limit mid-import.
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS invoice_lines_invoice_idx ON invoice_lines (invoice_source_id);
        CREATE INDEX IF NOT EXISTS invoice_payment_options_invoice_idx ON invoice_payment_options (invoice_source_id);
        CREATE INDEX IF NOT EXISTS estimate_lines_estimate_idx ON estimate_lines (estimate_source_id);
        CREATE INDEX IF NOT EXISTS expense_taxes_expense_idx ON expense_taxes (expense_source_id, slot);
        CREATE INDEX IF NOT EXISTS file_links_entity_idx ON file_links (entity_type, entity_source_id);
        CREATE INDEX IF NOT EXISTS file_links_file_idx ON file_links (file_source_id);
        CREATE INDEX IF NOT EXISTS project_services_project_idx ON project_services (project_source_id);
        CREATE INDEX IF NOT EXISTS service_rates_service_idx ON service_rates (service_source_id);
        CREATE INDEX IF NOT EXISTS credit_note_lines_credit_note_idx ON credit_note_lines (credit_note_source_id);
        CREATE INDEX IF NOT EXISTS report_rows_run_idx ON report_rows (report_run_source_id);
      `);
    },
  },
  {
    id: 8,
    name: "recurring_runs",
    // Recurring invoices (src/server/recurring): one row per template and issue date, written before
    // the invoice is created or emailed, so a retried alarm never issues or sends twice.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recurring_runs (
          profile_source_id TEXT NOT NULL,
          issue_date TEXT NOT NULL,
          invoice_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (profile_source_id, issue_date)
        );
      `);
    },
  },
  {
    id: 9,
    name: "file_blobs",
    // Uploaded files stored in the database when the Worker has no FILES R2 bucket
    // (src/server/storage/sqlite-file-storage.ts), in 1 MB chunks.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS file_blobs (
          key TEXT NOT NULL,
          chunk INTEGER NOT NULL,
          data BLOB NOT NULL,
          content_type TEXT,
          size INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (key, chunk)
        );
      `);
    },
  },
  {
    id: 10,
    name: "client_payment_methods",
    // Saved cards for auto-bill (src/server/payments/saved-cards.ts): one per client. The card itself
    // stays in Stripe; only Stripe's customer and card IDs, brand, last 4 and expiry are kept here.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_payment_methods (
          client_source_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          payment_method_id TEXT NOT NULL,
          brand TEXT,
          last4 TEXT,
          exp_month INTEGER,
          exp_year INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS client_payment_methods_pm_idx ON client_payment_methods (payment_method_id);
      `);
    },
  },
  {
    id: 11,
    name: "notification_emails",
    // Notification emails (src/server/notifications): an outbox of owner notifications and client
    // receipts, queued with the event that causes them and sent by the Durable Object alarm. The
    // dedupe key makes each one go out once, however often a webhook or alarm is retried.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notification_emails (
          dedupe_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          recipient TEXT NOT NULL,
          to_email TEXT NOT NULL,
          client_source_id TEXT,
          entity_type TEXT,
          entity_source_id TEXT,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_error TEXT,
          sent_email_source_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notification_emails_status_idx ON notification_emails (status, next_attempt_at);
      `);
    },
  },
  {
    id: 12,
    name: "recurring_expenses",
    // Recurring expenses (src/server/recurring/recurring-expenses.ts), like FreshBooks expense
    // profiles: a template creates an expense on each date of its schedule. Each run is recorded in
    // recurring_expense_runs before the expense is created, so a retried alarm never creates two.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recurring_expenses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'active',
          frequency TEXT NOT NULL,
          start_date TEXT,
          next_date TEXT,
          end_date TEXT,
          anchor_day INTEGER,
          occurrences INTEGER NOT NULL DEFAULT 0,
          total_occurrences INTEGER NOT NULL DEFAULT 0,
          staff_source_id TEXT,
          vendor TEXT,
          category_source_id TEXT,
          amount TEXT,
          currency_code TEXT,
          template_json TEXT NOT NULL,
          imported INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          raw_json TEXT
        );
        CREATE INDEX IF NOT EXISTS recurring_expenses_staff_idx ON recurring_expenses (staff_source_id);
        CREATE TABLE IF NOT EXISTS recurring_expense_runs (
          profile_source_id TEXT NOT NULL,
          issue_date TEXT NOT NULL,
          expense_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (profile_source_id, issue_date)
        );
        CREATE INDEX IF NOT EXISTS expenses_profile_idx ON expenses (profile_source_id);
      `);
    },
  },
  {
    id: 13,
    name: "invoice_automation_runs",
    // Late-payment reminders and late fees (src/server/reminders): one row per invoice, kind
    // ("reminder" or "late_fee"), step and due date, written before an email is sent or a fee is
    // added, so a retried alarm never sends the same reminder or charges the same fee twice.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoice_automation_runs (
          invoice_source_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          step INTEGER NOT NULL,
          due_date TEXT NOT NULL,
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, kind, step, due_date)
        );
      `);
    },
  },
  {
    id: 14,
    name: "retainer_periods",
    // Retainer periods (src/server/recurring/retainers.ts): one row per retainer and period start,
    // written before the period's invoice is created, so a retried alarm never issues twice. The
    // period's terms are kept as they were when it started; time drawn down is counted from
    // time_entries.retainer_id.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS retainer_periods (
          retainer_source_id TEXT NOT NULL,
          period_start TEXT NOT NULL,
          period_end TEXT NOT NULL,
          fee TEXT,
          hours_budget TEXT,
          excess_rate TEXT,
          currency_code TEXT,
          invoice_source_id TEXT,
          excess_invoice_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (retainer_source_id, period_start)
        );
      `);
    },
  },
  {
    id: 15,
    name: "bank_reconciliation",
    // Bank reconciliation (src/server/services/reconciliation-service.ts). A bank transaction can be
    // matched to a payment, other income or bill payment, or marked as a transfer, owner's equity or
    // a loan (expense matches stay in bank_transactions.matched_expense_source_id). A reconciliation
    // is one statement period of one bank account; its items are the transactions ticked off as
    // cleared, and a completed reconciliation locks them.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bank_transaction_matches (
          bank_transaction_source_id TEXT PRIMARY KEY,
          match_type TEXT NOT NULL,
          match_source_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bank_transaction_matches_record_idx ON bank_transaction_matches (match_type, match_source_id);
        CREATE TABLE IF NOT EXISTS bank_reconciliations (
          source_id TEXT PRIMARY KEY,
          bank_connection_source_id TEXT NOT NULL,
          statement_start_date TEXT,
          statement_end_date TEXT NOT NULL,
          opening_balance_minor INTEGER NOT NULL,
          ending_balance_minor INTEGER NOT NULL,
          currency_code TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_by TEXT,
          completed_at TEXT,
          completed_by TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bank_reconciliations_connection_idx ON bank_reconciliations (bank_connection_source_id, status);
        CREATE TABLE IF NOT EXISTS bank_reconciliation_items (
          reconciliation_source_id TEXT NOT NULL,
          bank_transaction_source_id TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          PRIMARY KEY (reconciliation_source_id, bank_transaction_source_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS bank_reconciliation_items_tx_idx ON bank_reconciliation_items (bank_transaction_source_id);
      `);
    },
  },
  {
    id: 16,
    name: "document_comments",
    // Comment threads on invoices and estimates (src/server/ops/document-comments.ts): the client
    // writes from the share page or the client portal, the team replies from the document page.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_comments (
          source_id TEXT PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_source_id TEXT NOT NULL,
          client_source_id TEXT,
          author_type TEXT NOT NULL,
          author_name TEXT NOT NULL,
          author_email TEXT,
          user_source_id TEXT,
          body TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS document_comments_entity_idx
          ON document_comments(entity_type, entity_source_id, created_at);
      `);
    },
  },
  {
    id: 17,
    name: "better_auth",
    // Better Auth (src/server/auth/better-auth.ts): users, sessions, credentials and verification
    // values, the JWT signing keys, two-factor secrets, and the OAuth 2.1 provider behind the MCP
    // endpoint (clients, resources, consents, access and refresh tokens). Number 16 is used by
    // another change. Lists are JSON text and dates epoch milliseconds.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS auth_user (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          email_verified INTEGER NOT NULL DEFAULT 0,
          image TEXT,
          two_factor_enabled INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_session (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL,
          ip_address TEXT,
          user_agent TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_session_user_idx ON auth_session (user_id);
        CREATE TABLE IF NOT EXISTS auth_account (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          access_token TEXT,
          refresh_token TEXT,
          id_token TEXT,
          access_token_expires_at INTEGER,
          refresh_token_expires_at INTEGER,
          scope TEXT,
          password TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_account_user_idx ON auth_account (user_id);
        CREATE TABLE IF NOT EXISTS auth_verification (
          id TEXT PRIMARY KEY,
          identifier TEXT NOT NULL,
          value TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_verification_identifier_idx ON auth_verification (identifier);
        CREATE TABLE IF NOT EXISTS auth_jwks (
          id TEXT PRIMARY KEY,
          public_key TEXT NOT NULL,
          private_key TEXT NOT NULL,
          alg TEXT,
          crv TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS auth_two_factor (
          id TEXT PRIMARY KEY,
          secret TEXT NOT NULL,
          backup_codes TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          verified INTEGER DEFAULT 1,
          failed_verification_count INTEGER DEFAULT 0,
          locked_until INTEGER
        );
        CREATE INDEX IF NOT EXISTS auth_two_factor_user_idx ON auth_two_factor (user_id);
        CREATE INDEX IF NOT EXISTS auth_two_factor_secret_idx ON auth_two_factor (secret);
        CREATE TABLE IF NOT EXISTS oauth_client (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL UNIQUE,
          client_secret TEXT,
          client_discovery_id TEXT,
          disabled INTEGER DEFAULT 0,
          skip_consent INTEGER,
          enable_end_session INTEGER,
          subject_type TEXT,
          scopes TEXT,
          client_credentials_scopes TEXT,
          user_id TEXT REFERENCES auth_user(id),
          created_at INTEGER,
          updated_at INTEGER,
          name TEXT,
          uri TEXT,
          icon TEXT,
          contacts TEXT,
          tos TEXT,
          policy TEXT,
          software_id TEXT,
          software_version TEXT,
          software_statement TEXT,
          redirect_uris TEXT NOT NULL,
          post_logout_redirect_uris TEXT,
          backchannel_logout_uri TEXT,
          backchannel_logout_session_required INTEGER,
          token_endpoint_auth_method TEXT,
          application_type TEXT,
          jwks TEXT,
          jwks_uri TEXT,
          grant_types TEXT,
          response_types TEXT,
          require_pkce INTEGER,
          dpop_bound_access_tokens INTEGER DEFAULT 0,
          reference_id TEXT,
          metadata TEXT
        );
        CREATE INDEX IF NOT EXISTS oauth_client_user_idx ON oauth_client (user_id);
        CREATE TABLE IF NOT EXISTS oauth_resource (
          id TEXT PRIMARY KEY,
          identifier TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          access_token_ttl INTEGER,
          refresh_token_ttl INTEGER,
          signing_algorithm TEXT,
          signing_key_id TEXT,
          allowed_scopes TEXT,
          custom_claims TEXT,
          dpop_bound_access_tokens_required INTEGER DEFAULT 0,
          disabled INTEGER DEFAULT 0,
          created_at INTEGER,
          updated_at INTEGER,
          policy_version INTEGER DEFAULT 1,
          metadata TEXT
        );
        CREATE TABLE IF NOT EXISTS oauth_client_resource (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE,
          resource_id TEXT NOT NULL REFERENCES oauth_resource(identifier) ON DELETE CASCADE,
          metadata TEXT,
          created_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS oauth_client_resource_client_idx ON oauth_client_resource (client_id);
        CREATE INDEX IF NOT EXISTS oauth_client_resource_resource_idx ON oauth_client_resource (resource_id);
        CREATE TABLE IF NOT EXISTS oauth_refresh_token (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id),
          reference_id TEXT,
          authorization_code_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          expires_at INTEGER,
          created_at INTEGER,
          revoked INTEGER,
          rotated_at INTEGER,
          rotation_replay_response TEXT,
          rotation_replay_expires_at INTEGER,
          auth_time INTEGER,
          confirmation TEXT,
          scopes TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_client_idx ON oauth_refresh_token (client_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_session_idx ON oauth_refresh_token (session_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_user_idx ON oauth_refresh_token (user_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_code_idx ON oauth_refresh_token (authorization_code_id);
        CREATE TABLE IF NOT EXISTS oauth_access_token (
          id TEXT PRIMARY KEY,
          token TEXT UNIQUE,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
          user_id TEXT REFERENCES auth_user(id),
          reference_id TEXT,
          authorization_code_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          refresh_id TEXT REFERENCES oauth_refresh_token(id),
          expires_at INTEGER,
          created_at INTEGER,
          revoked INTEGER,
          confirmation TEXT,
          scopes TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS oauth_access_token_client_idx ON oauth_access_token (client_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_session_idx ON oauth_access_token (session_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_user_idx ON oauth_access_token (user_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_code_idx ON oauth_access_token (authorization_code_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_refresh_idx ON oauth_access_token (refresh_id);
        CREATE TABLE IF NOT EXISTS oauth_consent (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          user_id TEXT REFERENCES auth_user(id),
          reference_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          scopes TEXT NOT NULL,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS oauth_consent_client_idx ON oauth_consent (client_id);
        CREATE INDEX IF NOT EXISTS oauth_consent_user_idx ON oauth_consent (user_id);
        CREATE TABLE IF NOT EXISTS oauth_client_assertion (
          id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    id: 19,
    name: "project_client_access",
    // Projects (src/server/ops/projects.ts): `estimates.project_source_id` is the project an
    // estimate was converted to or assigned to (FreshBooks: Estimates → More Actions → Convert to
    // Project / Assign to Project), and `projects.client_access` is whether the client was invited
    // to the project, to see its discussion and files in their client account. Number 18 is used
    // by another change.
    up(db) {
      const addColumn = (table: string, column: string, definition: string) => {
        const columns = new Set(
          (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
        if (!columns.has(column))
          db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
      };
      addColumn("estimates", "project_source_id", "TEXT");
      addColumn("projects", "client_access", "INTEGER");
      db.exec(`CREATE INDEX IF NOT EXISTS estimates_project_idx ON estimates(project_source_id)`);
    },
  },
  {
    id: 21,
    name: "client_portal_members",
    // A client's own team in the client portal (src/server/ops/client-portal-team.ts): people the
    // client invited to see and pay their invoices and estimates, each with their own sign-in.
    // Numbers 18 to 20 are used by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_portal_members (
          source_id TEXT PRIMARY KEY,
          client_source_id TEXT NOT NULL,
          email TEXT NOT NULL,
          name TEXT,
          invited_by TEXT,
          created_at TEXT NOT NULL,
          last_sign_in_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS client_portal_members_client_email_idx
          ON client_portal_members(client_source_id, email);
        CREATE INDEX IF NOT EXISTS client_portal_members_email_idx ON client_portal_members(email);
      `);
    },
  },
  {
    id: 22,
    name: "webhooks",
    // Outbound webhooks (src/server/webhooks): subscriptions managed in Settings → Webhooks, and an
    // outbox of deliveries queued with the event that causes them and sent by the Durable Object
    // alarm, with retries. The deliveries double as the delivery log.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          url TEXT NOT NULL,
          description TEXT,
          events TEXT NOT NULL,
          secret TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_by_user_source_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webhook_deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          webhook_source_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_name TEXT NOT NULL,
          object_id TEXT,
          payload TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_attempt_at TEXT,
          response_status INTEGER,
          response_body TEXT,
          last_error TEXT,
          duration_ms INTEGER,
          redelivery_of TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS webhook_deliveries_status_idx ON webhook_deliveries (status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx ON webhook_deliveries (webhook_source_id, id);
      `);
    },
  },
  {
    id: 23,
    name: "web_push",
    // Web Push (src/server/notifications/push.ts): the VAPID key pair, made once on first use (the
    // private key sealed with SETTINGS_ENCRYPTION_KEY when it is set), each signed-in user's push
    // subscriptions (one per browser or phone), and an outbox of push messages that the Durable
    // Object alarm sends, like notification_emails. Numbers 18 to 21 are held by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_push_keys (
          id INTEGER PRIMARY KEY,
          public_key TEXT NOT NULL,
          private_key TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id TEXT PRIMARY KEY,
          user_source_id TEXT NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          device_label TEXT,
          app_origin TEXT,
          created_at TEXT NOT NULL,
          last_success_at TEXT,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_source_id);
        CREATE TABLE IF NOT EXISTS notification_pushes (
          dedupe_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          url TEXT,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notification_pushes_status_idx ON notification_pushes (status, next_attempt_at);
      `);
    },
  },
  {
    id: 24,
    name: "mileage_trips",
    // Mileage tracking (Expenses → Mileage, src/server/ops/domain-mileage.ts): business trips with
    // their distance and the rate they were valued at (a CRA, HMRC or IRS table from Settings, or a
    // custom rate). Each trip keeps the expense it created in `expense_source_id`. The rates in effect
    // are frozen on the trip, so editing the rate tables never changes trips already recorded.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mileage_trips (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          date TEXT NOT NULL,
          distance TEXT NOT NULL,
          unit TEXT NOT NULL,
          rate_id TEXT NOT NULL,
          rate TEXT NOT NULL,
          rate_breakdown TEXT,
          amount TEXT NOT NULL,
          currency_code TEXT NOT NULL,
          purpose TEXT,
          start_location TEXT,
          end_location TEXT,
          vehicle TEXT,
          client_source_id TEXT,
          project_source_id TEXT,
          category_source_id TEXT,
          billable INTEGER NOT NULL DEFAULT 0,
          expense_source_id TEXT,
          staff_source_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mileage_trips_date_idx ON mileage_trips (date);
        CREATE INDEX IF NOT EXISTS mileage_trips_staff_idx ON mileage_trips (staff_source_id, date);
      `);
    },
  },
  {
    id: 25,
    name: "tax_payments",
    // Sales tax payments (remittances) and refunds (src/server/repositories/tax-payments.ts). Amounts
    // are integer minor units; a refund from the tax agency is negative. Number 24 is held by another
    // change.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tax_payments (
          source_id TEXT PRIMARY KEY,
          tax_name TEXT NOT NULL,
          date TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          currency_code TEXT NOT NULL,
          period_start TEXT,
          period_end TEXT,
          reference TEXT,
          notes TEXT,
          created_at TEXT NOT NULL,
          created_by TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tax_payments_date_idx ON tax_payments (date);
      `);
    },
  },
  {
    id: 26,
    name: "autopay_bank_accounts_and_retries",
    // AutoPay (src/server/payments/saved-cards.ts) saves bank accounts too: ACH (us_bank_account),
    // PAD (acss_debit) and SEPA (sepa_debit), with the Stripe mandate they're debited under.
    // autobill_retries (src/server/payments/autobill-retries.ts) holds the scheduled retries of failed
    // automatic charges; each attempt is claimed here before it charges, so none runs twice.
    up(db) {
      const existing = new Set(
        (
          db.prepare(`PRAGMA table_info("client_payment_methods")`).all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );
      if (!existing.has("method_type"))
        db.exec(
          `ALTER TABLE client_payment_methods ADD COLUMN method_type TEXT NOT NULL DEFAULT 'card'`,
        );
      if (!existing.has("bank_name"))
        db.exec(`ALTER TABLE client_payment_methods ADD COLUMN bank_name TEXT`);
      if (!existing.has("mandate_id"))
        db.exec(`ALTER TABLE client_payment_methods ADD COLUMN mandate_id TEXT`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS autobill_retries (
          invoice_source_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          due_at TEXT NOT NULL,
          status TEXT NOT NULL,
          trigger TEXT NOT NULL,
          payment_intent_id TEXT,
          detail TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, attempt)
        );
        CREATE INDEX IF NOT EXISTS autobill_retries_due_idx ON autobill_retries (status, due_at);
      `);
    },
  },
  {
    id: 28,
    name: "invoice_inventory",
    // Inventory (src/server/repositories/inventory.ts): how much of each tracked item an invoice has
    // taken out of stock. Stock is taken when the invoice is sent or marked sent, and given back
    // when it's deleted or moved back to draft; the rows make that reconcile idempotent, so a
    // re-send or a retried alarm never takes stock twice. Numbers 24 to 27 are held by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoice_inventory (
          invoice_source_id TEXT NOT NULL,
          item_source_id TEXT NOT NULL,
          quantity TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, item_source_id)
        );
        CREATE INDEX IF NOT EXISTS invoice_inventory_item_idx ON invoice_inventory (item_source_id);
      `);
      // Invoices issued before this change already took their stock (the counts were entered by
      // hand): record it, without changing any count, so editing an old invoice doesn't take it again.
      const rows = db
        .prepare(
          `SELECT l.invoice_source_id AS inv, l.item_source_id AS item, l.quantity AS qty
           FROM invoice_lines l
           JOIN invoices i ON i.source_id = l.invoice_source_id
           JOIN items it ON it.source_id = l.item_source_id
           WHERE trim(coalesce(it.inventory, '')) <> ''
             AND coalesce(i.visibility_state, 0) <> 1
             AND lower(coalesce(i.status, '')) NOT IN ('deleted', 'void', 'voided')
             AND CASE WHEN coalesce(i.display_status, '') <> ''
               THEN lower(i.display_status) <> 'draft'
               ELSE lower(coalesce(i.status, '')) <> 'draft' AND lower(coalesce(i.v3_status, '')) <> 'draft'
             END`,
        )
        .all() as Array<{ inv: string; item: string; qty: string | null }>;
      const totals = new Map<string, { inv: string; item: string; qty: bigint }>();
      for (const r of rows) {
        const qty = scaledQuantity(r.qty);
        const key = `${r.inv}\u0000${r.item}`;
        const entry = totals.get(key) ?? { inv: r.inv, item: r.item, qty: 0n };
        entry.qty += qty;
        totals.set(key, entry);
      }
      const insert = db.prepare(
        "INSERT OR REPLACE INTO invoice_inventory (invoice_source_id, item_source_id, quantity, updated_at) VALUES (?, ?, ?, ?)",
      );
      const now = new Date().toISOString();
      for (const { inv, item, qty } of totals.values()) {
        if (qty !== 0n) insert.run(inv, item, formatScaledQuantity(qty), now);
      }
    },
  },
  {
    id: 30,
    name: "tax_and_category_accounts",
    // Account mapping (src/server/repositories/account-mapping.ts): an expense category can post to
    // a chosen expense account, and a tax to a chosen liability account. NULL keeps the role-based
    // default, so existing books post exactly where they did. `taxes.recoverable` is the per-tax
    // "Recoverable" setting: 1 = claimed back (Sales Taxes Payable), 0 = part of the expense cost,
    // NULL = follow the business-wide setting. Number 29 is held by another change.
    up(db) {
      const columns = (table: string) =>
        new Set(
          (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
      if (!columns("expense_categories").has("account_source_id"))
        db.exec(`ALTER TABLE expense_categories ADD COLUMN account_source_id TEXT`);
      const taxColumns = columns("taxes");
      if (!taxColumns.has("account_source_id"))
        db.exec(`ALTER TABLE taxes ADD COLUMN account_source_id TEXT`);
      if (!taxColumns.has("recoverable"))
        db.exec(`ALTER TABLE taxes ADD COLUMN recoverable INTEGER`);
    },
  },
  {
    id: 31,
    name: "expense_drafts",
    // Receipts emailed in and read by receipt scanning (src/server/receipts/inbox.ts) wait here for
    // review. A draft never touches the books: it isn't an expense, so the ledger, reports, tax
    // summary, bank matching and webhooks don't see it. Saving it (src/server/ops/
    // domain-expense-drafts.ts) creates the expense, with the lock date checked then; discarding it
    // deletes the draft and leaves the receipt in Uploads. `fields_json` holds the expense fields
    // read from the receipt, `review_json` where they came from. Numbers 29 and 30 are held by other
    // changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS expense_drafts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          staff_source_id TEXT NOT NULL,
          file_source_id TEXT,
          fields_json TEXT NOT NULL,
          review_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS expense_drafts_staff_idx ON expense_drafts (staff_source_id);
      `);
    },
  },
  {
    id: 32,
    name: "period_closes",
    // Locked periods keep their numbers (#170). When the books are locked (Settings → Accounting →
    // Lock Date) the settings that decide where and how a transaction posts are recorded here: the
    // taxes (Recoverable, account), the expense categories (name, parent, COGS, account), the chart
    // of accounts and the business-wide recoverable default. Transactions dated in a closed range
    // post with these settings, so a later change only affects the open period. Each row covers the
    // dates after the previous row's `through_date`, up to its own. Moving the lock date back trims
    // or removes rows (src/server/repositories/period-closes.ts); clearing it removes them all. An
    // install that is already locked records its current settings at start-up.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS period_closes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          through_date TEXT NOT NULL,
          settings_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
];

const CATEGORIZER_ID = "expense-categorizer";
const LEGACY_CATEGORIZER_ID = /^[a-z0-9]+-expense-categorizer$/;

const isLegacyCategorizerId = (value: unknown) =>
  typeof value === "string" && LEGACY_CATEGORIZER_ID.test(value);

/** Replaces a legacy categorizer id in any string value, and drops duplicates it creates in string lists. */
export function renameCategorizerId(value: unknown): unknown {
  if (isLegacyCategorizerId(value)) return CATEGORIZER_ID;
  if (Array.isArray(value)) {
    const mapped = value.map(renameCategorizerId);
    const hadLegacy = value.some(isLegacyCategorizerId);
    return hadLegacy
      ? mapped.filter((item, index) => typeof item !== "string" || mapped.indexOf(item) === index)
      : mapped;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, renameCategorizerId(item)]),
    );
  }
  return value;
}

const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);`;

/**
 * Bring a database up to the latest schema version. Idempotent and safe to call
 * on every startup. Returns the names of migrations applied by this call.
 */
export function migrateDatabase(db: MigratableDatabase): string[] {
  db.exec(MIGRATIONS_TABLE_SQL);
  const done = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map((row) =>
      Number(row.id),
    ),
  );
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    const run = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
    });
    run();
    applied.push(`${migration.id}_${migration.name}`);
  }
  return applied;
}

/**
 * The schema version this database is at (the highest applied migration; 0 for a new database)
 * and the migrations `migrateDatabase` would apply. Read-only: creates nothing.
 */
export function schemaStatus(db: MigratableDatabase): {
  current: number;
  latest: number;
  pending: number[];
} {
  const exists = db
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .all().length;
  const done = new Set(
    exists
      ? (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map((row) =>
          Number(row.id),
        )
      : [],
  );
  return {
    current: Math.max(0, ...done),
    latest: latestSchemaVersion(),
    pending: MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id),
  };
}

export function latestSchemaVersion(): number {
  return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.id), 0);
}

// ---------------------------------------------------------------------------
// Baseline column reconciliation
// ---------------------------------------------------------------------------

type ColumnDefinition = { table: string; column: string; definition: string };

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse `CREATE TABLE` statements of our own DDL into column definitions. */
export function parseCreateTableColumns(ddl: string): ColumnDefinition[] {
  const out: ColumnDefinition[] = [];
  const createRe = /CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = createRe.exec(ddl))) {
    const table = match[1]!;
    let depth = 1;
    let i = createRe.lastIndex;
    const start = i;
    for (; i < ddl.length && depth > 0; i += 1) {
      if (ddl[i] === "(") depth += 1;
      else if (ddl[i] === ")") depth -= 1;
    }
    const body = ddl.slice(start, i - 1);
    const items: string[] = [];
    let current = "";
    let level = 0;
    for (const ch of body) {
      if (ch === "(") level += 1;
      if (ch === ")") level -= 1;
      if (ch === "," && level === 0) {
        items.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    items.push(current);
    for (const item of items) {
      const trimmed = item.trim();
      if (!trimmed || /^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i.test(trimmed))
        continue;
      const [column, ...rest] = trimmed.split(/\s+/);
      if (!column || !IDENTIFIER.test(column)) continue;
      out.push({ table, column, definition: rest.join(" ") });
    }
  }
  return out;
}

/** Turn a CREATE TABLE column definition into one that ALTER TABLE ADD COLUMN accepts. */
function addableDefinition(definition: string): string | null {
  if (/\bPRIMARY\s+KEY\b|\bUNIQUE\b/i.test(definition)) return null;
  let def = definition;
  if (/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def)) {
    def = def.replace(/\s*\bNOT\s+NULL\b/i, "");
  }
  return def;
}

function addMissingColumns(db: MigratableDatabase, ddl: string) {
  const byTable = new Map<string, ColumnDefinition[]>();
  for (const col of parseCreateTableColumns(ddl)) {
    const list = byTable.get(col.table) ?? [];
    list.push(col);
    byTable.set(col.table, list);
  }
  for (const [table, columns] of byTable) {
    const existing = new Set(
      (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const { column, definition } of columns) {
      if (existing.has(column)) continue;
      const addable = addableDefinition(definition);
      if (addable === null) {
        throw new Error(
          `Cannot add column ${table}.${column} (${definition}) to an existing table.`,
        );
      }
      db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${addable}`);
    }
  }
}

/** Keys treated as secrets in stored payloads (same rule as settings-store isSecretKey, plus password fields). */
const SECRET_PAYLOAD_KEY =
  /(pass|password|passwd|secret|secretkey|apikey|api_key|token|accesstoken|accessurl|access_url|privatekey|webhooksecret)$/i;

/** Returns a copy of `value` without password or secret-looking keys, at any depth. */
export function scrubSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!/Set$/.test(key) && SECRET_PAYLOAD_KEY.test(key)) continue;
    out[key] = scrubSecrets(child);
  }
  return out;
}
