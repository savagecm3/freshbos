/**
 * Worker configuration. Everything comes from the Worker `env` (cloudflare.config.ts text bindings,
 * secrets set with `cf workers secrets update`, and `.dev.vars` locally). Nothing here reads files or `process`.
 *
 * `loadRuntimeConfig(env)` validates the values with zod the first time it is called (the first
 * request) and throws one error that lists every problem, so a misconfigured deploy fails loudly
 * instead of misbehaving later.
 */
import { z } from "zod";
import type { RuntimeEnv } from "../app-context";

/** Optional vars and secrets. Bindings (FILES, EMAIL, AI) come from .cloudflare/types (`cf workers types`). */
export type FreshbosVars = {
  APP_URL?: string;
  ALLOWED_ORIGINS?: string;
  /** "development" for local dev. Anything else (or unset) is treated as production. */
  ENVIRONMENT?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  ADMIN_SEED_TOKEN?: string;
  SETTINGS_ENCRYPTION_KEY?: string;
  /** Optional secret the first-run setup wizard asks for. Without it, production setup needs the code printed to the log. */
  SETUP_TOKEN?: string;
  APP_EVENTS_RETENTION_DAYS?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_API_KEY?: string;
  RESEND_API_KEY?: string;
  POSTMARK_SERVER_TOKEN?: string;
  EMAIL_FROM?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURE?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_FROM?: string;
  SMTP_ALLOW_INSECURE?: string;
  /** Older, separate key for bank credentials. Defaults to SETTINGS_ENCRYPTION_KEY. */
  FRESHBOS_ENCRYPTION_KEY?: string;
  PLAID_CLIENT_ID?: string;
  PLAID_SECRET?: string;
  /** sandbox (default) or production. */
  PLAID_ENV?: string;
  /** Comma-separated ISO country codes for Plaid Link. Defaults to the business country. */
  PLAID_COUNTRY_CODES?: string;
  /** Comma-separated hosts SimpleFIN access URLs may point at. Default simplefin.org,*.simplefin.org. */
  SIMPLEFIN_ALLOWED_HOSTS?: string;
  /** The address receipts are emailed to (docs/receipts.md). When set, mail to other addresses is refused. */
  RECEIPTS_EMAIL?: string;
  /**
   * Development only: send every FreshBooks request (OAuth, API, files) to this origin instead, e.g.
   * a local mock FreshBooks for end-to-end tests. Ignored unless ENVIRONMENT is "development".
   */
  FRESHBOOKS_API_BASE_URL?: string;
};

declare global {
  namespace Cloudflare {
    // Vars and secrets are optional and not listed in cloudflare.config.ts, so `cf workers types` can't see them.
    interface Env extends Omit<FreshbosVars, keyof __Env> {}
  }
}

export type WorkerEnv = Cloudflare.Env;

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const numeric = (name: string, max = 5) =>
  optionalString.refine(
    (v) => v === undefined || new RegExp(`^\\d{1,${max}}$`).test(v),
    `${name} must be a whole number`,
  );

const VarsSchema = z.object({
  APP_URL: optionalString.refine(
    (v) => v === undefined || /^https?:\/\/[^/]+/.test(v),
    "APP_URL must be an absolute http(s) URL, e.g. https://books.example.com",
  ),
  ALLOWED_ORIGINS: optionalString,
  ENVIRONMENT: optionalString,
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  ADMIN_SEED_TOKEN: optionalString.refine(
    (v) => v === undefined || v.length >= 16,
    "ADMIN_SEED_TOKEN must be at least 16 characters (e.g. `openssl rand -hex 32`)",
  ),
  SETTINGS_ENCRYPTION_KEY: optionalString.refine(
    (v) => v === undefined || v.length >= 32,
    "SETTINGS_ENCRYPTION_KEY must be at least 32 characters (e.g. `openssl rand -base64 32`)",
  ),
  SETUP_TOKEN: optionalString.refine(
    (v) => v === undefined || v.length >= 12,
    "SETUP_TOKEN must be at least 12 characters (e.g. `openssl rand -hex 16`)",
  ),
  APP_EVENTS_RETENTION_DAYS: numeric("APP_EVENTS_RETENTION_DAYS"),
  EMAIL_PROVIDER: optionalString.refine(
    (v) =>
      v === undefined || ["smtp", "cloudflare", "resend", "postmark"].includes(v.toLowerCase()),
    "EMAIL_PROVIDER must be smtp, cloudflare, resend or postmark",
  ),
  SMTP_PORT: numeric("SMTP_PORT"),
  FRESHBOS_ENCRYPTION_KEY: optionalString.refine(
    (v) => v === undefined || v.length >= 32,
    "FRESHBOS_ENCRYPTION_KEY must be at least 32 characters. Leave it unset to use SETTINGS_ENCRYPTION_KEY",
  ),
  PLAID_CLIENT_ID: optionalString,
  PLAID_SECRET: optionalString,
  PLAID_ENV: optionalString.refine(
    (v) => v === undefined || ["sandbox", "production"].includes(v.toLowerCase()),
    "PLAID_ENV must be sandbox or production",
  ),
  PLAID_COUNTRY_CODES: optionalString.refine(
    (v) => v === undefined || /^[A-Za-z]{2}(\s*,\s*[A-Za-z]{2})*$/.test(v),
    "PLAID_COUNTRY_CODES must be comma-separated two-letter country codes, e.g. US,CA",
  ),
  SIMPLEFIN_ALLOWED_HOSTS: optionalString,
  RECEIPTS_EMAIL: optionalString.refine(
    (v) => v === undefined || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v),
    "RECEIPTS_EMAIL must be an email address, e.g. receipts@books.example.com",
  ),
});

export type RuntimeConfig = {
  /** Runtime settings the ops read (ctx.env). */
  runtimeEnv: RuntimeEnv;
  adminSeedToken: string | null;
  settingsEncryptionKey: string | null;
  /** String vars/secrets for optional integrations (email). Never sent to the browser. */
  vars: Record<string, string>;
};

const cache = new WeakMap<object, RuntimeConfig>();

/** Validates the Worker env once per env object and returns the parsed config. */
export function loadRuntimeConfig(env: WorkerEnv): RuntimeConfig {
  const cached = cache.get(env);
  if (cached) return cached;

  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") vars[key] = value;

  const parsed = VarsSchema.safeParse(vars);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Invalid Freshbos configuration (check cloudflare.config.ts env, secrets and .dev.vars):\n${problems}`,
    );
  }
  const v = parsed.data;
  const config: RuntimeConfig = {
    runtimeEnv: {
      runtime: "worker",
      appUrl: v.APP_URL ? v.APP_URL.replace(/\/$/, "") : null,
      production: v.ENVIRONMENT !== "development",
      allowedOrigins: (v.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      stripeSecretKey: v.STRIPE_SECRET_KEY ?? null,
      stripeWebhookSecret: v.STRIPE_WEBHOOK_SECRET ?? null,
      vars,
      eventRetentionDays:
        v.APP_EVENTS_RETENTION_DAYS !== undefined ? Number(v.APP_EVENTS_RETENTION_DAYS) : undefined,
      setupProtection: v.SETUP_TOKEN ? "token" : v.ENVIRONMENT !== "development" ? "code" : "off",
      setupToken: v.SETUP_TOKEN ?? null,
    },
    adminSeedToken: v.ADMIN_SEED_TOKEN ?? null,
    settingsEncryptionKey: v.SETTINGS_ENCRYPTION_KEY ?? null,
    vars,
  };
  cache.set(env, config);
  return config;
}
