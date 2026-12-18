import { depositProgress } from "../../../shared/deposit";

// Per-line tax fields. Lines carry up to two taxes. The rate is a percent and is stored explicitly in
// taxPercentN / taxRateN. taxAmountN follows the FreshBooks line convention (also a percent) and is only
// read as a fallback for imported data that has no explicit rate.
type Raw = Record<string, unknown>;

function rate(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Raw)) return rate((v as Raw).amount);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Tax percent for tax slot 1 or 2 of a stored line. */
export function lineTaxPercent(l: Raw, slot: 1 | 2): number {
  return rate(l[`taxPercent${slot}`] ?? l[`taxRate${slot}`] ?? l[`taxAmount${slot}`]);
}

/** Both taxes of a stored line, in the shape the create/update APIs accept. Used when copying lines. */
export function copyLineTaxes(l: Raw): Raw {
  const out: Raw = {};
  for (const slot of [1, 2] as const) {
    const name = l[`taxName${slot}`];
    if (!name) continue;
    const pct = lineTaxPercent(l, slot);
    out[`taxName${slot}`] = name;
    out[`taxPercent${slot}`] = pct;
    out[`taxRate${slot}`] = pct;
    out[`taxAmount${slot}`] = String(pct);
    if (l[`taxNumber${slot}`]) out[`taxNumber${slot}`] = l[`taxNumber${slot}`];
  }
  return out;
}

/** Deposit requested on a document: { depositPercent, depositAmount } for PaperDocumentSheet, or {} when none. */
export function documentDeposit(
  raw: Raw,
  total: number,
): { depositPercent?: number; depositAmount?: number } {
  const percent = rate(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent);
  let amount = rate(raw.depositAmount ?? raw.deposit_amount);
  if (amount <= 0 && percent > 0) amount = Math.round(total * percent) / 100;
  return amount > 0 ? { depositPercent: percent || undefined, depositAmount: amount } : {};
}

/** An invoice's deposit with its progress from the payments so far: "Deposit Due", then "Deposit Paid". */
export function invoiceDeposit(
  raw: Raw,
  total: number,
  amountPaid: number,
): { depositPercent?: number; depositAmount?: number; depositStatus?: "due" | "partial" | "paid" } {
  const deposit = documentDeposit(raw, total);
  if (!deposit.depositAmount) return deposit;
  const { status } = depositProgress(
    Math.round(deposit.depositAmount * 100),
    Math.round(amountPaid * 100),
  );
  return status === "none" ? deposit : { ...deposit, depositStatus: status };
}

const FONTS = ["sans", "serif", "classic", "mono"] as const;
const TEMPLATES = ["modern", "classic", "simple"] as const;

/**
 * A document's saved style (accent colour, font, template) for PaperDocumentSheet, or {} for the
 * defaults. The sheet resolves it against Settings → Brand Appearance (shared/document-style.ts).
 */
export function documentStyle(raw: Raw): {
  accentColor?: string;
  fontFamily?: (typeof FONTS)[number];
  templateStyle?: (typeof TEMPLATES)[number];
  styleOverride?: boolean;
} {
  // Only the editor's own choice: presentation.theme_primary_color is the brand colour copied at creation.
  const accent = String(raw.accentColor ?? "").trim();
  const font = String(raw.fontFamily ?? "");
  const template = String(raw.templateStyle ?? "");
  return {
    ...(/^#[0-9a-f]{6}$/i.test(accent) ? { accentColor: accent } : {}),
    ...((FONTS as readonly string[]).includes(font)
      ? { fontFamily: font as (typeof FONTS)[number] }
      : {}),
    ...((TEMPLATES as readonly string[]).includes(template)
      ? { templateStyle: template as (typeof TEMPLATES)[number] }
      : {}),
    ...(raw.styleOverride === true ? { styleOverride: true } : {}),
  };
}

/**
 * Document-level fields a duplicate keeps besides its lines, notes and terms: the percentage discount,
 * the PO number, the deposit and the style.
 */
export function copiedDocumentFields(
  row: { discountValue?: unknown; poNumber?: unknown },
  raw: Raw,
): Raw {
  const discount = rate(row.discountValue ?? raw.discount_value);
  const po = String(row.poNumber ?? raw.po_number ?? raw.poNumber ?? "").trim();
  // A percent deposit is worked out again against the copy's total; else a fixed one is kept.
  const depositPercent = rate(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent);
  const depositAmount = rate(raw.depositAmount ?? raw.deposit_amount);
  return {
    ...(discount > 0 ? { discountValue: discount } : {}),
    ...(po ? { poNumber: po } : {}),
    ...(depositPercent > 0 ? { depositPercent } : depositAmount > 0 ? { depositAmount } : {}),
    ...documentStyle(raw),
  };
}
