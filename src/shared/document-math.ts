/**
 * The one set of money rules for documents (invoices, estimates, credit notes), shared by the server
 * (which stores the results) and the editor (which previews them), so both always agree to the cent:
 *
 *  - a unit cost keeps up to 4 decimals; each line amount is qty × unit cost, rounded once to the cent;
 *  - the subtotal is the sum of line amounts;
 *  - the discount (a percent of the subtotal, or a fixed amount) is rounded once, then spread over the
 *    lines in whole cents (largest remainder), so tax is charged on discounted amounts. A line marked
 *    `discountable: false` (a late fee) is left out of the discount: the fee is charged as set;
 *  - tax is worked out and rounded per line and per tax, half away from zero (the second tax can compound);
 *  - the total is subtotal − discount + tax.
 */
import { lineAmountMinor, parseMinor } from "./money";
import type { MoneyInput } from "./money";

export type DocumentMathLine = {
  qty: MoneyInput;
  unitCost: MoneyInput;
  taxRate1?: number | null;
  taxRate2?: number | null;
  compoundedTax?: boolean | null;
  /** False for a line the invoice discount doesn't apply to (a late fee). Default true. */
  discountable?: boolean | null;
};

export type DocumentMath = {
  lineMinor: number[];
  lineDiscountMinor: number[];
  /** Each line's discounted base (line amount − its share of the discount): what its tax is on. */
  lineBaseMinor: number[];
  tax1Minor: number[];
  tax2Minor: number[];
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
};

function finite(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

/** Tax on a base in minor units at a percent rate, rounded half away from zero. */
export function lineTaxMinor(baseMinor: number, ratePercent: number): number {
  const v = (baseMinor * ratePercent) / 100;
  return Math.sign(v) * Math.round(Math.abs(v));
}

/**
 * Spreads a discount over lines in proportion to their amounts, in whole minor units (largest
 * remainder), so the shares add up to the discount exactly. Lines with `canDiscount[i] === false`
 * get no share.
 */
export function spreadDiscountMinor(
  lineMinor: number[],
  discountMinor: number,
  canDiscount: boolean[] = lineMinor.map(() => true),
): number[] {
  const lineDiscountMinor = lineMinor.map(() => 0);
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  if (discountMinor > 0 && discountableMinor > 0) {
    const exact = lineMinor.map((m, i) =>
      canDiscount[i] ? (m * discountMinor) / discountableMinor : 0,
    );
    const floors = exact.map((x) => Math.floor(x));
    let remaining = discountMinor - floors.reduce((a, b) => a + b, 0);
    const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r);
    for (const { i } of order) {
      if (remaining <= 0) break;
      floors[i] += 1;
      remaining -= 1;
    }
    floors.forEach((f, i) => (lineDiscountMinor[i] = f));
  }
  return lineDiscountMinor;
}

/**
 * Each line's discounted base: its amount less its share of the discount, spread exactly as the
 * document spreads it (spreadDiscountMinor). The bases add up to the lines less the discount.
 */
export function discountedLineBasesMinor(
  lineMinor: number[],
  discountMinor: number,
  canDiscount: boolean[] = lineMinor.map(() => true),
): number[] {
  const shares = spreadDiscountMinor(lineMinor, discountMinor, canDiscount);
  return lineMinor.map((m, i) => m - shares[i]);
}

/**
 * The per-line bases of a stored document, worked out from its pre-tax amount (total − tax): the
 * difference between the lines and the pre-tax amount is the document's discount, spread over the
 * discountable lines with the same rule the document used (so the bases are the ones its tax was
 * charged on). The bases add up to `preTaxMinor` exactly. When the pre-tax amount isn't the lines
 * less a discount they could carry (more than the lines, or a bigger discount than the
 * discountable lines), the line amounts are returned unchanged.
 *
 * This is the one per-line allocation reports use (taxable sales, Item Sales, income by line).
 */
export function documentLineBasesMinor(
  lines: ReadonlyArray<{ amountMinor: number; discountable?: boolean | null }>,
  preTaxMinor: number,
): number[] {
  const lineMinor = lines.map((l) => l.amountMinor);
  const canDiscount = lines.map((l) => l.discountable !== false);
  const discountMinor = lineMinor.reduce((a, b) => a + b, 0) - preTaxMinor;
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  if (discountMinor <= 0 || discountMinor > discountableMinor) return lineMinor;
  return discountedLineBasesMinor(lineMinor, discountMinor, canDiscount);
}

export function computeDocumentMath(
  lines: DocumentMathLine[],
  opts: { discountPercent?: MoneyInput; discountAmount?: MoneyInput } = {},
): DocumentMath {
  const lineMinor = lines.map((l) => lineAmountMinor(l.qty, l.unitCost));
  const subtotalMinor = lineMinor.reduce((a, b) => a + b, 0);

  // The discount is worked out on, and spread over, the lines it applies to (not a late fee).
  const canDiscount = lines.map((l) => l.discountable !== false);
  const discountableMinor = lineMinor.reduce((a, m, i) => (canDiscount[i] ? a + m : a), 0);
  const discountRate = finite(opts.discountPercent);
  const explicitMinor = Math.abs(parseMinor(opts.discountAmount ?? 0));
  const discountMinor = Math.min(
    Math.max(0, discountableMinor),
    discountRate > 0 ? Math.round((discountableMinor * discountRate) / 100) : explicitMinor,
  );

  const lineDiscountMinor = spreadDiscountMinor(lineMinor, discountMinor, canDiscount);
  const lineBaseMinor = lineMinor.map((m, i) => m - lineDiscountMinor[i]);

  const tax1Minor: number[] = [];
  const tax2Minor: number[] = [];
  lines.forEach((l, i) => {
    const taxable = lineBaseMinor[i];
    const t1 = lineTaxMinor(taxable, finite(l.taxRate1));
    const t2 = lineTaxMinor(l.compoundedTax ? taxable + t1 : taxable, finite(l.taxRate2));
    tax1Minor.push(t1);
    tax2Minor.push(t2);
  });
  const taxMinor = [...tax1Minor, ...tax2Minor].reduce((a, b) => a + b, 0);

  return {
    lineMinor,
    lineDiscountMinor,
    lineBaseMinor,
    tax1Minor,
    tax2Minor,
    subtotalMinor,
    discountMinor,
    taxMinor,
    totalMinor: Math.max(0, subtotalMinor - discountMinor + taxMinor),
  };
}

/**
 * Which tax on a line compounds, from the taxes' Compound setting (FreshBooks: "compound taxes are
 * calculated on top of primary taxes"). A line carries up to two taxes and, as in FreshBooks' line
 * model (`compounded_tax`), only the second can compound: it is charged on the line plus the first.
 *
 *  - a compound second tax over a primary first tax compounds;
 *  - a compound first tax over a primary second tax is moved to second (`swap`) and compounds;
 *  - a compound tax on its own, or two compound taxes, has no primary tax to sit on: it is charged
 *    on the line, like any tax.
 */
export function lineCompounding(
  line: { taxName1?: string | null; taxName2?: string | null },
  isCompound: (taxName: string) => boolean,
): { swap: boolean; compounded: boolean } {
  const name1 = line.taxName1?.trim();
  const name2 = line.taxName2?.trim();
  if (!name1 || !name2) return { swap: false, compounded: false };
  const c1 = isCompound(name1);
  const c2 = isCompound(name2);
  if (c1 === c2) return { swap: false, compounded: false };
  return { swap: c1, compounded: true };
}

/** A case-insensitive lookup of the configured taxes marked Compound, by name. */
export function compoundTaxLookup(
  taxes: ReadonlyArray<{ name?: string | null; compound?: boolean | number | null }>,
): (taxName: string) => boolean {
  const names = new Set(
    taxes
      .filter((t) => Boolean(t.compound) && t.name?.trim())
      .map((t) => t.name!.trim().toLowerCase()),
  );
  return (taxName) => names.has(taxName.trim().toLowerCase());
}

/**
 * Up to two taxes added on top of a pre-tax amount (an expense entered before tax), each from its
 * percent and rounded to the cent, half away from zero. A compound tax beside a primary tax
 * (lineCompounding) is charged on the amount plus the primary tax.
 */
export function taxesOnAmountMinor(
  subtotalMinor: number,
  taxes: ReadonlyArray<{ name?: string | null; percent: unknown }>,
  isCompound: (taxName: string) => boolean = () => false,
): number[] {
  const { swap, compounded } = lineCompounding(
    { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
    isCompound,
  );
  const out = taxes.map((t) => lineTaxMinor(subtotalMinor, finite(t.percent)));
  if (compounded && taxes.length === 2) {
    const [primary, compound] = swap ? [1, 0] : [0, 1];
    out[compound] = lineTaxMinor(subtotalMinor + out[primary], finite(taxes[compound].percent));
  }
  return out;
}
