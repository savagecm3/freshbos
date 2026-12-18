/**
 * Receipt scanning: reads the merchant, date, total, tax and currency off a receipt image or PDF,
 * like FreshBooks' receipt scanning, so a new expense starts filled in.
 *
 * It uses the provider chosen in Settings → AI, with a model that can read images (decision models
 * like Clef only answer multiple-choice questions, so they can't read a total off a receipt):
 *
 *   - `cloudflare`: a Workers AI vision model through the Worker's `AI` binding (no key). PDFs are
 *     turned into text first with the binding's Markdown Conversion (`AI.toMarkdown`).
 *   - `openai`, `gemini`, `openrouter`: TanStack AI's `chat()` with the image or PDF attached and a
 *     structured output schema, using the API key from Settings → AI.
 *   - `typesafe` (Jev) is a decision model only, so scanning isn't available with it.
 *
 * Sending receipts to a provider is opt-in: `ai.receiptScanning` must be on (Settings → AI), and it
 * turns off again when the provider changes (src/server/settings-store.ts). With AI off, scanning
 * reports why and the caller carries on without it: nothing here ever blocks adding an expense.
 */
import { chat } from "@tanstack/ai";
import type { AnyTextAdapter, ContentPart } from "@tanstack/ai";
import { z } from "zod";
import type { DatabaseClient } from "../../db/client";
import { normalizeMoney, parseLocalizedAmount, sumMoney } from "../../shared/money";
import { readSettings } from "../settings-store";
import { AI_PROVIDERS, deciderConfigProblem, getAiBinding, isAiProviderId } from "./decider";
import type { AiProviderId, WorkersAiBinding } from "./decider";

/**
 * The default receipt model per provider (Settings → AI → "Receipt model" overrides it).
 * `@cf/meta/llama-4-scout-17b-16e-instruct` is a Cloudflare-hosted vision model with JSON mode and
 * zero data retention (developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/).
 */
export const RECEIPT_MODELS: Record<AiProviderId, string | null> = {
  cloudflare: "@cf/meta/llama-4-scout-17b-16e-instruct",
  typesafe: null,
  openai: "gpt-5.4-mini",
  gemini: "gemini-3.5-flash",
  openrouter: "openai/gpt-5.4-mini",
};

/** Media types a receipt can be read from. HEIC photos need converting to JPEG first. */
export const SCANNABLE_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** Larger files aren't sent to the model (base64 makes them a third bigger again). */
export const MAX_SCAN_BYTES = 8 * 1024 * 1024;

export type ReceiptScanConfig = { provider: AiProviderId; model: string; apiKey: string | null };

/** What was read off the receipt. Every field is null when the model couldn't read it. */
export type ReceiptFields = {
  vendor: string | null;
  /** YYYY-MM-DD */
  date: string | null;
  /** The total paid, tax included, as a 2-decimal string. */
  total: string | null;
  /** Total tax on the receipt, as a 2-decimal string. */
  tax: string | null;
  /** The tax's name on the receipt ("VAT", "GST", "Sales tax"), when printed. */
  taxName: string | null;
  /** ISO 4217 code, e.g. "USD". */
  currency: string | null;
};

export type ScanResult =
  | { scanned: true; fields: ReceiptFields; provider: AiProviderId; model: string }
  | { scanned: false; reason: string };

/** What was read off a vendor's bill (an invoice addressed to the business): a receipt's fields plus these. */
export type BillFields = ReceiptFields & {
  /** The vendor's invoice or bill number, when printed. */
  billNumber: string | null;
  /** YYYY-MM-DD the bill is due, when printed. */
  dueDate: string | null;
};

export type BillScanResult =
  | { scanned: true; fields: BillFields; provider: AiProviderId; model: string }
  | { scanned: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The receipt-scanning settings, and why scanning can't run (null when it can). */
export function resolveReceiptScanConfig(db: DatabaseClient): {
  config: ReceiptScanConfig | null;
  problem: string | null;
} {
  const settings = readSettings(db) as Record<string, unknown>;
  const ai = isRecord(settings.ai) ? settings.ai : {};
  const provider = str(ai.provider);
  if (!isAiProviderId(provider))
    return {
      config: null,
      problem: "AI is off. Choose a provider in Settings → AI to read receipts automatically.",
    };
  const model = str(ai.receiptModel) || RECEIPT_MODELS[provider];
  if (!model)
    return {
      config: null,
      problem: `${AI_PROVIDERS[provider].label} can't read images. Choose another provider in Settings → AI to scan receipts.`,
    };
  if (ai.receiptScanning !== true)
    return {
      config: null,
      problem: "Receipt scanning is off. Turn it on in Settings → AI.",
    };
  const config: ReceiptScanConfig = { provider, model, apiKey: str(ai.apiKey) || null };
  return { config, problem: deciderConfigProblem(config) };
}

// ---------------------------------------------------------------------------
// Reading the model's answer
// ---------------------------------------------------------------------------

const INSTRUCTIONS = [
  "You read receipts and invoices for a small business's expense tracking.",
  "Extract these fields from the receipt and answer with JSON only:",
  '- "vendor": the merchant or business that issued the receipt (its trading name, not the customer).',
  '- "date": the purchase date as YYYY-MM-DD.',
  '- "total": the final total paid, including tax and tip, as a number without currency symbols.',
  '- "tax": the total tax charged (sum of all tax lines) as a number, or null if none is shown.',
  '- "taxName": the tax label printed on the receipt (for example "VAT", "GST", "HST", "Sales tax"), or null.',
  '- "currency": the ISO 4217 currency code (for example "USD", "EUR", "CAD"), inferred from symbols and the address if it is not printed.',
  "Use null for anything you can't read. Never guess a total.",
].join("\n");

/** Bills are read with the same instructions, plus the bill number and due date. */
const BILL_INSTRUCTIONS = [
  "You read bills (invoices a vendor sent to a small business) for its accounts payable.",
  "Extract these fields from the bill and answer with JSON only:",
  '- "vendor": the business that issued the bill and is owed the money (not the customer it is addressed to).',
  '- "billNumber": the bill or invoice number printed on it, or null.',
  '- "date": the issue date as YYYY-MM-DD.',
  '- "dueDate": the payment due date as YYYY-MM-DD, or null if none is printed.',
  '- "total": the total amount due, including tax, as a number without currency symbols.',
  '- "tax": the total tax charged (sum of all tax lines) as a number, or null if none is shown.',
  '- "taxName": the tax label printed on the bill (for example "VAT", "GST", "HST", "Sales tax"), or null.',
  '- "currency": the ISO 4217 currency code (for example "USD", "EUR", "CAD"), inferred from symbols and the address if it is not printed.',
  "Use null for anything you can't read. Never guess a total.",
].join("\n");

/** JSON Schema for the answer (Workers AI JSON mode). */
const RECEIPT_JSON_SCHEMA = {
  type: "object",
  properties: {
    vendor: { type: ["string", "null"] },
    date: { type: ["string", "null"] },
    total: { type: ["number", "string", "null"] },
    tax: { type: ["number", "string", "null"] },
    taxName: { type: ["string", "null"] },
    currency: { type: ["string", "null"] },
  },
  required: ["vendor", "date", "total", "tax", "taxName", "currency"],
};

const BILL_JSON_SCHEMA = {
  type: "object",
  properties: {
    ...RECEIPT_JSON_SCHEMA.properties,
    billNumber: { type: ["string", "null"] },
    dueDate: { type: ["string", "null"] },
  },
  required: [...RECEIPT_JSON_SCHEMA.required, "billNumber", "dueDate"],
};

/** The same shape for TanStack AI's structured output. */
const ReceiptOutputSchema = z.object({
  vendor: z.string().nullable(),
  date: z.string().nullable(),
  total: z.number().nullable(),
  tax: z.number().nullable(),
  taxName: z.string().nullable(),
  currency: z.string().nullable(),
});

const BillOutputSchema = ReceiptOutputSchema.extend({
  billNumber: z.string().nullable(),
  dueDate: z.string().nullable(),
});

function amountOf(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const text = typeof value === "number" ? String(value) : str(value);
  const parsed =
    parseLocalizedAmount(text, "en-US") ??
    parseLocalizedAmount(text, "de-DE") ??
    parseLocalizedAmount(text, "fr-FR");
  if (parsed === null) return null;
  const n = Number(parsed);
  if (!Number.isFinite(n) || n < 0 || n >= 1e9) return null;
  return normalizeMoney(parsed);
}

function dateOf(value: unknown): string | null {
  const text = str(value);
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d)
    return null;
  if (y < 1990 || date.getTime() > Date.now() + 2 * 86_400_000) return null;
  return date.toISOString().slice(0, 10);
}

/** Cleans whatever the model answered into `ReceiptFields`: bad values become null, never errors. */
export function normalizeReceipt(raw: unknown): ReceiptFields {
  const r = isRecord(raw) ? raw : {};
  const vendor =
    str(r.vendor ?? r.merchant)
      .replaceAll(/\s+/g, " ")
      .slice(0, 200) || null;
  let total = amountOf(r.total ?? r.amount);
  const tax = amountOf(r.tax ?? r.taxAmount);
  const subtotal = amountOf(r.subtotal);
  if (total === null && subtotal !== null) total = sumMoney([subtotal, tax ?? "0"]);
  if (total !== null && Number(total) === 0) total = null;
  const currency = str(r.currency ?? r.currencyCode).toUpperCase();
  return {
    vendor,
    date: dateOf(r.date),
    total,
    // A tax larger than the total is a misread.
    tax: tax !== null && total !== null && Number(tax) >= Number(total) ? null : tax,
    taxName: str(r.taxName).slice(0, 100) || null,
    currency: /^[A-Z]{3}$/.test(currency) ? currency : null,
  };
}

/** A due date: a real date, within a few years either side of today (due dates are often ahead). */
function dueDateOf(value: unknown): string | null {
  const text = str(value);
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d)
    return null;
  if (y < 1990 || date.getTime() > Date.now() + 3 * 366 * 86_400_000) return null;
  return date.toISOString().slice(0, 10);
}

/** Cleans a bill reading: the receipt fields, a bill number and a due date not before the issue date. */
export function normalizeBill(raw: unknown): BillFields {
  const r = isRecord(raw) ? raw : {};
  const base = normalizeReceipt(r);
  const billNumber =
    str(r.billNumber ?? r.invoiceNumber ?? r.number)
      .replaceAll(/\s+/g, " ")
      .slice(0, 100) || null;
  let dueDate = dueDateOf(r.dueDate ?? r.due_date);
  if (dueDate && base.date && dueDate < base.date) dueDate = null;
  return { ...base, billNumber, dueDate };
}

/** Pulls the JSON object out of a model reply (plain JSON, a ```json block or prose around it). */
export function parseJsonReply(reply: unknown): unknown {
  if (isRecord(reply)) {
    if (isRecord(reply.response)) return reply.response;
    if (typeof reply.response === "string") return parseJsonReply(reply.response);
    const choices = reply.choices;
    if (Array.isArray(choices) && isRecord(choices[0]) && isRecord(choices[0].message))
      return parseJsonReply(choices[0].message.content);
    if (isRecord(reply.result)) return parseJsonReply(reply.result);
    return reply;
  }
  if (typeof reply !== "string") return null;
  const text = reply.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

type ReceiptFile = { bytes: Uint8Array; mediaType: string; filename?: string };

/** Text of a PDF through Workers AI Markdown Conversion. */
async function pdfText(binding: WorkersAiBinding, file: ReceiptFile): Promise<string> {
  if (typeof binding.toMarkdown !== "function")
    throw new Error("This Workers AI binding can't convert PDFs.");
  const out = await binding.toMarkdown({
    name: file.filename || "receipt.pdf",
    blob: new Blob([file.bytes as unknown as ArrayBuffer], { type: "application/pdf" }),
  });
  const result = Array.isArray(out) ? out[0] : out;
  const text = isRecord(result) ? str(result.data) : "";
  if (!text) throw new Error("No text could be read from this PDF.");
  return text.slice(0, 20_000);
}

/** What to read: a receipt (for an expense) or a vendor's bill. */
type DocumentKind = "receipt" | "bill";

const PROMPTS = {
  receipt: { instructions: INSTRUCTIONS, json: RECEIPT_JSON_SCHEMA, output: ReceiptOutputSchema },
  bill: { instructions: BILL_INSTRUCTIONS, json: BILL_JSON_SCHEMA, output: BillOutputSchema },
} as const;

async function readWithWorkersAi(
  binding: WorkersAiBinding,
  model: string,
  file: ReceiptFile,
  kind: DocumentKind = "receipt",
): Promise<unknown> {
  const { instructions, json } = PROMPTS[kind];
  const content =
    file.mediaType === "application/pdf"
      ? `${instructions}\n\n${kind === "bill" ? "Bill" : "Receipt"} text:\n${await pdfText(binding, file)}`
      : [
          { type: "text", text: instructions },
          {
            type: "image_url",
            image_url: { url: `data:${file.mediaType};base64,${toBase64(file.bytes)}` },
          },
        ];
  const reply = await binding.run(model, {
    messages: [{ role: "user", content }],
    response_format: { type: "json_schema", json_schema: json },
    temperature: 0,
    max_tokens: 400,
  });
  return parseJsonReply(reply);
}

async function textAdapter(cfg: ReceiptScanConfig): Promise<AnyTextAdapter> {
  const key = cfg.apiKey ?? "";
  switch (cfg.provider) {
    case "openai": {
      const { createOpenaiChat } = await import("@tanstack/ai-openai");
      return createOpenaiChat(cfg.model as never, key) as unknown as AnyTextAdapter;
    }
    case "gemini": {
      const { createGeminiChat } = await import("@tanstack/ai-gemini");
      return createGeminiChat(cfg.model as never, key) as unknown as AnyTextAdapter;
    }
    case "openrouter": {
      const { createOpenRouterText } = await import("@tanstack/ai-openrouter");
      return createOpenRouterText(cfg.model as never, key) as unknown as AnyTextAdapter;
    }
    default:
      throw new Error(`${AI_PROVIDERS[cfg.provider].label} can't read images.`);
  }
}

async function readWithTanstack(
  cfg: ReceiptScanConfig,
  file: ReceiptFile,
  kind: DocumentKind = "receipt",
): Promise<unknown> {
  const { instructions, output } = PROMPTS[kind];
  const source = { type: "data" as const, value: toBase64(file.bytes), mimeType: file.mediaType };
  const attachment: ContentPart =
    file.mediaType === "application/pdf" ? { type: "document", source } : { type: "image", source };
  return chat({
    adapter: await textAdapter(cfg),
    messages: [{ role: "user", content: [{ type: "text", text: instructions }, attachment] }],
    outputSchema: output,
  } as never);
}

/** Reads a receipt with the configured provider. Throws on provider errors. */
export async function readReceipt(
  cfg: ReceiptScanConfig,
  file: ReceiptFile,
): Promise<ReceiptFields> {
  if (cfg.provider === "cloudflare") {
    const binding = getAiBinding();
    if (!binding) throw new Error("This Worker has no AI binding.");
    return normalizeReceipt(await readWithWorkersAi(binding, cfg.model, file));
  }
  return normalizeReceipt(await readWithTanstack(cfg, file));
}

/** Why this file can't be scanned, or null when it can. */
export function fileScanProblem(file: { bytes: Uint8Array; mediaType: string }): string | null {
  if (file.mediaType === "image/heic" || file.mediaType === "image/heif")
    return "HEIC photos can't be read automatically. Export the photo as JPEG and upload it again.";
  if (!SCANNABLE_TYPES.has(file.mediaType)) return "Only PDF and image receipts can be read.";
  if (file.bytes.byteLength > MAX_SCAN_BYTES)
    return "This file is too large to read automatically (max 8 MB).";
  return null;
}

/**
 * Scans a receipt if receipt scanning is set up, else says why not. Never throws: a provider error
 * comes back as `{ scanned: false, reason }` so the expense can still be entered by hand.
 */
export async function scanReceipt(db: DatabaseClient, file: ReceiptFile): Promise<ScanResult> {
  const { config, problem } = resolveReceiptScanConfig(db);
  if (!config || problem) return { scanned: false, reason: problem ?? "Receipt scanning is off." };
  const fileProblem = fileScanProblem(file);
  if (fileProblem) return { scanned: false, reason: fileProblem };
  try {
    const fields = await readReceipt(config, file);
    return { scanned: true, fields, provider: config.provider, model: config.model };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/needs to be run remotely/i.test(message))
      return {
        scanned: false,
        reason:
          "Workers AI isn't available in local development. Restart `pnpm run dev` with FRESHBOS_REMOTE_BINDINGS=1, or choose a provider that uses an API key.",
      };
    return { scanned: false, reason: `The receipt couldn't be read: ${message.slice(0, 300)}` };
  }
}

/** Reads a vendor's bill with the configured provider. Throws on provider errors. */
export async function readBill(cfg: ReceiptScanConfig, file: ReceiptFile): Promise<BillFields> {
  if (cfg.provider === "cloudflare") {
    const binding = getAiBinding();
    if (!binding) throw new Error("This Worker has no AI binding.");
    return normalizeBill(await readWithWorkersAi(binding, cfg.model, file, "bill"));
  }
  return normalizeBill(await readWithTanstack(cfg, file, "bill"));
}

/**
 * Scans a vendor's bill (Bills → New Bill → Scan a bill). Same provider, model and opt-in as receipt
 * scanning (Settings → AI → Receipt scanning): a bill is sent to the provider only when receipts are.
 * Never throws, like `scanReceipt`.
 */
export async function scanBill(db: DatabaseClient, file: ReceiptFile): Promise<BillScanResult> {
  const { config, problem } = resolveReceiptScanConfig(db);
  if (!config || problem) return { scanned: false, reason: problem ?? "Receipt scanning is off." };
  const fileProblem = fileScanProblem(file);
  if (fileProblem) return { scanned: false, reason: fileProblem.replace("receipts", "bills") };
  try {
    const fields = await readBill(config, file);
    return { scanned: true, fields, provider: config.provider, model: config.model };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/needs to be run remotely/i.test(message))
      return {
        scanned: false,
        reason:
          "Workers AI isn't available in local development. Restart `pnpm run dev` with FRESHBOS_REMOTE_BINDINGS=1, or choose a provider that uses an API key.",
      };
    return { scanned: false, reason: `The bill couldn't be read: ${message.slice(0, 300)}` };
  }
}
