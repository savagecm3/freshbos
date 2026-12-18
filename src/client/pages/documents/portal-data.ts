// Normalizers for the public portal payloads (GET /api/public/{invoices,estimates}/:token and
// GET /api/checkout-links/:slug/public). Public pages must only use these endpoints: never the
// authenticated /api/resources/* APIs.
import { setFormatDefaults } from "../../lib/format";
import { countryDisplayName } from "../../../shared/countries";
import type { DocumentStringKey, Translate } from "../../../shared/document-i18n";
import type {
  PaperClientInfo,
  PaperCompanyInfo,
  PaperLineItem,
  PaperProposalSection,
} from "../../components/kit/PaperDocument";

export type Raw = Record<string, unknown>;

export function isRecord(v: unknown): v is Raw {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parseMaybeJson(val: unknown): Raw {
  if (isRecord(val)) return val;
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function num(v: unknown): number {
  if (v == null) return 0;
  if (isRecord(v)) return num(v.amount ?? v.value);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function str(v: unknown): string {
  return v == null ? "" : String(v);
}

export class PublicFetchError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GET a public endpoint. Throws PublicFetchError with the HTTP status on failure. */
export async function publicGet<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok)
    throw new PublicFetchError(res.status, body.error || `Request failed (${res.status})`);
  return body as T;
}

/** POST to a public endpoint. Returns the status and parsed body; never throws on HTTP errors. */
export async function publicPost<T = Raw>(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  return { ok: res.ok, status: res.status, data };
}

/** Public business fields (name, address, contact, logo, tax number) from a portal payload. */
export function businessToCompany(b: unknown): PaperCompanyInfo {
  const r = isRecord(b) ? b : {};
  // Public pages have no session, so format money and dates in the sending business's locale.
  const locale = str(r.locale);
  const currency = str(r.currency);
  if (locale || currency)
    setFormatDefaults({ locale: locale || undefined, currency: currency || undefined });
  const city = str(r.city);
  const province = str(r.province);
  const postal = str(r.postalCode ?? r.postal_code ?? r.code);
  const cityProv = [city, province].filter(Boolean).join(", ");
  return {
    name: str(r.name ?? r.companyName),
    phone: str(r.phone) || undefined,
    email: str(r.email) || undefined,
    street: [str(r.address1 ?? r.street), str(r.address2 ?? r.street2)].filter(Boolean).join(", "),
    cityProvincePostal: [cityProv, postal].filter(Boolean).join(" "),
    country: countryDisplayName(str(r.country), locale || undefined),
    taxNumber: str(r.taxNumber) || undefined,
    logoUrl: str(r.logoUrl) || undefined,
  };
}

/** Each tax's registration number by tax name, from a portal payload's business (when shown). */
export function businessTaxNumbers(b: unknown): Record<string, string> {
  const r = isRecord(b) && isRecord(b.taxNumbers) ? b.taxNumbers : {};
  const out: Record<string, string> = {};
  for (const [name, number] of Object.entries(r)) if (str(number)) out[name] = str(number);
  return out;
}

/** Client block from the document's own snapshot fields (the portal never loads the client list). */
export function documentClient(doc: Raw, client?: unknown): PaperClientInfo | undefined {
  const c = isRecord(client) ? client : {};
  const contactName = [
    str(doc.firstName ?? doc.fname ?? c.firstName),
    str(doc.lastName ?? doc.lname ?? c.lastName),
  ]
    .filter(Boolean)
    .join(" ");
  const organization = str(doc.organization ?? doc.current_organization ?? c.organization);
  if (!organization && !contactName) return undefined;
  return {
    organization: organization || contactName,
    contactName: contactName || undefined,
    street: str(doc.street ?? c.pStreet) || undefined,
    street2: str(doc.street2 ?? c.pStreet2) || undefined,
    city: str(doc.city ?? c.pCity) || undefined,
    province: str(doc.province ?? c.pProvince) || undefined,
    postalCode: str(doc.code ?? c.pCode) || undefined,
    country: str(doc.country ?? c.pCountry) || undefined,
    // The client's tax ID, printed under the address (FreshBooks).
    vatNumber: str(doc.vatNumber ?? doc.vat_number) || undefined,
    vatName: str(doc.vatName ?? doc.vat_name) || undefined,
  };
}

/** Line items from either stored line rows or the document's raw JSON lines. */
export function documentLines(lines: unknown, doc: Raw): PaperLineItem[] {
  const raw = parseMaybeJson(doc.rawJson);
  const rows: Raw[] =
    Array.isArray(lines) && lines.length > 0
      ? (lines as Raw[])
      : Array.isArray(raw.lines)
        ? (raw.lines as Raw[])
        : [];
  return rows.map((l, i) => {
    const qty = num(l.quantity ?? l.qty ?? 1) || 1;
    const rate = num(l.unitCostAmount ?? l.unit_cost ?? l.unitCost ?? l.rate);
    const amount = num(l.amount ?? l.lineTotal) || rate * qty;
    const pct1 = num(l.taxRate1 ?? l.taxPercent1 ?? l.taxAmount1);
    const pct2 = num(l.taxRate2 ?? l.taxPercent2 ?? l.taxAmount2);
    return {
      id: str(l.id ?? l.lineid ?? `line-${i + 1}`),
      name: str(l.name),
      description: str(l.description),
      rate,
      qty,
      lineTotal: amount,
      taxName1: l.taxName1 ? str(l.taxName1) : undefined,
      taxPercent1: l.taxName1 && pct1 ? pct1 : undefined,
      taxName2: l.taxName2 ? str(l.taxName2) : undefined,
      taxPercent2: l.taxName2 && pct2 ? pct2 : undefined,
    };
  });
}

/**
 * Proposal sections, stored as an array of {id,title,content}. Older records stored an object
 * {overview, scope, timeline}; convert those, skipping empty sections. Never invent text.
 */
export function proposalSections(doc: Raw): PaperProposalSection[] {
  const raw = parseMaybeJson(doc.rawJson);
  const src = doc.proposalSections ?? raw.proposalSections ?? raw.proposal_sections;
  if (Array.isArray(src)) {
    return (src as Raw[])
      .map((s, i) => ({
        id: str(s.id ?? `sec-${i}`),
        title: str(s.title),
        type: (["overview", "scope", "timeline"].includes(str(s.type))
          ? s.type
          : "custom") as PaperProposalSection["type"],
        content: str(s.content),
      }))
      .filter((s) => s.title.trim() || s.content.trim());
  }
  if (isRecord(src)) {
    const titles: Record<string, string> = {
      overview: "Overview",
      scope: "Scope",
      timeline: "Timeline",
    };
    return Object.entries(src)
      .filter(([, v]) => typeof v === "string" && v.trim())
      .map(([k, v]) => ({
        id: `sec-${k}`,
        title: titles[k] ?? k,
        type: (k in titles ? k : "custom") as PaperProposalSection["type"],
        content: String(v),
      }));
  }
  return [];
}

export function isProposalDocument(doc: Raw): boolean {
  const raw = parseMaybeJson(doc.rawJson);
  return (
    doc.documentType === "proposal" ||
    raw.documentType === "proposal" ||
    raw.type === "proposal" ||
    Boolean(raw.rich_proposal) ||
    proposalSections(doc).length > 0
  );
}

/** Server error codes a client may see, as translation keys (src/shared/document-i18n.ts). */
const CLIENT_ERROR_KEYS: Record<string, DocumentStringKey> = {
  payment_in_progress: "paymentInProgress",
  not_payable: "notPayableOnline",
  invalid_amount: "invalidPayAmount",
  invalid_tip: "enterValidTip",
  mixed_currency: "portalOneCurrency",
  payment_unavailable: "payError",
  rate_limited: "tooManyAttempts",
};

/**
 * A friendly, translated message for a failed payment request: never the server's English text
 * or Stripe's own error. Unknown errors read as "Online payment couldn't be started".
 */
export function clientPayError(t: Translate, res: { status: number; data: object }): string {
  if (res.status === 429) return t("tooManyAttempts");
  const code = (res.data as { code?: unknown }).code;
  const key = typeof code === "string" ? CLIENT_ERROR_KEYS[code] : undefined;
  return t(key ?? "payError");
}
