/**
 * Request/response helpers for the domain API routes (src/routes/api/**). Route-side only: the ops
 * never see a Request. Nothing here touches the database.
 */
import type { z } from "zod";
import { fileResponseHeaders, MAX_UPLOAD_BYTES } from "../file-storage";
import { ApiError, opResponse, UPLOAD_BODY_LIMIT } from "../rpc";
import { StatementInput } from "./domain-banking";
import { TOO_LARGE_ERROR, UploadInput } from "./domain-files";
import type { DocumentResult } from "./domain-reporting";
import type { OpResult } from "./types";

/** A query parameter: undefined when absent (an empty value stays ""). */
export function query(request: Request, name: string): string | undefined {
  return new URL(request.url).searchParams.get(name) ?? undefined;
}

/** A query parameter, with "" treated as absent. */
export function queryValue(request: Request, ...names: string[]): string | undefined {
  const params = new URL(request.url).searchParams;
  for (const name of names) {
    const v = params.get(name);
    if (v !== null && v !== "") return v;
  }
  return undefined;
}

/** `?x=true` / `?x=1`. */
export function queryFlag(request: Request, name: string): boolean {
  const v = query(request, name);
  return v === "true" || v === "1";
}

/** A non-negative integer query param (limit/offset); anything else means "not set". */
export function queryInt(request: Request, name: string): number | undefined {
  const v = query(request, name);
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** `?format=pdf`, `?download=1|true` or `Accept: application/pdf` ask for a PDF instead of printable HTML. */
export function wantsBinaryPdf(request: Request): boolean {
  const fmt = (query(request, "format") ?? "").toLowerCase();
  const dl = (query(request, "download") ?? "").toLowerCase();
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  return fmt === "pdf" || dl === "1" || dl === "true" || accept.includes("application/pdf");
}

/** PDF download or printable HTML (with the document CSP); errors as JSON. */
export function documentResponse(result: OpResult<DocumentResult>): Response {
  if (!result.ok) return opResponse(result);
  const doc = result.data;
  if (doc.kind === "pdf") {
    return new Response(doc.bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(doc.bytes.byteLength),
        "Content-Disposition": `attachment; filename="${doc.filename.replaceAll(/[^a-zA-Z0-9._-]/g, "_")}"`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  return new Response(doc.html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=UTF-8", "Content-Security-Policy": doc.csp },
  });
}

/** A stored file, served with safe headers (attachment unless inline-safe, nosniff, sandbox CSP). */
export function fileResponse(
  result: OpResult<{ bytes: Uint8Array; mediaType: string; filename: string }>,
): Response {
  if (!result.ok) return opResponse(result);
  const { bytes, mediaType, filename } = result.data;
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: fileResponseHeaders(mediaType, filename, bytes.byteLength),
  });
}

/** Reads the raw body, refusing more than `maxBytes` (declared or actual) with a 413 and `tooLarge`. */
export async function readBodyBytes(
  request: Request,
  maxBytes: number,
  tooLarge = "Request body is too large",
): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? "0") > maxBytes)
    throw new ApiError(413, tooLarge);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ApiError(413, tooLarge);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function isMultipart(request: Request): boolean {
  return (request.headers.get("content-type") ?? "").toLowerCase().includes("multipart/form-data");
}

/** Parses a multipart body that was already read with `readBodyBytes`. */
export async function parseMultipart(request: Request, bytes: Uint8Array): Promise<FormData> {
  try {
    return await new Response(bytes as unknown as BodyInit, {
      headers: { "Content-Type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    throw new ApiError(400, "Invalid multipart form data");
  }
}

/** Parses a JSON object body that was already read with `readBodyBytes` (empty → {}). */
export function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "Request body must be valid JSON");
  }
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

/** Decodes standard or URL-safe base64; invalid input decodes to an empty array. */
export function decodeBase64(value: string): Uint8Array {
  const clean = value.replaceAll(/\s+/g, "").replaceAll("-", "+").replaceAll("_", "/");
  try {
    const bin = atob(clean + "=".repeat((4 - (clean.length % 4)) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array();
  }
}

/** A string form/JSON field, or undefined. */
export function field(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A non-empty string-ish value, or undefined. */
export function textOf(value: unknown): string | undefined {
  return value === undefined || value === null || value === "" ? undefined : String(value);
}

// ---------------------------------------------------------------------------
// Body readers for the upload-style endpoints (multipart form or JSON)
// ---------------------------------------------------------------------------

/**
 * POST /api/files/upload: a multipart form (`file` or `receipt`, plus entityType / entitySourceId /
 * expenseSourceId / relation) or JSON (`filename` + `base64` or `dataUrl`). The op sniffs and checks
 * the bytes.
 */
export async function readUpload(request: Request): Promise<z.infer<typeof UploadInput>> {
  const raw = await readBodyBytes(request, UPLOAD_BODY_LIMIT, TOO_LARGE_ERROR);
  let filename = "upload";
  let bytes: Uint8Array = new Uint8Array();
  let entityType = "expense";
  let entitySourceId: string | null = null;
  let relation = "receipt";

  if (isMultipart(request)) {
    const form = await parseMultipart(request, raw);
    const uploaded = form.get("file") ?? form.get("receipt");
    if (uploaded && typeof uploaded === "object") {
      if (uploaded.size > MAX_UPLOAD_BYTES) throw new ApiError(413, TOO_LARGE_ERROR);
      filename = uploaded.name || filename;
      bytes = new Uint8Array(await uploaded.arrayBuffer());
    }
    entityType = textOf(field(form.get("entityType"))) ?? entityType;
    entitySourceId =
      textOf(field(form.get("entitySourceId")) ?? field(form.get("expenseSourceId"))) ?? null;
    relation = textOf(field(form.get("relation"))) ?? relation;
  } else {
    const body = parseJsonObject(raw);
    filename = field(body.filename) ?? filename;
    entityType = field(body.entityType) ?? entityType;
    entitySourceId = field(body.entitySourceId) ?? field(body.expenseSourceId) ?? null;
    relation = field(body.relation) ?? relation;
    const dataUrl = field(body.dataUrl);
    const base64 =
      field(body.base64) ?? (dataUrl ? dataUrl.replace(/^data:[^;]+;base64,/, "") : "");
    if (base64) bytes = decodeBase64(base64);
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new ApiError(413, TOO_LARGE_ERROR);
  return UploadInput.parse({
    filename: filename.slice(0, 500),
    bytes,
    entityType: entityType.slice(0, 40),
    entitySourceId,
    relation: relation.slice(0, 100),
  });
}

/**
 * POST /api/banking/parse-preview and /import-statement: a multipart form (`file` or `statement`, or
 * `content`) or JSON (`content`, `csv`, `ofx` or `base64`), plus the statement options.
 */
export async function readStatement(request: Request): Promise<StatementInput> {
  const raw = await readBodyBytes(request, UPLOAD_BODY_LIMIT, "File is too large");
  let input: StatementInput;
  if (isMultipart(request)) {
    const form = await parseMultipart(request, raw);
    const uploaded = form.get("file") ?? form.get("statement");
    let content = field(form.get("content")) ?? "";
    let filename = field(form.get("filename"));
    if (uploaded && typeof uploaded === "object") {
      filename = uploaded.name || filename;
      content = await uploaded.text();
    }
    const auto = form.get("autoConvertExpenses");
    input = {
      content,
      filename,
      format: field(form.get("format")),
      bankConnectionSourceId: field(form.get("bankConnectionSourceId")),
      institutionName: field(form.get("institutionName")),
      accountName: field(form.get("accountName")),
      defaultCurrency: field(form.get("defaultCurrency")),
      autoConvertExpenses: auto !== null ? auto !== "false" && auto !== "0" : true,
    };
  } else {
    const body = parseJsonObject(raw);
    let content = field(body.content) ?? "";
    if (!content) content = field(body.csv) ?? "";
    if (!content) content = field(body.ofx) ?? "";
    if (!content && typeof body.base64 === "string")
      content = new TextDecoder().decode(decodeBase64(body.base64));
    input = {
      content,
      filename: textOf(body.filename),
      format: textOf(body.format),
      bankConnectionSourceId: textOf(body.bankConnectionSourceId ?? body.connectionSourceId),
      institutionName: textOf(body.institutionName),
      accountName: textOf(body.accountName),
      defaultCurrency: textOf(body.defaultCurrency ?? body.currencyCode),
      autoConvertExpenses:
        body.autoConvertExpenses !== undefined ? Boolean(body.autoConvertExpenses) : true,
    };
  }
  const parsed = StatementInput.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(
      400,
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid input",
    );
  }
  return parsed.data;
}
