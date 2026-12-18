import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  businessSettings,
  clients,
  creditNotes,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  payments,
  taxes,
} from "../../db/schema";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import { countryDisplayName } from "../../shared/countries";
import {
  documentBrandFrom,
  documentFontStack,
  resolveDocumentStyle,
} from "../../shared/document-style";
import type { DocumentFont, DocumentTemplate } from "../../shared/document-style";
import { taxLabel, taxRegistrationNumbers } from "../../shared/document-style";
import { getBusinessProfile, readSettings } from "../settings-store";
import type { PdfImage } from "./pdf-image";
import { richTextBlocks, sanitizeRichText } from "../../shared/rich-text";
import { EmbeddedFontUse, embeddedFont, embeddedFontCanDraw, embeddedGlyphWidth } from "./pdf-font";
import { documentTranslator, resolveDocumentLocale } from "../../shared/document-i18n";
import type { DocumentStringKey, Translate } from "../../shared/document-i18n";
import { formatMinor } from "../../shared/money";
import type { InstallmentStatus } from "../../shared/payment-schedule";
import { invoiceSchedule } from "../repositories/payment-schedule";

/** Escape a value for HTML text and attribute contexts. Every interpolated value must go through this. */
export function esc(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function num(value: unknown): number {
  if (
    typeof value === "object" &&
    value !== null &&
    "amount" in (value as Record<string, unknown>)
  ) {
    const inner = Number((value as Record<string, unknown>).amount);
    return Number.isFinite(inner) ? inner : 0;
  }
  const n = typeof value === "string" ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Locale used to format numbers and dates in documents. Set from the business settings at the start of
 * every render (renders are synchronous, so this can't leak between requests).
 */
let DOC_LOCALE = EMPTY_BUSINESS_PROFILE.locale;
let DOC_CURRENCY = EMPTY_BUSINESS_PROFILE.currency;
/** Language of the document's words (the client's language; see shared/document-i18n.ts). Set per render like DOC_LOCALE. */
let DOC_LANG = "en";
let T: Translate = documentTranslator("en");

/**
 * Switch the render to the client's language: labels in that language, and dates and numbers in its
 * locale. Call right after getSenderInfo (which resets both to the business's).
 */
function applyClientLanguage(
  sender: { locale: string },
  client: { language?: string | null; pCountry?: string | null } | null | undefined,
) {
  const resolved = resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: sender.locale,
  });
  DOC_LOCALE = resolved.locale;
  DOC_LANG = resolved.language;
  T = documentTranslator(resolved.language);
}

/** A label for the binary PDF's small capitals headings, upper-cased for the document's language. */
function upper(key: DocumentStringKey, vars?: Record<string, string | number>): string {
  return T(key, vars).toLocaleUpperCase(DOC_LOCALE);
}

function fmtMoney(amount: unknown, currency = DOC_CURRENCY): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(DOC_LOCALE, {
      style: "currency",
      currency: currency || DOC_CURRENCY,
    }).format(n);
  } catch {
    return `${n < 0 ? "-" : ""}${Math.abs(n).toFixed(2)} ${currency}`;
  }
}

function fmtDate(dateStr: string | null | undefined): string {
  if (!dateStr) return "—";
  const clean = dateStr.slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!m) return clean;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  try {
    return new Intl.DateTimeFormat(DOC_LOCALE, {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(d);
  } catch {
    return clean;
  }
}

function rawSetting(raw: unknown, key: string): string {
  if (raw && typeof raw === "object" && key in (raw as Record<string, unknown>)) {
    const v = (raw as Record<string, unknown>)[key];
    return typeof v === "string" ? v : "";
  }
  return "";
}

/**
 * Sender identity for documents, read only from business settings. Missing fields stay blank:
 * never fall back to sample or personal data.
 */
function getSenderInfo(db: DatabaseClient) {
  const bs = db.select().from(businessSettings).get();
  const raw = bs?.rawJson;
  // The business profile reads Settings → Business (raw_json.settings.business), where setup saves the locale.
  const profile = getBusinessProfile(db);
  const locale = profile.locale || rawSetting(raw, "locale") || EMPTY_BUSINESS_PROFILE.locale;
  const currency =
    bs?.baseCurrency ||
    profile.currency ||
    rawSetting(raw, "currency") ||
    EMPTY_BUSINESS_PROFILE.currency;
  const timezone =
    profile.timezone || rawSetting(raw, "timezone") || EMPTY_BUSINESS_PROFILE.timezone;
  DOC_LOCALE = locale;
  DOC_CURRENCY = currency;
  applyClientLanguage({ locale }, null);
  // Settings → Brand Appearance (template, accent, font, show logo) and Settings → Tax (show tax number).
  const brand = documentBrandFrom(readSettings(db));
  return {
    brand,
    companyName: bs?.companyName || "",
    ownerName: bs?.ownerName || "",
    street: bs?.street || "",
    street2: bs?.street2 || "",
    city: bs?.city || "",
    province: bs?.province || "",
    postalCode: bs?.postalCode || "",
    // Documents print the country's name ("Canada"), not its code.
    country: countryDisplayName(bs?.country, locale),
    phone: bs?.phone || "",
    email: bs?.email || "",
    taxName: bs?.taxName || "",
    taxNumber: brand.showTaxNumber ? bs?.taxNumber || "" : "",
    /** Registration numbers of the user's taxes, by name, printed beside each tax (FreshBooks). */
    taxNumbers: taxRegistrationNumbers(
      db.select({ name: taxes.name, number: taxes.number }).from(taxes).all(),
      brand.showTaxNumber,
    ),
    primaryColor: brand.accentColor,
    font: brand.font as DocumentFont,
    template: brand.template as DocumentTemplate,
    logoFileSourceId: brand.showLogo ? bs?.logoFileSourceId || "" : "",
    /** The decoded logo for the binary PDF (see loadDocumentLogo), when the caller loaded it. */
    logoImage: null as PdfImage | null,
    locale,
    currency,
    timezone,
  };
}

type SenderInfo = ReturnType<typeof getSenderInfo>;

/** The sender with the document's own style (accent colour and font chosen in the editor) over the business default. */
function withDocumentAccent(sender: SenderInfo, rawJson: unknown): SenderInfo {
  const style = resolveDocumentStyle(rawJson, sender.brand);
  return {
    ...sender,
    primaryColor: style.accentColor,
    font: style.fontFamily,
    template: style.templateStyle,
  };
}

/** The sender with the decoded logo, when Show Logo is on and a logo is configured. */
function withLogo(sender: SenderInfo, options: PdfOptions): SenderInfo {
  return sender.logoFileSourceId && options.logo ? { ...sender, logoImage: options.logo } : sender;
}

/** Options for the binary PDF generators. */
export type PdfOptions = {
  /** The business logo (loadDocumentLogo). Without it the PDF shows the company monogram. */
  logo?: PdfImage | null;
  /** Images of a proposal's sections by file id (loadProposalImages). Missing ones show their alt text. */
  proposalImages?: Map<string, PdfImage> | null;
};

/** Sum of decimal amounts in whole cents (no float drift). */
function sumCents(values: number[]): number {
  return values.reduce((acc, v) => acc + Math.round(v * 100), 0) / 100;
}

/** A unit price: like fmtMoney, but keeps up to 4 decimals (0.333 stays 0.333, as stored). */
function fmtRate(amount: unknown, currency = DOC_CURRENCY): string {
  const n = num(amount);
  try {
    return new Intl.NumberFormat(DOC_LOCALE, {
      style: "currency",
      currency: currency || DOC_CURRENCY,
      maximumFractionDigits: 4,
    }).format(n);
  } catch {
    return fmtMoney(n, currency);
  }
}

/** URL of the configured logo (served by the files API), or "" when none is configured. */
function logoUrl(sender: SenderInfo): string {
  return sender.logoFileSourceId
    ? `/api/files/${encodeURIComponent(sender.logoFileSourceId)}/content`
    : "";
}

function senderCityLine(sender: SenderInfo): string {
  const cityProv = [sender.city, sender.province].filter(Boolean).join(", ");
  return [cityProv, sender.postalCode].filter(Boolean).join(" ");
}

function senderBlockHtml(sender: SenderInfo): string {
  const logo = logoUrl(sender);
  const cityLine = senderCityLine(sender);
  return `
    <div class="top-row">
      <div class="logo-wrap">
        ${logo ? `<img src="${esc(logo)}" alt="${esc(sender.companyName)}" />` : ""}
      </div>
      <div class="sender-info">
        ${sender.companyName ? `<div class="company-name">${esc(sender.companyName)}</div>` : ""}
        ${sender.ownerName ? `<div>${esc(sender.ownerName)}</div>` : ""}
        ${sender.street ? `<div>${esc(sender.street)}</div>` : ""}
        ${sender.street2 ? `<div>${esc(sender.street2)}</div>` : ""}
        ${cityLine ? `<div>${esc(cityLine)}</div>` : ""}
        ${sender.country ? `<div>${esc(sender.country)}</div>` : ""}
        ${sender.phone ? `<div>${esc(sender.phone)}</div>` : ""}
        ${sender.email ? `<div>${esc(sender.email)}</div>` : ""}
        ${sender.taxNumber ? `<div>${esc(sender.taxName || T("tax"))} #${esc(sender.taxNumber)}</div>` : ""}
      </div>
    </div>`;
}

type TaxedLine = {
  taxName1?: string | null;
  taxRate1?: number;
  taxAmount1: number;
  taxName2?: string | null;
  taxRate2?: number;
  taxAmount2: number;
};

/**
 * Group line taxes by name and rate so each tax gets its own labelled total row, with the tax's
 * registration number when it has one (`numbers`, by tax name).
 */
function taxGroups(
  lines: TaxedLine[],
  numbers: Record<string, string> = {},
): Array<{ label: string; amount: number }> {
  const map = new Map<string, { label: string; amount: number }>();
  const add = (name: string | null | undefined, rate: number | undefined, amount: number) => {
    if (!amount) return;
    const label = name ? taxLabel(name, rate, numbers[name.trim()]) : taxLabel(T("tax"), rate);
    const cur = map.get(label) ?? { label, amount: 0 };
    cur.amount = Math.round((cur.amount + amount) * 100) / 100;
    map.set(label, cur);
  };
  for (const l of lines) {
    add(l.taxName1, l.taxRate1, l.taxAmount1);
    add(l.taxName2, l.taxRate2, l.taxAmount2);
  }
  return Array.from(map.values());
}

function taxRowsHtml(
  lines: TaxedLine[],
  currency: string,
  numbers: Record<string, string> = {},
): string {
  return taxGroups(lines, numbers)
    .map(
      (t) => `<tr>
                <td class="label">${esc(t.label)}</td>
                <td class="val">${esc(fmtMoney(t.amount, currency))}</td>
              </tr>`,
    )
    .join("");
}

/**
 * The client's tax ID line ("VAT: GB123456789"): the document's own copy first, then the client's.
 * FreshBooks prints it under the client's address.
 */
function clientTaxIdLine(
  doc: { vatName?: string | null; vatNumber?: string | null },
  client?: { vatName?: string | null; vatNumber?: string | null },
): string {
  const number = doc.vatNumber?.trim() || client?.vatNumber?.trim() || "";
  if (!number) return "";
  const name = (doc.vatNumber?.trim() ? doc.vatName : client?.vatName)?.trim() || "VAT";
  return `${name}: ${number}`;
}

/** Find a document by source id, falling back to its document number. Never returns an unrelated row. */
/** Tax percent of a raw (JSON) line: explicit taxPercentN/taxRateN first, then the FreshBooks taxAmountN percent. */
function rawLineTaxPercent(l: Record<string, unknown>, slot: 1 | 2): number {
  return num(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

function findInvoice(db: DatabaseClient, id: string) {
  return (
    db.select().from(invoices).where(eq(invoices.sourceId, id)).get() ??
    db.select().from(invoices).where(eq(invoices.invoiceNumber, id)).get() ??
    null
  );
}

function findEstimate(db: DatabaseClient, id: string) {
  return (
    db.select().from(estimates).where(eq(estimates.sourceId, id)).get() ??
    db.select().from(estimates).where(eq(estimates.estimateNumber, id)).get() ??
    null
  );
}

function findClient(db: DatabaseClient, id: string) {
  return db.select().from(clients).where(eq(clients.sourceId, id)).get() ?? null;
}

/**
 * The only script allowed in document pages (by hash, via the CSP below). It wires the print button and
 * auto-print, so no inline event handlers are needed and injected markup can't run script.
 */
const DOC_SCRIPT =
  'document.addEventListener("DOMContentLoaded",function(){var b=document.getElementById("print-btn");if(b)b.addEventListener("click",function(){window.print()});if(document.body.getAttribute("data-autoprint")==="1"){setTimeout(function(){window.print()},150)}});';
const DOC_SCRIPT_HASH = "sha256-xoKw2+jNhhye1T8XhxToaGF69Rq6lFUO1Svk8wm9CLc=";
export const DOCUMENT_CSP = `default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline'; script-src '${DOC_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;

function buildPaperDocumentHtml(opts: {
  title: string;
  accentColor: string;
  font?: DocumentFont;
  template?: DocumentTemplate;
  autoPrint?: boolean;
  downloadUrl?: string;
  bodyHtml: string;
}): string {
  const { title, accentColor, autoPrint, downloadUrl, bodyHtml } = opts;
  const fontStack =
    opts.font && opts.font !== "sans"
      ? documentFontStack(opts.font)
      : `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
  const dlHref = downloadUrl || "?download=1";
  return `<!DOCTYPE html>
<html lang="${esc(DOC_LANG)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${esc(DOCUMENT_CSP)}" />
  <title>${esc(title)}</title>
  <style>
    :root {
      --accent: ${esc(accentColor || "#334155")};
      --ink: #1e293b;
      --muted: #64748b;
      --border: #e2e8f0;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      background: #f1f5f9;
      color: var(--ink);
      font-family: ${fontStack};
      font-size: 13px;
      line-height: 1.5;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-toolbar {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      max-width: 820px;
      margin: 0 auto 16px auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 16px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
    }
    .print-toolbar .doc-label {
      font-weight: 700;
      font-size: 14px;
      color: var(--ink);
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .print-btn {
      background: var(--accent);
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 8px 16px;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .print-btn.secondary {
      background: #0f172a;
    }
    .print-btn:hover { opacity: 0.92; }
    .paper {
      max-width: 820px;
      margin: 0 auto;
      background: #ffffff;
      border-radius: 4px;
      box-shadow: 0 4px 20px rgba(15, 23, 42, 0.08);
      padding: 48px 52px;
    }
    .top-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 24px;
      margin-bottom: 36px;
    }
    .logo-wrap img {
      max-height: 76px;
      max-width: 240px;
      object-fit: contain;
      display: block;
    }
    .sender-info {
      text-align: right;
      color: #334155;
      font-size: 12.5px;
      line-height: 1.45;
    }
    .sender-info .company-name {
      font-weight: 700;
      font-size: 15px;
      color: var(--ink);
      margin-bottom: 2px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1.4fr 1fr 1fr 1.2fr;
      gap: 20px;
      margin-bottom: 28px;
      align-items: start;
    }
    .meta-label {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 4px;
    }
    .meta-value {
      font-size: 13px;
      color: var(--ink);
      font-weight: 500;
    }
    .meta-sub {
      margin-top: 12px;
    }
    .amount-due-box {
      text-align: right;
    }
    .amount-due-box .big-amount {
      font-size: 26px;
      font-weight: 800;
      color: var(--ink);
      letter-spacing: -0.02em;
    }
    .accent-rule {
      border: 0;
      border-top: 3px solid var(--accent);
      margin: 8px 0 0 0;
    }
    table.line-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 24px;
    }
    table.line-table thead th {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 12px 8px;
      text-align: left;
      border-bottom: 1px solid var(--border);
    }
    table.line-table thead th.num,
    table.line-table tbody td.num {
      text-align: right;
      white-space: nowrap;
    }
    table.line-table tbody td {
      padding: 14px 8px;
      border-bottom: 1px solid #f1f5f9;
      vertical-align: top;
    }
    .line-name {
      font-weight: 600;
      color: var(--ink);
    }
    .line-desc {
      color: #475569;
      white-space: pre-wrap;
      margin-top: 2px;
    }
    .totals-wrap {
      display: flex;
      justify-content: flex-end;
      margin-top: 12px;
      margin-bottom: 36px;
    }
    .totals-table {
      width: 320px;
      border-collapse: collapse;
    }
    .totals-table td {
      padding: 6px 8px;
      font-size: 13px;
    }
    .totals-table td.label {
      text-align: right;
      color: #475569;
    }
    .totals-table td.val {
      text-align: right;
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
    }
    .totals-table tr.total-row td {
      border-top: 1px solid var(--border);
      padding-top: 10px;
      font-weight: 700;
    }
    .totals-table tr.amount-due-row td {
      border-top: 1px solid var(--ink);
      border-bottom: 3px double var(--ink);
      padding-top: 10px;
      padding-bottom: 10px;
      font-size: 15px;
      font-weight: 800;
      color: var(--ink);
    }
    .footer-section {
      margin-top: 28px;
      page-break-inside: avoid;
    }
    .footer-heading {
      color: var(--accent);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 6px;
    }
    .footer-text {
      color: #334155;
      white-space: pre-wrap;
      font-size: 12.5px;
    }
    /* Proposal sections: sanitised rich text (src/shared/rich-text.ts). */
    .rich-text { white-space: normal; line-height: 1.6; }
    .rich-text p, .rich-text ul, .rich-text ol, .rich-text blockquote { margin: 0 0 8px; }
    .rich-text h2, .rich-text h3 { color: var(--ink); margin: 12px 0 6px; font-size: 14px; }
    .rich-text h3 { font-size: 13px; }
    .rich-text blockquote { border-left: 3px solid var(--accent); padding-left: 10px; color: var(--muted); }
    .rich-text img { display: block; max-width: 100%; height: auto; margin: 8px 0; }
    .rich-text a { color: var(--accent); }
    /* Classic: a framed letterhead with a thin accent rule; Simple: no accent fills, ink headings. */
    .tpl-classic .paper { border-top: 6px solid var(--accent); }
    .tpl-classic .accent-rule { border-top-width: 1px; }
    .tpl-classic .meta-label, .tpl-classic table.line-table thead th, .tpl-classic .footer-heading { letter-spacing: 0.08em; }
    .tpl-classic .sender-info .company-name { color: var(--accent); }
    .tpl-simple .accent-rule { border-top: 1px solid var(--border); }
    .tpl-simple .meta-label, .tpl-simple table.line-table thead th, .tpl-simple .footer-heading { color: var(--muted); }
    @media print {
      body {
        background: #ffffff;
        padding: 0;
      }
      .no-print {
        display: none !important;
      }
      .paper {
        box-shadow: none;
        padding: 20px;
        max-width: 100%;
      }
    }
  </style>
</head>
<body class="tpl-${esc(opts.template ?? "modern")}" data-autoprint="${autoPrint ? "1" : "0"}">
  <div class="print-toolbar no-print">
    <span class="doc-label">${esc(title)}</span>
    <div class="toolbar-actions">
      <a class="print-btn secondary" href="${esc(dlHref)}" download>⬇ ${esc(T("downloadPdf"))}</a>
      <button class="print-btn" id="print-btn" type="button">🖨 ${esc(T("print"))}</button>
    </div>
  </div>
  <div class="paper">
    ${bodyHtml}
  </div>
  <script>${DOC_SCRIPT}</script>
</body>
</html>`;
}

export function renderInvoicePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), inv.rawJson);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumCents(lines.map((l) => l.amount));
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumCents(lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const clientStreet = inv.street || client?.pStreet || "";
  const clientStreet2 = inv.street2 || client?.pStreet2 || "";
  const clientCityLine = [
    inv.city || client?.pCity,
    inv.province || client?.pProvince,
    inv.code || client?.pCode,
  ]
    .filter(Boolean)
    .join(", ");
  const clientCountry = countryDisplayName(inv.country || client?.pCountry || "", DOC_LOCALE);
  const clientTaxId = clientTaxIdLine(inv, client);

  const invPayments = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.invoiceSourceId, effectiveSourceId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all();

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(T("billedTo"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${clientStreet ? `<div>${esc(clientStreet)}</div>` : ""}
          ${clientStreet2 ? `<div>${esc(clientStreet2)}</div>` : ""}
          ${clientCityLine ? `<div>${esc(clientCityLine)}</div>` : ""}
          ${clientCountry ? `<div>${esc(clientCountry)}</div>` : ""}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(T("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(inv.createDate))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(T("dueDate"))}</div>
          <div class="meta-value">${esc(fmtDate(inv.dueDate || inv.createDate))}</div>
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(T("invoiceNumber"))}</div>
        <div class="meta-value">${esc(inv.invoiceNumber || inv.sourceId)}</div>
        ${
          inv.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(T("poNumber"))}</div><div class="meta-value">${esc(inv.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(T("amountDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(outstandingAmount, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(T("description"))}</th>
          <th class="num" style="width: 16%;">${esc(T("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(T("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(T("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(l.qty)}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(T("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(T("discount"))}${inv.discountValue && Number(inv.discountValue) > 0 ? ` (${esc(inv.discountValue)}%)` : ""}</td>
                <td class="val">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="total-row">
          <td class="label">${esc(T("total"))}</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        ${(() => {
          const d = depositOf(rawObj, totalAmount);
          return d
            ? `<tr>
                <td class="label">${esc(depositLabel(d))}</td>
                <td class="val">${esc(fmtMoney(d.amount, currency))}</td>
              </tr>`
            : "";
        })()}
        <tr>
          <td class="label">${esc(T("amountPaid"))}</td>
          <td class="val">${esc(fmtMoney(paidAmount, currency))}</td>
        </tr>
        <tr class="amount-due-row">
          <td class="label">${esc(T("amountDue"))} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(outstandingAmount, currency))}</td>
        </tr>
      </table>
    </div>

    ${(() => {
      const rows = scheduleTextLines(db, inv, currency);
      return rows.length
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("paymentSchedule"))}</div>
            <div class="footer-text">${rows.map(esc).join("\n")}</div>
          </div>`
        : "";
    })()}

    ${
      invPayments.length > 0
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("paymentsRecorded"))}</div>
            <div class="footer-text">${invPayments
              .map(
                (p) =>
                  `${esc(fmtDate(p.date))} — ${esc(p.type || T("payment"))}: ${esc(fmtMoney(p.amount, p.currencyCode || currency))}${p.note ? ` (${esc(p.note)})` : ""}`,
              )
              .join("\n")}</div>
          </div>`
        : ""
    }

    ${
      inv.notes
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("notes"))}</div>
            <div class="footer-text">${esc(inv.notes)}</div>
          </div>`
        : ""
    }

    ${
      inv.terms
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("terms"))}</div>
            <div class="footer-text">${esc(inv.terms)}</div>
          </div>`
        : ""
    }
  `;

  return buildPaperDocumentHtml({
    title: `${T("invoiceNo", { number: inv.invoiceNumber || inv.sourceId })}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/invoices/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  });
}

export function renderEstimatePdfHtml(
  db: DatabaseClient,
  sourceId: string,
  opts?: { print?: boolean },
): string | null {
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withDocumentAccent(getSenderInfo(db), est.rawJson);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumCents(lines.map((l) => l.amount));
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumCents(lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const clientStreet = est.street || client?.pStreet || "";
  const clientCityLine = [
    est.city || client?.pCity,
    est.province || client?.pProvince,
    est.code || client?.pCode,
  ]
    .filter(Boolean)
    .join(", ");
  const clientCountry = countryDisplayName(est.country || client?.pCountry || "", DOC_LOCALE);
  const clientTaxId = clientTaxIdLine(est, client);
  const isProposal = isProposalRaw(rawObj);
  const docNo = T(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = T(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = T(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const sectionsHtml = proposalSectionsOf(rawObj)
    .map(
      (sec) => `<div class="footer-section">
            <div class="footer-heading">${esc(sec.title || T("details"))}</div>
            <div class="footer-text rich-text">${sanitizeRichText(sec.content, { imageSrc: (id) => `/api/files/${encodeURIComponent(id)}/content` })}</div>
          </div>`,
    )
    .join("");
  const estDeposit = depositOf(rawObj, totalAmount);

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(T("preparedFor"))}</div>
        <div class="meta-value">
          ${clientOrg ? `<div><strong>${esc(clientOrg)}</strong></div>` : ""}
          ${clientPerson ? `<div>${esc(clientPerson)}</div>` : ""}
          ${clientStreet ? `<div>${esc(clientStreet)}</div>` : ""}
          ${clientCityLine ? `<div>${esc(clientCityLine)}</div>` : ""}
          ${clientCountry ? `<div>${esc(clientCountry)}</div>` : ""}
          ${clientTaxId ? `<div>${esc(clientTaxId)}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(T("dateOfIssue"))}</div>
        <div class="meta-value">${esc(fmtDate(est.createDate))}</div>
        ${
          validUntil
            ? `<div class="meta-sub"><div class="meta-label">${esc(T("validUntil"))}</div><div class="meta-value">${esc(fmtDate(validUntil))}</div></div>`
            : ""
        }
      </div>
      <div>
        <div class="meta-label">${esc(numberLabel)}</div>
        <div class="meta-value">${esc(est.estimateNumber || est.sourceId)}</div>
        ${
          est.poNumber
            ? `<div class="meta-sub"><div class="meta-label">${esc(T("poNumber"))}</div><div class="meta-value">${esc(est.poNumber)}</div></div>`
            : ""
        }
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(totalLabel)} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(totalAmount, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    ${sectionsHtml}
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 52%;">${esc(T("description"))}</th>
          <th class="num" style="width: 16%;">${esc(T("rate"))}</th>
          <th class="num" style="width: 12%;">${esc(T("qty"))}</th>
          <th class="num" style="width: 20%;">${esc(T("lineTotal"))}</th>
        </tr>
      </thead>
      <tbody>
        ${lines
          .map(
            (l) => `
          <tr>
            <td>
              ${l.name ? `<div class="line-name">${esc(l.name)}</div>` : ""}
              ${l.description ? `<div class="line-desc">${esc(l.description)}</div>` : ""}
            </td>
            <td class="num">${esc(fmtRate(l.unitCost, currency))}</td>
            <td class="num">${esc(l.qty)}</td>
            <td class="num">${esc(fmtMoney(l.amount, currency))}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(T("subtotal"))}</td>
          <td class="val">${esc(fmtMoney(subtotal, currency))}</td>
        </tr>
        ${
          discountTotal > 0
            ? `<tr>
                <td class="label">${esc(T("discount"))}</td>
                <td class="val">-${esc(fmtMoney(discountTotal, currency))}</td>
              </tr>`
            : ""
        }
        ${taxTotal > 0 ? taxRowsHtml(lines, currency, sender.taxNumbers) : ""}
        <tr class="amount-due-row">
          <td class="label">${esc(totalLabel)} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(totalAmount, currency))}</td>
        </tr>
        ${
          estDeposit
            ? `<tr>
                <td class="label">${esc(depositLabel(estDeposit))}</td>
                <td class="val">${esc(fmtMoney(estDeposit.amount, currency))}</td>
              </tr>`
            : ""
        }
      </table>
    </div>

    ${
      est.notes
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("notes"))}</div>
            <div class="footer-text">${esc(est.notes)}</div>
          </div>`
        : ""
    }

    ${
      est.terms
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("terms"))}</div>
            <div class="footer-text">${esc(est.terms)}</div>
          </div>`
        : ""
    }
  `;

  return buildPaperDocumentHtml({
    title: `${docNo}${sender.companyName ? ` — ${sender.companyName}` : ""}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/estimates/${encodeURIComponent(effectiveSourceId)}/pdf?download=1`,
    bodyHtml,
  });
}

export function renderClientStatementHtml(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: { start?: string; end?: string; print?: boolean },
): string | null {
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = getSenderInfo(db);
  applyClientLanguage(sender, client);
  const currency = client.currencyCode || sender.currency;

  const clientInvs = db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.clientSourceId, effectiveClientId),
        sql`${invoices.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((i) => i.status !== "draft" && i.v3Status !== "draft")
    // A statement is in one currency: never add up amounts in different currencies.
    .filter((i) => (i.currencyCode || currency) === currency);

  const clientPays = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.clientSourceId, effectiveClientId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((p) => (p.currencyCode || currency) === currency)
    // Credit applications are listed through their credit note below; counting them again would double-credit.
    .filter((p) => !/credit/i.test(p.type || ""));

  const clientCredits = db
    .select()
    .from(creditNotes)
    .where(
      and(
        eq(creditNotes.clientSourceId, effectiveClientId),
        sql`${creditNotes.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((cn) => (cn.currencyCode || currency) === currency);

  type LedgerEntry = {
    date: string;
    label: string;
    description: string;
    charge: number;
    credit: number;
  };

  const entries: LedgerEntry[] = [];
  for (const inv of clientInvs) {
    const d = inv.createDate || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: T("invoiceNo", { number: inv.invoiceNumber || inv.sourceId }),
      description: inv.description || inv.notes || T("invoice"),
      charge: num(inv.amount),
      credit: 0,
    });
  }

  for (const pay of clientPays) {
    const d = pay.date || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: pay.type ? `${T("payment")} (${pay.type})` : T("payment"),
      description:
        pay.note ||
        (pay.invoiceSourceId
          ? T("appliedToInvoice", { number: pay.invoiceSourceId })
          : T("paymentReceived")),
      charge: 0,
      credit: num(pay.amount),
    });
  }

  for (const cn of clientCredits) {
    const d = cn.date || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: T("creditNoteNo", { number: cn.creditNumber || cn.sourceId }),
      description: cn.description || cn.notes || T("creditNote"),
      charge: 0,
      credit: num(cn.amount ?? cn.remainingAmount),
    });
  }

  entries.sort((a, b) => a.date.localeCompare(b.date));

  let runningBalance = 0;
  const rowsWithBalance = entries.map((e) => {
    runningBalance += e.charge - e.credit;
    return { ...e, balance: runningBalance };
  });

  const totalInvoiced = clientInvs.reduce((s, i) => s + num(i.amount), 0);
  const totalPaid = clientPays.reduce((s, p) => s + num(p.amount), 0);
  const totalOutstanding = clientInvs.reduce((s, i) => s + num(i.outstanding), 0);

  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;
  const clientCityLine = [client.pCity, client.pProvince, client.pCode].filter(Boolean).join(", ");

  const bodyHtml = `
    ${senderBlockHtml(sender)}

    <div class="meta-grid">
      <div>
        <div class="meta-label">${esc(T("statementFor"))}</div>
        <div class="meta-value">
          <div><strong>${esc(clientName)}</strong></div>
          ${client.pStreet ? `<div>${esc(client.pStreet)}</div>` : ""}
          ${clientCityLine ? `<div>${esc(clientCityLine)}</div>` : ""}
          ${client.pCountry ? `<div>${esc(countryDisplayName(client.pCountry, DOC_LOCALE))}</div>` : ""}
        </div>
      </div>
      <div>
        <div class="meta-label">${esc(T("statementDate"))}</div>
        <div class="meta-value">${esc(fmtDate(todayISO(sender.timezone)))}</div>
      </div>
      <div>
        <div class="meta-label">${esc(T("totalInvoiced"))}</div>
        <div class="meta-value">${esc(fmtMoney(totalInvoiced, currency))}</div>
        <div class="meta-sub">
          <div class="meta-label">${esc(T("totalPaid"))}</div>
          <div class="meta-value">${esc(fmtMoney(totalPaid, currency))}</div>
        </div>
      </div>
      <div class="amount-due-box">
        <div class="meta-label">${esc(T("balanceDue"))} (${esc(currency)})</div>
        <div class="big-amount">${esc(fmtMoney(totalOutstanding, currency))}</div>
      </div>
    </div>

    <hr class="accent-rule" />
    <table class="line-table">
      <thead>
        <tr>
          <th style="width: 14%;">${esc(T("date"))}</th>
          <th style="width: 22%;">${esc(T("document"))}</th>
          <th style="width: 28%;">${esc(T("description"))}</th>
          <th class="num" style="width: 12%;">${esc(T("amount"))}</th>
          <th class="num" style="width: 12%;">${esc(T("paymentCredit"))}</th>
          <th class="num" style="width: 12%;">${esc(T("balance"))}</th>
        </tr>
      </thead>
      <tbody>
        ${
          rowsWithBalance.length > 0
            ? rowsWithBalance
                .map(
                  (r) => `
          <tr>
            <td>${esc(fmtDate(r.date))}</td>
            <td><div class="line-name">${esc(r.label)}</div></td>
            <td><div class="line-desc">${esc(r.description)}</div></td>
            <td class="num">${r.charge > 0 ? esc(fmtMoney(r.charge, currency)) : "—"}</td>
            <td class="num">${r.credit > 0 ? esc(fmtMoney(r.credit, currency)) : "—"}</td>
            <td class="num">${esc(fmtMoney(r.balance, currency))}</td>
          </tr>`,
                )
                .join("")
            : `<tr><td colspan="6" style="text-align:center;color:#64748b;padding:24px;">${esc(T("noActivity"))}</td></tr>`
        }
      </tbody>
    </table>

    <div class="totals-wrap">
      <table class="totals-table">
        <tr>
          <td class="label">${esc(T("totalInvoiced"))}</td>
          <td class="val">${esc(fmtMoney(totalInvoiced, currency))}</td>
        </tr>
        <tr>
          <td class="label">${esc(T("totalPaymentsReceived"))}</td>
          <td class="val">${esc(fmtMoney(totalPaid, currency))}</td>
        </tr>
        <tr class="amount-due-row">
          <td class="label">${esc(T("balanceDue"))} (${esc(currency)})</td>
          <td class="val">${esc(fmtMoney(totalOutstanding, currency))}</td>
        </tr>
      </table>
    </div>

    ${
      sender.taxNumber
        ? `<div class="footer-section">
            <div class="footer-heading">${esc(T("taxRegistration"))}</div>
            <div class="footer-text">${esc(`${sender.taxName || T("tax")} # ${sender.taxNumber}`)}</div>
          </div>`
        : ""
    }
  `;

  return buildPaperDocumentHtml({
    title: `${T("statementOfAccount")} — ${clientName}`,
    accentColor: sender.primaryColor,
    font: sender.font,
    template: sender.template,
    autoPrint: opts?.print,
    downloadUrl: `/api/clients/${encodeURIComponent(effectiveClientId)}/statement?download=1`,
    bodyHtml,
  });
}

// ============================================================================
// REAL BINARY %PDF-1.4 GENERATOR ENGINE
// ============================================================================

/** Windows-1252 code points for the characters outside Latin-1 that WinAnsiEncoding supports. */
const WIN_ANSI_EXTRA: Record<string, number> = {
  "€": 0x80,
  "‚": 0x82,
  ƒ: 0x83,
  "„": 0x84,
  "…": 0x85,
  "†": 0x86,
  "‡": 0x87,
  ˆ: 0x88,
  "‰": 0x89,
  Š: 0x8a,
  "‹": 0x8b,
  Œ: 0x8c,
  Ž: 0x8e,
  "‘": 0x91,
  "’": 0x92,
  "“": 0x93,
  "”": 0x94,
  "•": 0x95,
  "–": 0x96,
  "—": 0x97,
  "˜": 0x98,
  "™": 0x99,
  š: 0x9a,
  "›": 0x9b,
  œ: 0x9c,
  ž: 0x9e,
  Ÿ: 0x9f,
};

/** True when every character can be drawn with the WinAnsi-encoded standard fonts. */
function isWinAnsiEncodable(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x202f || code === 0x2009) continue; // narrow/thin spaces are mapped to a space
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || ch in WIN_ANSI_EXTRA)
      continue;
    return false;
  }
  return true;
}

/**
 * Which fonts the PDF being rendered uses. Documents are first laid out with the standard fonts
 * (nothing embedded, smallest file). When that run meets text they can't draw but the embedded Noto
 * Sans can (Greek, Cyrillic, "ő", "ș", "₽", …), the document is rendered again with Noto Sans.
 */
let PDF_UNICODE = false;
let PDF_NEEDS_UNICODE = false;

/** True when the current PDF's fonts can draw every character of `text`. */
function canDraw(text: string): boolean {
  return PDF_UNICODE ? embeddedFontCanDraw(text) : isWinAnsiEncodable(text);
}

/** Notes text the standard fonts can't draw but the embedded font can (see PDF_UNICODE). */
function noteUnicode(text: string): void {
  if (PDF_UNICODE || PDF_NEEDS_UNICODE || isWinAnsiEncodable(text)) return;
  for (const ch of text.normalize("NFC").replaceAll(EMOJI_RE, "")) {
    if (!isWinAnsiEncodable(ch) && !(ch in PUNCTUATION_FALLBACK) && embeddedFontCanDraw(ch)) {
      PDF_NEEDS_UNICODE = true;
      return;
    }
  }
}

/**
 * Renders a PDF with the standard fonts, or again with the embedded font when the document has text
 * the standard fonts can't draw.
 */
function withPdfFonts<A extends unknown[]>(
  render: (...args: A) => Buffer | null,
): (...args: A) => Buffer | null {
  return (...args) => {
    PDF_UNICODE = false;
    PDF_NEEDS_UNICODE = false;
    const standard = render(...args);
    if (!standard || !PDF_NEEDS_UNICODE) return standard;
    PDF_UNICODE = true;
    try {
      return render(...args);
    } finally {
      PDF_UNICODE = false;
      PDF_NEEDS_UNICODE = false;
    }
  };
}

const EMOJI_RE =
  /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|[\u{1F3FB}-\u{1F3FF}]|\u{200D}|\u{FE0E}|\u{FE0F}|\u{20E3}/gu;
const PUNCTUATION_FALLBACK: Record<string, string> = {
  "\u2010": "-",
  "\u2011": "-",
  "\u2012": "-",
  "\u2212": "-",
  "\u2032": "'",
  "\u2033": '"',
  "\u2044": "/",
  "\u2190": "<-",
  "\u2192": "->",
  "\u2264": "<=",
  "\u2265": ">=",
  "\u2260": "!=",
  "\u2713": "",
  "\u2714": "",
};

/**
 * `text` without emoji, their joiners, variation selectors, skin tones and flag letters. Pictographic
 * characters the current fonts draw as text, such as ©, ® and ™, are kept.
 */
function withoutEmoji(text: string): string {
  return text.replaceAll(EMOJI_RE, (m) =>
    /^\p{Extended_Pictographic}$/u.test(m) && canDraw(m) ? m : "",
  );
}

/**
 * The text the PDF's fonts can draw (the standard fonts, or Noto Sans when the document embeds it).
 * Emoji (and their joiners and skin tones) are left out, accented letters the fonts lack lose their
 * accent ("ő" → "o" in the standard fonts), a few symbols get an ASCII
 * stand-in, and anything else is dropped, so a name like "Maple 🍁 Studio" prints as "Maple Studio"
 * instead of "Maple ? Studio". Text in a script the fonts don't have at all (e.g. Japanese) keeps
 * "?" placeholders rather than vanishing.
 */
export function pdfDisplayText(value: unknown): string {
  const text = String(value ?? "").normalize("NFC");
  if (canDraw(text)) return text;
  let out = "";
  let dropped = false;
  for (const ch of withoutEmoji(text)) {
    if (canDraw(ch) || ch === "\n" || ch === "\r" || ch === "\t") {
      out += ch;
      continue;
    }
    if (ch in PUNCTUATION_FALLBACK) {
      out += PUNCTUATION_FALLBACK[ch];
      continue;
    }
    const base = ch.normalize("NFD").replaceAll(/\p{M}+/gu, "");
    if (base && base !== ch && canDraw(base)) {
      out += base;
      continue;
    }
    dropped = true;
  }
  // Nothing readable left (a name written only in another script): fall back to placeholders.
  if (dropped && !/[\p{L}\p{N}]/u.test(out))
    return withoutEmoji(text).replaceAll(/[^\u0020-\u007e\u00a0-\u00ff]/g, "?");
  return out.replaceAll(/ {2,}/g, " ").replaceAll(/^ +| +$/g, (m) => (out.trim() ? "" : m));
}

/**
 * Encode text for a PDF string literal using WinAnsiEncoding (Latin-1 plus Windows-1252 extras), so
 * accented names like "Société Générale" render correctly. Characters the standard fonts can't draw
 * become "?" instead of silently disappearing. Returns a "binary" string (one char per byte).
 */
function pdfSanitize(value: unknown): string {
  if (value === undefined || value === null) return "";
  let out = "";
  for (const ch of String(value).normalize("NFC")) {
    const code = ch.codePointAt(0) ?? 0;
    let byte: number;
    if (ch === "\n" || ch === "\r" || ch === "\t") byte = 0x20;
    else if (code === 0x202f || code === 0x2009) byte = 0x20;
    else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) byte = code;
    else if (ch in WIN_ANSI_EXTRA) byte = WIN_ANSI_EXTRA[ch];
    else byte = 0x3f; // "?"
    if (byte === 0x5c || byte === 0x28 || byte === 0x29) out += "\\";
    out += String.fromCharCode(byte);
  }
  return out;
}

/** A unit price for the binary PDF (up to 4 decimals), with the same ISO-code fallback as pdfMoney. */
function pdfRate(amount: unknown, currency = DOC_CURRENCY): string {
  const formatted = fmtRate(amount, currency);
  noteUnicode(formatted);
  return canDraw(formatted) ? formatted : pdfMoney(amount, currency);
}

/** Money for the binary PDF: falls back to the ISO code when the currency symbol can't be encoded (e.g. ₹). */
function pdfMoney(amount: unknown, currency = DOC_CURRENCY): string {
  const formatted = fmtMoney(amount, currency);
  noteUnicode(formatted);
  if (canDraw(formatted)) return formatted;
  try {
    return new Intl.NumberFormat(DOC_LOCALE, {
      style: "currency",
      currency,
      currencyDisplay: "code",
    }).format(num(amount));
  } catch {
    return formatted;
  }
}

// Advance widths (1/1000 em) of the standard Helvetica and Helvetica-Bold fonts for ASCII 32..126,
// from the Adobe core font metrics, so right-aligned and wrapped text lines up.
// prettier-ignore
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
// Times-Roman and Times-Bold (Adobe core font metrics), ASCII 32..126. Courier is fixed pitch (600).
// prettier-ignore
const TIMES_WIDTHS = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
];
// prettier-ignore
const TIMES_BOLD_WIDTHS = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
  930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
  611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
  333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
  556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
];

/**
 * Without embedding a font file the PDF can only use the 14 standard fonts, so the brand font maps
 * to the closest one: Modern (sans) and the editor's "Classic" (Trebuchet) → Helvetica, Classic
 * (Georgia serif) → Times, Mono → Courier. Set at the start of every (synchronous) render. A document
 * with text those fonts can't draw (Greek, Cyrillic, "ș", …) is set in the embedded Noto Sans instead,
 * whatever the brand font (see PDF_UNICODE).
 */
type PdfFontFamily = "helvetica" | "times" | "courier";
let PDF_FONT: PdfFontFamily = "helvetica";
const PDF_FONT_NAMES: Record<PdfFontFamily, [string, string]> = {
  helvetica: ["Helvetica", "Helvetica-Bold"],
  times: ["Times-Roman", "Times-Bold"],
  courier: ["Courier", "Courier-Bold"],
};
function pdfFontFor(font: DocumentFont | undefined): PdfFontFamily {
  return font === "serif" ? "times" : font === "mono" ? "courier" : "helvetica";
}

const WIDE_EXTRA: Record<string, number> = {
  "€": 556,
  "…": 1000,
  "—": 1000,
  "–": 556,
  "‘": 222,
  "’": 222,
  "“": 333,
  "”": 333,
  "•": 350,
  Œ: 1000,
  œ: 944,
  Æ: 1000,
  æ: 889,
  ß: 611,
  "©": 737,
  "®": 737,
  "°": 400,
  "×": 584,
  "÷": 584,
};

function glyphWidth(ch: string, bold: boolean): number {
  if (PDF_UNICODE) return embeddedGlyphWidth(ch === "\t" ? " " : ch, bold) ?? 0;
  if (PDF_FONT === "courier") return 600;
  const table =
    PDF_FONT === "times"
      ? bold
        ? TIMES_BOLD_WIDTHS
        : TIMES_WIDTHS
      : bold
        ? HELVETICA_BOLD_WIDTHS
        : HELVETICA_WIDTHS;
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 32 && code <= 126) return table[code - 32];
  if (code === 0xa0 || code === 0x202f || code === 0x2009) return 278;
  if (ch in WIDE_EXTRA) return WIDE_EXTRA[ch];
  // Accented Latin letters are as wide as their base letter ("é" -> "e").
  const base = ch.normalize("NFD").charAt(0);
  const baseCode = base.codePointAt(0) ?? 0;
  if (base !== ch && baseCode >= 32 && baseCode <= 126) return table[baseCode - 32];
  return 556;
}

/** Width in points of `text` in the current PDF font (Helvetica unless the brand font or the text says otherwise) at `fontSize`. */
export function pdfTextWidth(text: string, fontSize: number, bold = false): number {
  let units = 0;
  for (const ch of String(text ?? "")) units += glyphWidth(ch, bold);
  return (units / 1000) * fontSize;
}

function wrapPdfText(text: string, maxWidthPt: number, fontSize: number): string[] {
  const rawLines = (text || "").split(/\r?\n/);
  const result: string[] = [];
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      result.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (pdfTextWidth(candidate, fontSize) <= maxWidthPt || !current) {
        current = candidate;
      } else {
        result.push(current);
        current = word;
      }
    }
    if (current) result.push(current);
  }
  return result.length > 0 ? result : [""];
}

class PdfDocumentBuilder {
  private pages: string[][] = [[]];
  private images: PdfImage[] = [];
  private readonly fontNames = PDF_FONT_NAMES[PDF_FONT];
  /** Noto Sans Regular and Bold when this document embeds them (PDF_UNICODE), else null. */
  private readonly embedded = PDF_UNICODE
    ? [new EmbeddedFontUse(embeddedFont(false)), new EmbeddedFontUse(embeddedFont(true))]
    : null;
  private currentY = 740;
  /** Document label repeated at the top of every continuation page ("Invoice #0001"). */
  runningTitle = "";
  /** Redraws the line-item table header on a continuation page while line items are being drawn. */
  tableHeader: ((pdf: PdfDocumentBuilder) => void) | null = null;

  get y(): number {
    return this.currentY;
  }

  set y(val: number) {
    this.currentY = val;
  }

  /** `text` as a PDF string in the font /F1 (regular) or /F2 (bold). */
  private encodeText(text: string, bold: boolean): string {
    if (this.embedded) return this.embedded[bold ? 1 : 0].encode(text);
    return `(${pdfSanitize(text)})`;
  }

  private pushCmd(cmd: string) {
    this.pages[this.pages.length - 1].push(cmd);
  }

  newPage() {
    this.pages.push([]);
    this.currentY = 748;
    if (this.runningTitle) {
      this.drawText(T("continued", { title: this.runningTitle }), 48, this.currentY, {
        fontSize: 9,
        bold: true,
        color: [0.392, 0.455, 0.545],
      });
      this.currentY -= 22;
    }
    this.tableHeader?.(this);
  }

  /** Draws wrapped lines, starting a new page whenever the next line doesn't fit. */
  drawParagraph(
    lines: string[],
    x: number,
    opts: { fontSize: number; color: [number, number, number]; lineHeight: number },
  ) {
    for (const line of lines) {
      this.ensureSpace(opts.lineHeight);
      if (line)
        this.drawText(line, x, this.currentY, { fontSize: opts.fontSize, color: opts.color });
      this.currentY -= opts.lineHeight;
    }
  }

  ensureSpace(heightNeeded: number) {
    if (this.currentY - heightNeeded < 64) {
      this.newPage();
    }
  }

  drawText(
    text: string,
    x: number,
    y: number,
    opts?: {
      fontSize?: number;
      bold?: boolean;
      color?: [number, number, number];
      align?: "left" | "right" | "center";
      /** Shrink the font (down to 6pt) so the text fits this width, e.g. a translated label in a narrow column. */
      maxWidth?: number;
    },
  ) {
    const bold = Boolean(opts?.bold);
    let fontSize = opts?.fontSize ?? 10;
    if (opts?.maxWidth) {
      const width = pdfTextWidth(String(text ?? ""), fontSize, bold);
      if (width > opts.maxWidth) fontSize = Math.max(6, (fontSize * opts.maxWidth) / width);
    }
    const [r, g, b] = opts?.color ?? [0.118, 0.161, 0.231];
    noteUnicode(String(text ?? ""));
    const clean = pdfDisplayText(text);
    let drawX = x;
    if (opts?.align === "right") {
      drawX = x - pdfTextWidth(clean, fontSize, bold);
    } else if (opts?.align === "center") {
      drawX = x - pdfTextWidth(clean, fontSize, bold) / 2;
    }
    const fontRef = bold ? "/F2" : "/F1";
    this.pushCmd(
      `BT ${fontRef} ${fontSize.toFixed(1)} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${drawX.toFixed(2)} ${y.toFixed(2)} Td ${this.encodeText(clean, bold)} Tj ET`,
    );
  }

  /** Draws an image with its bottom-left corner at (x, y), scaled to w × h points. */
  drawImage(img: PdfImage, x: number, y: number, w: number, h: number) {
    let idx = this.images.indexOf(img);
    if (idx < 0) idx = this.images.push(img) - 1;
    this.pushCmd(
      `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Im${idx + 1} Do Q`,
    );
  }

  drawRect(x: number, y: number, w: number, h: number, color: [number, number, number]) {
    const [r, g, b] = color;
    this.pushCmd(
      `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`,
    );
  }

  drawLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    lineWidth = 1,
    color: [number, number, number] = [0.886, 0.91, 0.941],
  ) {
    const [r, g, b] = color;
    this.pushCmd(
      `${lineWidth.toFixed(2)} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`,
    );
  }

  toBuffer(): Buffer {
    // Object 1: Catalog
    // Object 2: Pages
    // Object 3: Font /F1 (Helvetica)
    // Object 4: Font /F2 (Helvetica-Bold)
    const objects: string[] = [];
    const pageObjIds: number[] = [];

    // "Page n of m" footer on multi-page documents.
    if (this.pages.length > 1) {
      const total = this.pages.length;
      this.pages.forEach((cmds, i) => {
        const label = T("pageOf", { page: i + 1, total });
        const x = 564 - pdfTextWidth(label, 8);
        cmds.push(
          `BT /F1 8.0 Tf 0.392 0.455 0.545 rg ${x.toFixed(2)} 36.00 Td ${this.encodeText(label, false)} Tj ET`,
        );
      });
    }

    // Reserve 1..4
    objects.push(""); // 1: Catalog
    objects.push(""); // 2: Pages
    if (this.embedded) {
      // 3 and 4: the embedded Noto Sans (Type0) fonts; the objects they refer to follow.
      objects.push("", "");
      this.embedded.forEach((use, i) => {
        const { type0, rest } = use.objects(objects.length + 1);
        objects[2 + i] = type0;
        objects.push(...rest);
      });
    } else {
      objects.push(
        `<< /Type /Font /Subtype /Type1 /BaseFont /${this.fontNames[0]} /Encoding /WinAnsiEncoding >>`,
      ); // 3
      objects.push(
        `<< /Type /Font /Subtype /Type1 /BaseFont /${this.fontNames[1]} /Encoding /WinAnsiEncoding >>`,
      ); // 4
    }

    // Image XObjects (the logo). Stream bytes go in as a "binary" string, one char per byte.
    const imageRefs: string[] = [];
    for (const [i, img] of this.images.entries()) {
      let bin = "";
      for (let off = 0; off < img.data.length; off += 0x8000) {
        bin += String.fromCharCode(...img.data.subarray(off, off + 0x8000));
      }
      objects.push(
        `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace ${img.colorSpace} /BitsPerComponent 8 /Filter ${img.filter}${img.extra ? ` ${img.extra}` : ""} /Length ${img.data.length} >>\nstream\n${bin}\nendstream`,
      );
      imageRefs.push(`/Im${i + 1} ${objects.length} 0 R`);
    }
    const xobjects = imageRefs.length ? ` /XObject << ${imageRefs.join(" ")} >>` : "";

    for (const pageCmds of this.pages) {
      const streamContent = pageCmds.join("\n");
      const streamByteLen = Buffer.byteLength(streamContent, "latin1");
      const pageObjId = objects.length + 1;
      const streamObjId = objects.length + 2;
      pageObjIds.push(pageObjId);

      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobjects} >> /Contents ${streamObjId} 0 R >>`,
      );
      objects.push(`<< /Length ${streamByteLen} >>\nstream\n${streamContent}\nendstream`);
    }

    objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
    objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageObjIds.length} >>`;

    const chunks: string[] = ["%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n"];
    const offsets: number[] = [0];
    let currentOffset = Buffer.byteLength(chunks[0], "binary");

    for (let i = 0; i < objects.length; i++) {
      offsets.push(currentOffset);
      const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
      chunks.push(objStr);
      currentOffset += Buffer.byteLength(objStr, "binary");
    }

    const xrefOffset = currentOffset;
    const xrefLines: string[] = ["xref", `0 ${objects.length + 1}`, "0000000000 65535 f "];
    for (let i = 1; i <= objects.length; i++) {
      xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `);
    }
    xrefLines.push(
      "trailer",
      `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
      "startxref",
      String(xrefOffset),
      "%%EOF\n",
    );

    chunks.push(xrefLines.join("\n"));
    return Buffer.from(chunks.join(""), "binary");
  }
}

/** Brand colour from business settings; set by drawSenderHeader at the start of every (synchronous) render. */
let ACCENT_RGB: [number, number, number] = [0.2, 0.255, 0.333]; // #334155

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.2, 0.255, 0.333];
  const n = Number.parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const INK_RGB: [number, number, number] = [0.118, 0.161, 0.231]; // #1e293b
const MUTED_RGB: [number, number, number] = [0.392, 0.455, 0.545]; // #64748b
const BORDER_RGB: [number, number, number] = [0.886, 0.91, 0.941]; // #e2e8f0

/** A builder in the document's font (set before the builder is created: it picks its font objects then). */
function startPdf(sender: SenderInfo): PdfDocumentBuilder {
  PDF_FONT = pdfFontFor(sender.font);
  return new PdfDocumentBuilder();
}

function drawSenderHeader(pdf: PdfDocumentBuilder, sender: SenderInfo, docLabel: string) {
  ACCENT_RGB = hexToRgb(sender.primaryColor);
  const name = sender.companyName;
  const template = sender.template ?? "modern";
  let leftBottom = 718;
  if (template === "classic") {
    // Classic: a full-width accent band along the top edge of the page.
    pdf.drawRect(0, 780, 612, 12, ACCENT_RGB);
  }
  if (sender.logoImage) {
    // The logo (Settings → Brand → Show Logo), fitted in a 160 × 56 pt box at the top left.
    const img = sender.logoImage;
    const scale = Math.min(160 / img.width, 56 / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    pdf.drawImage(img, 48, 752 - h, w, h);
    leftBottom = 752 - h - 18;
    pdf.drawText(docLabel.toLocaleUpperCase(DOC_LOCALE), 48, leftBottom, {
      fontSize: 10,
      bold: true,
      color: template === "simple" ? MUTED_RGB : ACCENT_RGB,
    });
  } else if (name && template === "modern") {
    // Modern: company initial monogram in the brand colour.
    pdf.drawRect(48, 718, 34, 34, ACCENT_RGB);
    const initial = pdfDisplayText(name).trim().charAt(0).toUpperCase();
    pdf.drawText(initial, 65, 728, { fontSize: 20, bold: true, color: [1, 1, 1], align: "center" });
    pdf.drawText(name, 92, 738, { fontSize: 16, bold: true, color: ACCENT_RGB });
    pdf.drawText(docLabel.toLocaleUpperCase(DOC_LOCALE), 92, 722, {
      fontSize: 10,
      bold: true,
      color: MUTED_RGB,
    });
  } else if (name) {
    pdf.drawText(name, 48, 738, {
      fontSize: 16,
      bold: true,
      color: template === "simple" ? INK_RGB : ACCENT_RGB,
    });
    pdf.drawText(docLabel.toLocaleUpperCase(DOC_LOCALE), 48, 722, {
      fontSize: 10,
      bold: true,
      color: MUTED_RGB,
    });
  } else {
    pdf.drawText(docLabel.toLocaleUpperCase(DOC_LOCALE), 48, 732, {
      fontSize: 16,
      bold: true,
      color: ACCENT_RGB,
    });
  }

  // Right sender address block: only the fields that are configured.
  let sy = 742;
  const addressLines = [
    sender.ownerName,
    sender.street,
    sender.street2,
    senderCityLine(sender),
    sender.country,
    [sender.phone, sender.email].filter(Boolean).join("  |  "),
    sender.taxNumber ? `${sender.taxName || T("tax")} #${sender.taxNumber}` : "",
  ].filter(Boolean);
  if (name) {
    pdf.drawText(name, 564, sy, { fontSize: 11, bold: true, color: INK_RGB, align: "right" });
    sy -= 14;
  }
  for (const line of addressLines) {
    pdf.drawText(line, 564, sy, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
    sy -= 13;
  }

  pdf.y = Math.min(648, sy - 10, leftBottom - 24);
}

/** Line-item table header; also redrawn at the top of each continuation page. */
function drawLineTableHeader(pdf: PdfDocumentBuilder) {
  pdf.drawText(upper("description"), 48, pdf.y, { fontSize: 8.5, bold: true, color: ACCENT_RGB });
  pdf.drawText(upper("rate"), 410, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.drawText(upper("qty"), 468, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.drawText(upper("lineTotal"), 564, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.y -= 8;
  pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
  pdf.y -= 14;
}

/** A headed block of wrapped text (notes, terms, proposal sections) that can flow across pages. */
function drawTextSection(pdf: PdfDocumentBuilder, heading: string, text: string) {
  const lines = wrapPdfText(text, 510, 9);
  pdf.ensureSpace(Math.min(lines.length, 3) * 12 + 24);
  pdf.drawText(heading.toLocaleUpperCase(DOC_LOCALE), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
  });
  pdf.y -= 13;
  pdf.drawParagraph(lines, 48, { fontSize: 9, color: MUTED_RGB, lineHeight: 12 });
  pdf.y -= 10;
}

/**
 * A proposal section: its rich text (src/shared/rich-text.ts) as headings, paragraphs, list items
 * and images. Inline formatting isn't drawn; images are fitted to the text width (and to a page).
 */
function drawRichTextSection(
  pdf: PdfDocumentBuilder,
  heading: string,
  content: string,
  images: Map<string, PdfImage> | null,
) {
  pdf.ensureSpace(48);
  pdf.drawText(heading.toLocaleUpperCase(DOC_LOCALE), 48, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
  });
  pdf.y -= 14;
  for (const block of richTextBlocks(content)) {
    if (block.kind === "image") {
      const img = images?.get(block.fileId);
      if (!img) {
        if (block.alt) {
          pdf.drawParagraph(wrapPdfText(`[${block.alt}]`, 510, 9), 48, {
            fontSize: 9,
            color: MUTED_RGB,
            lineHeight: 12,
          });
          pdf.y -= 4;
        }
        continue;
      }
      const scale = Math.min(1, 516 / img.width, 420 / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      pdf.ensureSpace(h + 8);
      pdf.drawImage(img, 48, pdf.y - h + 8, w, h);
      pdf.y -= h + 14;
      continue;
    }
    if (block.kind === "heading") {
      const lines = wrapPdfText(block.text, 510, 10.5);
      pdf.ensureSpace(lines.length * 14 + 4);
      for (const line of lines) {
        pdf.drawText(line, 48, pdf.y, { fontSize: 10.5, bold: true, color: INK_RGB });
        pdf.y -= 14;
      }
      pdf.y -= 2;
      continue;
    }
    if (block.kind === "listItem") {
      const indent = 48 + block.depth * 14;
      const lines = wrapPdfText(block.text, 510 - (indent - 48) - 14, 9);
      pdf.ensureSpace(12);
      pdf.drawText(block.marker, indent, pdf.y, { fontSize: 9, color: MUTED_RGB });
      pdf.drawParagraph(lines, indent + 14, { fontSize: 9, color: MUTED_RGB, lineHeight: 12 });
      pdf.y -= 2;
      continue;
    }
    const x = block.kind === "quote" ? 60 : 48;
    pdf.drawParagraph(wrapPdfText(block.text, 510 - (x - 48), 9), x, {
      fontSize: 9,
      color: MUTED_RGB,
      lineHeight: 12,
    });
    pdf.y -= 6;
  }
  pdf.y -= 6;
}

const SCHEDULE_STATUS: Record<InstallmentStatus, DocumentStringKey> = {
  paid: "badgePaid",
  partial: "badgePartial",
  due: "badgeDue",
  overdue: "badgeOverdue",
};

/**
 * An invoice's payment schedule as text lines, one per installment ("1 of 3 · Jan 15, 2027 · $500.00 ·
 * Paid"), in the client's language. Empty without a schedule.
 */
function scheduleTextLines(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect,
  currency: string,
): string[] {
  const schedule = invoiceSchedule(db, inv);
  if (!schedule) return [];
  const count = schedule.installments.length;
  return schedule.installments.map((i) => {
    const status = T(SCHEDULE_STATUS[i.status]);
    const left =
      i.paidMinor > 0 && i.dueMinor > 0
        ? ` (${fmtMoney(formatMinor(i.dueMinor), currency)} ${T("remaining").toLocaleLowerCase(DOC_LOCALE)})`
        : "";
    return `${T("installment")} ${T("installmentOf", { n: i.position, count })} · ${fmtDate(i.dueDate)} · ${fmtMoney(formatMinor(i.amountMinor), currency)} · ${status}${left}`;
  });
}

/** Deposit requested on a document (amount, or percent of the total), if any. */
function depositOf(
  raw: Record<string, unknown>,
  total: number,
): { amount: number; percent: number } | null {
  const percent = num(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent);
  let amount = num(raw.depositAmount ?? raw.deposit_amount);
  if (amount <= 0 && percent > 0) amount = Math.round(total * percent) / 100;
  return amount > 0 ? { amount, percent } : null;
}

function depositLabel(d: { percent: number }): string {
  return `${T("depositRequested")}${d.percent > 0 ? ` (${d.percent}%)` : ""}`;
}

/** Valid-until date of an estimate, from whichever field the document was saved with. */
function estimateValidUntil(raw: Record<string, unknown>): string {
  const v = raw.dueDate ?? raw.due_date ?? raw.expiryDate ?? raw.expiry_date ?? raw.validUntil;
  return typeof v === "string" ? v : "";
}

/** Proposal sections (array of {title, content}, or the legacy {overview, scope, timeline} object). */
export function proposalSectionsOf(
  raw: Record<string, unknown>,
): Array<{ title: string; content: string }> {
  const src = raw.proposalSections ?? raw.proposal_sections;
  if (Array.isArray(src)) {
    return src
      .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
      .map((x) => ({ title: String(x.title ?? ""), content: String(x.content ?? "") }))
      .filter((x) => x.title.trim() || x.content.trim());
  }
  if (src && typeof src === "object") {
    const titles: Record<string, string> = {
      overview: "Overview",
      scope: "Scope",
      timeline: "Timeline",
    };
    return Object.entries(src as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => ({ title: titles[k] ?? k, content: String(v) }));
  }
  return [];
}

function isProposalRaw(raw: Record<string, unknown>): boolean {
  return raw.documentType === "proposal" || raw.type === "proposal" || Boolean(raw.rich_proposal);
}

function renderInvoicePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const inv = findInvoice(db, sourceId);
  if (!inv) return null;

  const effectiveSourceId = inv.sourceId;
  const sender = withLogo(withDocumentAccent(getSenderInfo(db), inv.rawJson), options);
  const client = inv.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, inv.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, effectiveSourceId))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all();

  const rawObj = (typeof inv.rawJson === "object" && inv.rawJson ? inv.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = inv.currencyCode || sender.currency;
  const subtotal = sumCents(lines.map((l) => l.amount));
  const discountTotal = Math.abs(num(inv.discountTotal));
  const taxTotal = sumCents(lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
  const totalAmount = num(inv.amount ?? subtotal - discountTotal + taxTotal);
  const paidAmount = num(inv.paidAmount ?? totalAmount - num(inv.outstanding));
  const outstandingAmount = num(inv.outstanding ?? Math.max(0, totalAmount - paidAmount));

  const clientOrg = inv.organization || client?.organization || "";
  const clientPerson = [inv.firstName || client?.firstName, inv.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const clientStreet = inv.street || client?.pStreet || "";
  const clientCityLine = [
    inv.city || client?.pCity,
    inv.province || client?.pProvince,
    inv.code || client?.pCode,
  ]
    .filter(Boolean)
    .join(", ");
  const clientCountry = countryDisplayName(inv.country || client?.pCountry || "", DOC_LOCALE);
  const clientTaxId = clientTaxIdLine(inv, client);

  const pdf = startPdf(sender);
  const docNo = T("invoiceNo", { number: inv.invoiceNumber || inv.sourceId });
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  // Meta grid
  const metaTop = pdf.y;
  pdf.drawText(upper("billedTo"), 48, metaTop, { fontSize: 8.5, bold: true, color: ACCENT_RGB });
  let cy = metaTop - 14;
  if (clientOrg) {
    pdf.drawText(clientOrg, 48, cy, { fontSize: 10.5, bold: true, color: INK_RGB });
    cy -= 13;
  }
  if (clientPerson) {
    pdf.drawText(clientPerson, 48, cy, { fontSize: 9.5, color: INK_RGB });
    cy -= 13;
  }
  if (clientStreet) {
    pdf.drawText(clientStreet, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }
  if (clientCityLine) {
    pdf.drawText(clientCityLine, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }
  if (clientCountry) {
    pdf.drawText(clientCountry, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }
  if (clientTaxId) {
    pdf.drawText(clientTaxId, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }

  // Column 2: Issue Date & Due Date
  pdf.drawText(upper("dateOfIssue"), 240, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(fmtDate(inv.createDate), 240, metaTop - 14, { fontSize: 10, color: INK_RGB });
  pdf.drawText(upper("dueDate"), 240, metaTop - 36, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(fmtDate(inv.dueDate || inv.createDate), 240, metaTop - 50, {
    fontSize: 10,
    color: INK_RGB,
  });

  // Column 3: Invoice Number & PO
  pdf.drawText(upper("invoiceNumber"), 350, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(inv.invoiceNumber || inv.sourceId, 350, metaTop - 14, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
  });
  if (inv.poNumber) {
    pdf.drawText(upper("poNumber"), 350, metaTop - 36, {
      fontSize: 8.5,
      bold: true,
      color: ACCENT_RGB,
      maxWidth: 105,
    });
    pdf.drawText(inv.poNumber, 350, metaTop - 50, { fontSize: 10, color: INK_RGB });
  }

  // Column 4: Amount Due Box
  pdf.drawText(`${upper("amountDue")} (${currency})`, 564, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
    maxWidth: 110,
  });
  pdf.drawText(pdfMoney(outstandingAmount, currency), 564, metaTop - 22, {
    fontSize: 20,
    bold: true,
    color: INK_RGB,
    align: "right",
  });

  pdf.y = Math.min(cy, metaTop - 64) - 10;

  // Accent divider bar
  pdf.drawRect(48, pdf.y, 516, 2.5, ACCENT_RGB);
  pdf.y -= 18;

  // Table header
  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  // Line items
  for (const line of lines) {
    const descLines = wrapPdfText(line.description || "", 285, 9.5);
    const rowHeight = (line.name ? 14 : 0) + descLines.length * 12 + 10;
    pdf.ensureSpace(rowHeight + 20);

    const rowTop = pdf.y;
    if (line.name) {
      pdf.drawText(line.name, 48, pdf.y, { fontSize: 10, bold: true, color: INK_RGB });
      pdf.y -= 13;
    }
    for (const dl of descLines) {
      if (dl) {
        pdf.drawText(dl, 48, pdf.y, { fontSize: 9.5, color: MUTED_RGB });
        pdf.y -= 12;
      }
    }

    pdf.drawText(pdfRate(line.unitCost, currency), 410, rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
    });
    pdf.drawText(String(line.qty), 468, rowTop, { fontSize: 9.5, color: INK_RGB, align: "right" });
    pdf.drawText(pdfMoney(line.amount, currency), 564, rowTop, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });

    pdf.y -= 4;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
    pdf.y -= 14;
  }
  pdf.tableHeader = null;

  // Totals block
  pdf.ensureSpace(130);
  pdf.y -= 4;
  const labelX = 450;
  const valX = 564;

  pdf.drawText(T("subtotal"), labelX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
  pdf.drawText(pdfMoney(subtotal, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 15;

  if (discountTotal > 0) {
    pdf.drawText(T("discount"), labelX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
    pdf.drawText(`-${pdfMoney(discountTotal, currency)}`, valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 15;
  }

  for (const tax of taxTotal > 0 ? taxGroups(lines, sender.taxNumbers) : []) {
    pdf.drawText(tax.label, labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
    });
    pdf.drawText(pdfMoney(tax.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 15;
  }

  pdf.drawLine(320, pdf.y + 8, 564, pdf.y + 8, 0.75, BORDER_RGB);
  pdf.drawText(T("total"), labelX, pdf.y - 4, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.drawText(pdfMoney(totalAmount, currency), valX, pdf.y - 4, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 19;

  const invDeposit = depositOf(rawObj, totalAmount);
  if (invDeposit) {
    pdf.drawText(depositLabel(invDeposit), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
    });
    pdf.drawText(pdfMoney(invDeposit.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 15;
  }

  pdf.drawText(T("amountPaid"), labelX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
  pdf.drawText(pdfMoney(paidAmount, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 12;

  // Amount Due row with top rule + double underline
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.y -= 15;
  pdf.drawText(`${T("amountDue")} (${currency})`, labelX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.drawText(pdfMoney(outstandingAmount, currency), valX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 6;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
  pdf.y -= 24;

  // Payment schedule, then Notes & Terms
  const scheduleRows = scheduleTextLines(db, inv, currency);
  if (scheduleRows.length) drawTextSection(pdf, T("paymentSchedule"), scheduleRows.join("\n"));
  if (inv.notes) drawTextSection(pdf, T("notes"), inv.notes);
  if (inv.terms) drawTextSection(pdf, T("terms"), inv.terms);

  return pdf.toBuffer();
}

function renderEstimatePdfBuffer(
  db: DatabaseClient,
  sourceId: string,
  options: PdfOptions = {},
): Buffer | null {
  const est = findEstimate(db, sourceId);
  if (!est) return null;

  const effectiveSourceId = est.sourceId;
  const sender = withLogo(withDocumentAccent(getSenderInfo(db), est.rawJson), options);
  const client = est.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, est.clientSourceId)).get()
    : undefined;
  applyClientLanguage(sender, client);

  const dbLines = db
    .select()
    .from(estimateLines)
    .where(eq(estimateLines.estimateSourceId, effectiveSourceId))
    .orderBy(asc(estimateLines.position), asc(estimateLines.id))
    .all();

  const rawObj = (typeof est.rawJson === "object" && est.rawJson ? est.rawJson : {}) as Record<
    string,
    unknown
  >;
  const rawLines = Array.isArray(rawObj.lines)
    ? (rawObj.lines as Array<Record<string, unknown>>)
    : [];

  const lines =
    dbLines.length > 0
      ? dbLines.map((l) => ({
          name: l.name || "",
          description: l.description || "",
          qty: num(l.quantity || 1),
          unitCost: num(l.unitCostAmount),
          amount: num(l.amount),
          taxName1: l.taxName1,
          taxRate1: num(l.taxRate1),
          taxAmount1: num(l.taxAmount1),
          taxName2: l.taxName2,
          taxRate2: num(l.taxRate2),
          taxAmount2: num(l.taxAmount2),
        }))
      : rawLines.map((l) => {
          const qty = num(l.qty ?? l.quantity ?? 1);
          const unitCost = num(l.unit_cost ?? l.unitCost);
          const amount = num(l.amount ?? qty * unitCost);
          const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;
          // A compound second tax is charged on the line plus the first tax.
          const taxBase2 = (l.compoundedTax ?? l.compounded_tax) ? amount + taxAmount1 : amount;
          return {
            name: String(l.name ?? ""),
            description: String(l.description ?? ""),
            qty,
            unitCost,
            amount,
            taxName1: l.taxName1 ? String(l.taxName1) : null,
            taxRate1: rawLineTaxPercent(l, 1),
            taxAmount1,
            taxName2: l.taxName2 ? String(l.taxName2) : null,
            taxRate2: rawLineTaxPercent(l, 2),
            taxAmount2: (taxBase2 * rawLineTaxPercent(l, 2)) / 100,
          };
        });

  const currency = est.currencyCode || sender.currency;
  const subtotal = sumCents(lines.map((l) => l.amount));
  const discountTotal = Math.abs(num(est.discountTotal));
  const taxTotal = sumCents(lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
  const totalAmount = num(est.amount ?? subtotal - discountTotal + taxTotal);

  const clientOrg = est.organization || client?.organization || "";
  const clientPerson = [est.firstName || client?.firstName, est.lastName || client?.lastName]
    .filter(Boolean)
    .join(" ");
  const clientStreet = est.street || client?.pStreet || "";
  const clientCityLine = [
    est.city || client?.pCity,
    est.province || client?.pProvince,
    est.code || client?.pCode,
  ]
    .filter(Boolean)
    .join(", ");

  const isProposal = isProposalRaw(rawObj);
  const docNo = T(isProposal ? "proposalNo" : "estimateNo", {
    number: est.estimateNumber || est.sourceId,
  });
  const numberLabel = T(isProposal ? "proposalNumber" : "estimateNumber");
  const totalLabel = T(isProposal ? "proposalTotal" : "estimateTotal");
  const validUntil = estimateValidUntil(rawObj);
  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, docNo);
  pdf.runningTitle = docNo;

  const metaTop = pdf.y;
  pdf.drawText(upper("preparedFor"), 48, metaTop, { fontSize: 8.5, bold: true, color: ACCENT_RGB });
  let cy = metaTop - 14;
  if (clientOrg) {
    pdf.drawText(clientOrg, 48, cy, { fontSize: 10.5, bold: true, color: INK_RGB });
    cy -= 13;
  }
  if (clientPerson) {
    pdf.drawText(clientPerson, 48, cy, { fontSize: 9.5, color: INK_RGB });
    cy -= 13;
  }
  if (clientStreet) {
    pdf.drawText(clientStreet, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }
  if (clientCityLine) {
    pdf.drawText(clientCityLine, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }
  const clientTaxId = clientTaxIdLine(est, client);
  if (clientTaxId) {
    pdf.drawText(clientTaxId, 48, cy, { fontSize: 9.5, color: MUTED_RGB });
    cy -= 13;
  }

  pdf.drawText(upper("dateOfIssue"), 240, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(fmtDate(est.createDate), 240, metaTop - 14, { fontSize: 10, color: INK_RGB });
  if (validUntil) {
    pdf.drawText(upper("validUntil"), 240, metaTop - 36, {
      fontSize: 8.5,
      bold: true,
      color: ACCENT_RGB,
      maxWidth: 105,
    });
    pdf.drawText(fmtDate(validUntil), 240, metaTop - 50, { fontSize: 10, color: INK_RGB });
  }

  pdf.drawText(numberLabel.toLocaleUpperCase(DOC_LOCALE), 350, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(est.estimateNumber || est.sourceId, 350, metaTop - 14, {
    fontSize: 10,
    bold: true,
    color: INK_RGB,
  });

  pdf.drawText(`${totalLabel.toLocaleUpperCase(DOC_LOCALE)} (${currency})`, 564, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
    maxWidth: 110,
  });
  pdf.drawText(pdfMoney(totalAmount, currency), 564, metaTop - 22, {
    fontSize: 20,
    bold: true,
    color: INK_RGB,
    align: "right",
  });

  pdf.y = Math.min(cy, metaTop - (validUntil ? 64 : 50)) - 10;
  pdf.drawRect(48, pdf.y, 516, 2.5, ACCENT_RGB);
  pdf.y -= 18;

  for (const section of proposalSectionsOf(rawObj)) {
    drawRichTextSection(
      pdf,
      section.title || T("details"),
      section.content,
      options.proposalImages ?? null,
    );
  }

  drawLineTableHeader(pdf);
  pdf.tableHeader = drawLineTableHeader;

  for (const line of lines) {
    const descLines = wrapPdfText(line.description || "", 285, 9.5);
    const rowHeight = (line.name ? 14 : 0) + descLines.length * 12 + 10;
    pdf.ensureSpace(rowHeight + 20);

    const rowTop = pdf.y;
    if (line.name) {
      pdf.drawText(line.name, 48, pdf.y, { fontSize: 10, bold: true, color: INK_RGB });
      pdf.y -= 13;
    }
    for (const dl of descLines) {
      if (dl) {
        pdf.drawText(dl, 48, pdf.y, { fontSize: 9.5, color: MUTED_RGB });
        pdf.y -= 12;
      }
    }

    pdf.drawText(pdfRate(line.unitCost, currency), 410, rowTop, {
      fontSize: 9.5,
      color: INK_RGB,
      align: "right",
    });
    pdf.drawText(String(line.qty), 468, rowTop, { fontSize: 9.5, color: INK_RGB, align: "right" });
    pdf.drawText(pdfMoney(line.amount, currency), 564, rowTop, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });

    pdf.y -= 4;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
    pdf.y -= 14;
  }
  pdf.tableHeader = null;

  pdf.ensureSpace(100);
  const labelX = 450;
  const valX = 564;

  pdf.drawText(T("subtotal"), labelX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
  pdf.drawText(pdfMoney(subtotal, currency), valX, pdf.y, {
    fontSize: 9.5,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 15;

  if (discountTotal > 0) {
    pdf.drawText(T("discount"), labelX, pdf.y, { fontSize: 9.5, color: MUTED_RGB, align: "right" });
    pdf.drawText(`-${pdfMoney(discountTotal, currency)}`, valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 15;
  }

  for (const tax of taxTotal > 0 ? taxGroups(lines, sender.taxNumbers) : []) {
    pdf.drawText(tax.label, labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
    });
    pdf.drawText(pdfMoney(tax.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 15;
  }

  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.y -= 15;
  pdf.drawText(`${totalLabel} (${currency})`, labelX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.drawText(pdfMoney(totalAmount, currency), valX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 6;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
  pdf.y -= 24;

  const estDeposit = depositOf(rawObj, totalAmount);
  if (estDeposit) {
    pdf.drawText(depositLabel(estDeposit), labelX, pdf.y, {
      fontSize: 9.5,
      color: MUTED_RGB,
      align: "right",
    });
    pdf.drawText(pdfMoney(estDeposit.amount, currency), valX, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 24;
  }

  if (est.notes) drawTextSection(pdf, T("notes"), est.notes);
  if (est.terms) drawTextSection(pdf, T("terms"), est.terms);

  return pdf.toBuffer();
}

function renderClientStatementPdfBuffer(
  db: DatabaseClient,
  clientSourceId: string,
  opts?: { start?: string; end?: string },
  options: PdfOptions = {},
): Buffer | null {
  const client = findClient(db, clientSourceId);
  if (!client) return null;

  const effectiveClientId = client.sourceId;
  const sender = withLogo(getSenderInfo(db), options);
  applyClientLanguage(sender, client);
  const currency = client.currencyCode || sender.currency;

  const clientInvs = db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.clientSourceId, effectiveClientId),
        sql`${invoices.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((i) => i.status !== "draft" && i.v3Status !== "draft")
    // A statement is in one currency: never add up amounts in different currencies.
    .filter((i) => (i.currencyCode || currency) === currency);

  const clientPays = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.clientSourceId, effectiveClientId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((p) => (p.currencyCode || currency) === currency)
    // Credit applications are listed through their credit note below; counting them again would double-credit.
    .filter((p) => !/credit/i.test(p.type || ""));

  const clientCredits = db
    .select()
    .from(creditNotes)
    .where(
      and(
        eq(creditNotes.clientSourceId, effectiveClientId),
        sql`${creditNotes.visibilityState} IS NOT 1`,
      ),
    )
    .all()
    .filter((cn) => (cn.currencyCode || currency) === currency);

  type LedgerEntry = {
    date: string;
    label: string;
    description: string;
    charge: number;
    credit: number;
  };

  const entries: LedgerEntry[] = [];
  for (const inv of clientInvs) {
    const d = inv.createDate || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: T("invoiceNo", { number: inv.invoiceNumber || inv.sourceId }),
      description: inv.description || inv.notes || T("invoice"),
      charge: num(inv.amount),
      credit: 0,
    });
  }
  for (const pay of clientPays) {
    const d = pay.date || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: pay.type ? `${T("payment")} (${pay.type})` : T("payment"),
      description:
        pay.note ||
        (pay.invoiceSourceId
          ? T("appliedToInvoice", { number: pay.invoiceSourceId })
          : T("payment")),
      charge: 0,
      credit: num(pay.amount),
    });
  }
  for (const cn of clientCredits) {
    const d = cn.date || "";
    if (opts?.start && d < opts.start) continue;
    if (opts?.end && d > opts.end) continue;
    entries.push({
      date: d,
      label: T("creditNoteNo", { number: cn.creditNumber || cn.sourceId }),
      description: cn.description || cn.notes || T("creditNote"),
      charge: 0,
      credit: num(cn.amount ?? cn.remainingAmount),
    });
  }

  entries.sort((a, b) => a.date.localeCompare(b.date));
  let runningBalance = 0;
  const rowsWithBalance = entries.map((e) => {
    runningBalance += e.charge - e.credit;
    return { ...e, balance: runningBalance };
  });

  const totalInvoiced = clientInvs.reduce((s, i) => s + num(i.amount), 0);
  const totalPaid = clientPays.reduce((s, p) => s + num(p.amount), 0);
  const totalOutstanding = clientInvs.reduce((s, i) => s + num(i.outstanding), 0);
  const clientName =
    client.organization ||
    [client.firstName, client.lastName].filter(Boolean).join(" ") ||
    client.sourceId;

  const pdf = startPdf(sender);
  drawSenderHeader(pdf, sender, T("statementOfAccount"));
  pdf.runningTitle = T("statementOfAccount");

  const metaTop = pdf.y;
  pdf.drawText(upper("statementFor"), 48, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
  });
  pdf.drawText(clientName, 48, metaTop - 14, { fontSize: 10.5, bold: true, color: INK_RGB });
  if (client.pStreet) {
    pdf.drawText(client.pStreet, 48, metaTop - 27, { fontSize: 9.5, color: MUTED_RGB });
  }

  pdf.drawText(upper("statementDate"), 240, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(fmtDate(todayISO(sender.timezone)), 240, metaTop - 14, {
    fontSize: 10,
    color: INK_RGB,
  });

  pdf.drawText(upper("totalInvoiced"), 350, metaTop, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(pdfMoney(totalInvoiced, currency), 350, metaTop - 14, {
    fontSize: 10,
    color: INK_RGB,
  });
  pdf.drawText(upper("totalPaid"), 350, metaTop - 34, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    maxWidth: 105,
  });
  pdf.drawText(pdfMoney(totalPaid, currency), 350, metaTop - 48, { fontSize: 10, color: INK_RGB });

  pdf.drawText(`${upper("balanceDue")} (${currency})`, 564, metaTop, {
    maxWidth: 110,
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.drawText(pdfMoney(totalOutstanding, currency), 564, metaTop - 22, {
    fontSize: 20,
    bold: true,
    color: INK_RGB,
    align: "right",
  });

  pdf.y = metaTop - 68;
  pdf.drawRect(48, pdf.y, 516, 2.5, ACCENT_RGB);
  pdf.y -= 18;

  pdf.drawText(upper("date"), 48, pdf.y, { fontSize: 8.5, bold: true, color: ACCENT_RGB });
  pdf.drawText(upper("document"), 118, pdf.y, { fontSize: 8.5, bold: true, color: ACCENT_RGB });
  pdf.drawText(upper("amount"), 410, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.drawText(upper("payment"), 485, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.drawText(upper("balance"), 564, pdf.y, {
    fontSize: 8.5,
    bold: true,
    color: ACCENT_RGB,
    align: "right",
  });
  pdf.y -= 8;
  pdf.drawLine(48, pdf.y, 564, pdf.y, 0.75, BORDER_RGB);
  pdf.y -= 14;

  for (const r of rowsWithBalance) {
    pdf.ensureSpace(26);
    pdf.drawText(fmtDate(r.date), 48, pdf.y, { fontSize: 9, color: MUTED_RGB });
    pdf.drawText(r.label.slice(0, 36), 118, pdf.y, { fontSize: 9.5, bold: true, color: INK_RGB });
    pdf.drawText(r.charge > 0 ? pdfMoney(r.charge, currency) : "-", 410, pdf.y, {
      fontSize: 9,
      color: INK_RGB,
      align: "right",
    });
    pdf.drawText(r.credit > 0 ? pdfMoney(r.credit, currency) : "-", 485, pdf.y, {
      fontSize: 9,
      color: INK_RGB,
      align: "right",
    });
    pdf.drawText(pdfMoney(r.balance, currency), 564, pdf.y, {
      fontSize: 9.5,
      bold: true,
      color: INK_RGB,
      align: "right",
    });
    pdf.y -= 6;
    pdf.drawLine(48, pdf.y, 564, pdf.y, 0.5, BORDER_RGB);
    pdf.y -= 13;
  }

  pdf.ensureSpace(80);
  pdf.y -= 6;
  const labelX = 450;
  const valX = 564;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.y -= 15;
  pdf.drawText(`${T("balanceDue")} (${currency})`, labelX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.drawText(pdfMoney(totalOutstanding, currency), valX, pdf.y, {
    fontSize: 11,
    bold: true,
    color: INK_RGB,
    align: "right",
  });
  pdf.y -= 6;
  pdf.drawLine(320, pdf.y, 564, pdf.y, 1.0, INK_RGB);
  pdf.drawLine(320, pdf.y - 2.5, 564, pdf.y - 2.5, 1.0, INK_RGB);
  pdf.y -= 24;

  if (sender.taxNumber) {
    pdf.drawText(upper("taxRegistration"), 48, pdf.y, {
      fontSize: 8.5,
      bold: true,
      color: ACCENT_RGB,
    });
    pdf.y -= 13;
    pdf.drawText(`${sender.taxName || T("tax")} # ${sender.taxNumber}`, 48, pdf.y, {
      fontSize: 9,
      color: MUTED_RGB,
    });
  }

  return pdf.toBuffer();
}

/** The invoice (or credit note) as a binary PDF, or null when there is no such invoice. */
export const generateInvoicePdfBuffer = withPdfFonts(renderInvoicePdfBuffer);
/** The estimate (or proposal) as a binary PDF, or null when there is no such estimate. */
export const generateEstimatePdfBuffer = withPdfFonts(renderEstimatePdfBuffer);
/** The client's statement of account as a binary PDF, or null when there is no such client. */
export const generateClientStatementPdfBuffer = withPdfFonts(renderClientStatementPdfBuffer);
