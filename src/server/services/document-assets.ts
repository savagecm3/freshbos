/**
 * What documents and document emails need from outside the database: the logo bytes (R2) for the
 * binary PDF, and the base URL of the client portal for "View and pay online" links in emails.
 *
 * Configured once per Durable Object (createServices), like the email runtime. The request origin
 * is remembered per request (executeOp) for installs that haven't set APP_URL yet.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { files } from "../../db/schema";
import type { RuntimeEnv } from "../app-context";
import type { FileStorage } from "../file-storage";
import { getStripeStatus } from "../ops/public-shared";
import { readSettings } from "../settings-store";
import { getOrCreatePublicToken } from "./auth-store";
import type { SqlLike } from "./auth-store";
import { pdfImageFrom } from "./pdf-image";
import type { PdfImage } from "./pdf-image";

let runtimeEnv: RuntimeEnv | null = null;
let storage: FileStorage | null = null;
let sqlite: SqlLike | null = null;
let appUrl: string | null = null;
let requestOrigin: string | null = null;

export function configureDocumentAssets(opts: {
  storage: FileStorage | null;
  sqlite: SqlLike | null;
  appUrl: string | null | undefined;
  env?: RuntimeEnv | null;
}) {
  runtimeEnv = opts.env ?? null;
  storage = opts.storage;
  sqlite = opts.sqlite;
  appUrl = opts.appUrl?.trim() ? opts.appUrl.trim().replace(/\/+$/, "") : null;
  requestOrigin = null;
}

/** The file storage (R2) documents read images from, when configured. */
export function documentStorage(): FileStorage | null {
  return storage;
}

/** The origin of the current request (used when APP_URL isn't configured). */
export function rememberRequestOrigin(url: string | null | undefined) {
  if (!url) return;
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") requestOrigin = u.origin;
  } catch {
    // ignore
  }
}

/** Base URL for links people open in a browser, or null when it isn't known. */
export function documentBaseUrl(): string | null {
  return appUrl ?? requestOrigin;
}

/** The client-portal URL of an invoice or estimate (creating its share token), or null without a base URL. */
export function portalUrlFor(kind: "invoice" | "estimate", sourceId: string): string | null {
  const base = documentBaseUrl();
  if (!base || !sqlite) return null;
  const token = getOrCreatePublicToken(sqlite, kind, sourceId);
  return `${base}/view/${kind}/${token}`;
}

/** The client account (portal) sign-in page, or null without a base URL. */
export function clientAccountUrl(): string | null {
  const base = documentBaseUrl();
  return base ? `${base}/portal` : null;
}

/** True when clients can pay online ("Pay now"): Stripe is on and both secrets are set. */
export function onlinePaymentReady(db: DatabaseClient): boolean {
  if (!runtimeEnv) return false;
  try {
    return getStripeStatus({ db, env: runtimeEnv }).ready;
  } catch {
    return false;
  }
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The business logo for the binary PDF: PNG or JPEG, only when Settings → Brand → Show Logo is on.
 * Null when there is none, it can't be read, or it's another format.
 */
export async function loadDocumentLogo(
  db: DatabaseClient,
  from: FileStorage | null = storage,
): Promise<PdfImage | null> {
  if (!from) return null;
  const settings = readSettings(db) as Record<string, Record<string, unknown> | undefined>;
  if (settings.brand?.showLogo === false) return null;
  const logoId = String(settings.business?.logoFileSourceId ?? "").trim();
  if (!logoId) return null;
  const row = db.select().from(files).where(eq(files.sourceId, logoId)).get();
  if (!row?.localPath) return null;
  try {
    const obj = await from.get(row.localPath);
    if (!obj) return null;
    return await pdfImageFrom(await readAll(obj.body));
  } catch {
    return null;
  }
}
