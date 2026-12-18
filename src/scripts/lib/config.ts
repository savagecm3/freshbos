/**
 * Configuration for the LOCAL Node command-line tools only (FreshBooks import/export, backups,
 * seeding a Worker, set-password, db:migrate): it reads `.env` and the process environment. The
 * Worker never imports this file; its configuration comes from bindings (src/server/runtime/env.ts).
 *
 * Local data layout (FRESHBOS_DATA_DIR, default ./data):
 *
 *   <dataDir>/freshbos.sqlite          the local database (unless DATABASE_URL says otherwise)
 *   <dataDir>/freshbooks-token.json    FreshBooks OAuth token (unless FRESHBOOKS_TOKEN_PATH is set)
 *   <dataDir>/freshbooks/raw/<id>/     FreshBooks export snapshots
 *   <dataDir>/freshbooks/files/        downloaded attachments (files.local_path keys resolve here)
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { config as loadDotEnv } from "dotenv";
import { z } from "zod";

loadDotEnv();

const rootDir = process.cwd();

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

// Only what the CLI tools read. Worker settings (APP_URL, STRIPE_*, SMTP_*, SETTINGS_ENCRYPTION_KEY, ...)
// live in cloudflare.config.ts / .dev.vars and are validated by src/server/runtime/env.ts.
const EnvSchema = z.object({
  DATABASE_URL: optionalString,
  FRESHBOS_DATA_DIR: optionalString,
  DATA_DIR: optionalString,
  FRESHBOOKS_CLIENT_ID: optionalString,
  FRESHBOOKS_CLIENT_SECRET: optionalString,
  FRESHBOOKS_REDIRECT_URI: optionalString,
  FRESHBOOKS_ACCOUNT_ID: optionalString,
  FRESHBOOKS_BUSINESS_ID: optionalString,
  FRESHBOOKS_BUSINESS_UUID: optionalString,
  FRESHBOOKS_ACCESS_TOKEN: optionalString,
  FRESHBOOKS_TOKEN_PATH: optionalString,
});

export type AppConfig = {
  /** Local SQLite file (DATABASE_URL, default `<dataDir>/freshbos.sqlite`). */
  databaseUrl: string;
  /** FRESHBOS_DATA_DIR: root of everything the CLI tools keep on disk. */
  dataDir: string;
  /** FreshBooks import cache, `<dataDir>/freshbooks`: snapshots under raw/, attachments under files/. */
  importDir: string;
  /** FreshBooks API credentials, only used by the import/migration scripts. */
  freshBooksClientId?: string;
  freshBooksClientSecret?: string;
  freshBooksRedirectUri?: string;
  freshBooksAccountId?: string;
  freshBooksBusinessId?: string;
  freshBooksBusinessUuid?: string;
  freshBooksAccessToken?: string;
  freshBooksTokenPath: string;
};

async function readAccessTokenFromFile(filePath: string): Promise<string | undefined> {
  try {
    const token = JSON.parse(await readFile(filePath, "utf-8")) as { access_token?: string };
    return token.access_token;
  } catch {
    return undefined;
  }
}

/**
 * FRESHBOS_DATA_DIR is the data root and the import cache is its `freshbooks/` subdirectory.
 * Older installs pointed FRESHBOS_DATA_DIR at the import cache itself (`./data/freshbooks`) or kept
 * `raw/` and `files/` directly in the data dir; both keep working.
 */
function resolveDataDirs(explicit: string | undefined): {
  dataDir: string;
  importDir: string;
  legacyDir: string | null;
} {
  let dataDir = path.resolve(rootDir, explicit ?? "./data");
  let legacyDir: string | null = null;
  if (path.basename(dataDir) === "freshbooks") {
    legacyDir = dataDir;
    dataDir = path.dirname(dataDir);
    console.warn(
      `FRESHBOS_DATA_DIR now names the data root. Using ${dataDir} (import cache: ${path.join(dataDir, "freshbooks")}). Update your .env.`,
    );
  }
  const importDir = path.join(dataDir, "freshbooks");
  const legacyLayout =
    !existsSync(importDir) &&
    (existsSync(path.join(dataDir, "raw")) || existsSync(path.join(dataDir, "files")));
  return {
    dataDir,
    importDir: legacyLayout ? dataDir : importDir,
    legacyDir: legacyDir ?? (legacyLayout ? dataDir : null),
  };
}

/** The new default location, unless only an older install's file exists at `legacyPath`. */
function preferExisting(defaultPath: string, legacyPath: string | null): string {
  if (
    !legacyPath ||
    legacyPath === defaultPath ||
    existsSync(defaultPath) ||
    !existsSync(legacyPath)
  )
    return defaultPath;
  console.warn(
    `Using ${legacyPath} (older location). Set it explicitly in .env to silence this warning.`,
  );
  return legacyPath;
}

/**
 * Reads and validates configuration from the environment (and `.env`). Throws with a clear message
 * listing every invalid variable. See `.env.example` for the full list.
 */
export async function getConfig(): Promise<AppConfig> {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const env = parsed.data;
  const { dataDir, importDir, legacyDir } = resolveDataDirs(env.FRESHBOS_DATA_DIR ?? env.DATA_DIR);
  // Older installs with FRESHBOS_DATA_DIR set kept the database inside it, and the token always
  // defaulted to ./data/freshbooks-token.json: keep using those files when only they exist.
  const databaseUrl =
    env.DATABASE_URL ??
    preferExisting(
      path.join(dataDir, "freshbos.sqlite"),
      legacyDir ? path.join(legacyDir, "freshbos.sqlite") : null,
    );
  const tokenPath = path.resolve(
    rootDir,
    env.FRESHBOOKS_TOKEN_PATH ??
      preferExisting(
        path.join(dataDir, "freshbooks-token.json"),
        path.resolve(rootDir, "./data/freshbooks-token.json"),
      ),
  );

  return {
    databaseUrl,
    dataDir,
    importDir,
    freshBooksClientId: env.FRESHBOOKS_CLIENT_ID,
    freshBooksClientSecret: env.FRESHBOOKS_CLIENT_SECRET,
    freshBooksRedirectUri: env.FRESHBOOKS_REDIRECT_URI,
    freshBooksAccountId: env.FRESHBOOKS_ACCOUNT_ID,
    freshBooksBusinessId: env.FRESHBOOKS_BUSINESS_ID,
    freshBooksBusinessUuid: env.FRESHBOOKS_BUSINESS_UUID,
    freshBooksAccessToken:
      env.FRESHBOOKS_ACCESS_TOKEN ?? (await readAccessTokenFromFile(tokenPath)),
    freshBooksTokenPath: tokenPath,
  };
}

/** The account id is optional here: export-freshbooks looks it up from the token's identity. */
export function requireFreshBooksConfig(config: AppConfig): asserts config is AppConfig & {
  freshBooksAccessToken: string;
} {
  if (!config.freshBooksAccessToken) {
    throw new Error(
      "Missing FreshBooks access token. Run `pnpm run freshbooks:auth-url`, then `pnpm run freshbooks:token --code=CODE`, or set FRESHBOOKS_ACCESS_TOKEN.",
    );
  }
}
