/**
 * Cash-basis allocation (#172): how each payment on an invoice or bill splits into its pre-tax
 * amount and its tax, in integer minor units.
 *
 * Rounding each payment on its own loses or gains cents: three payments of 35.00 on a 105.00
 * invoice (100.00 + 5.00 tax) give 33.33 income each, 99.99 in all. Instead, the payments on a
 * document are put in a stable order (date, then id) and each one takes the change in the
 * rounded cumulative amount:
 *
 *   cumulative net after a payment = round(net × paid so far / total)
 *   payment's net = cumulative net after − cumulative net before;  its tax = payment − its net
 *
 * So every payment's net plus tax is exactly the payment, a fully paid document carries exactly
 * its net and tax, and because each payment's share depends only on the payments before it, any
 * date range starts from the position the earlier payments left: adjacent periods add up to the
 * combined report. A deleted payment simply isn't in the order. On an invoice, what is paid
 * beyond its total is an overpayment: client credit (a liability), not income or tax. The Profit and Loss, the Sales Tax Summary and the
 * dashboard all read these allocations, so they agree to the cent.
 */

export type CashEntry = {
  /** Unique within the document; breaks ties between entries on the same date. */
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Signed: a payment is positive, a refund negative. */
  amountMinor: number;
};

export type CashStep = CashEntry & {
  /** Amount paid toward the document's total before and after this entry. */
  beforeMinor: number;
  afterMinor: number;
  /** The part of this entry that pays the document (all of it, unless the document is capped). */
  allocatedMinor: number;
  /** The part paid beyond the document's total (capped documents only): not net and not tax. */
  excessMinor: number;
  /** This entry's pre-tax share and its tax share (netMinor + taxMinor === allocatedMinor). */
  netMinor: number;
  taxMinor: number;
};

export type CashDocument = {
  /** The document's total (net + tax) and its pre-tax amount, in minor units. */
  grossMinor: number;
  netMinor: number;
  steps: CashStep[];
};

/** a × b / c, rounded half away from zero, without losing precision on large values. */
function mulDivRound(a: number, b: number, c: number): number {
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(c);
  const neg = num < 0n !== den < 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const q = (n * 2n + d) / (d * 2n);
  return Number(neg ? -q : q);
}

/** The share of `partMinor` (a part of `grossMinor`) that `positionMinor` paid so far carries. */
export function cumulativeShareMinor(
  partMinor: number,
  grossMinor: number,
  positionMinor: number,
): number {
  if (grossMinor <= 0) return 0;
  return mulDivRound(partMinor, positionMinor, grossMinor);
}

/** The share of `partMinor` one step carries: the change in its cumulative share. */
export function stepShareMinor(
  partMinor: number,
  grossMinor: number,
  step: Pick<CashStep, "beforeMinor" | "afterMinor">,
): number {
  return (
    cumulativeShareMinor(partMinor, grossMinor, step.afterMinor) -
    cumulativeShareMinor(partMinor, grossMinor, step.beforeMinor)
  );
}

const byDateThenId = (a: CashEntry, b: CashEntry) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Allocate a document's payments. With no positive total, or no tax, each payment is all net.
 * The pre-tax amount is kept between 0 and the total.
 *
 * `capAtTotal` (invoices): only what pays the document, up to its total, is allocated. What is
 * paid beyond it is the step's `excessMinor`: an overpayment, which becomes client credit (a
 * liability, #68), so it is neither income nor tax. Without it (bills), every payment is
 * allocated at the document's ratio.
 */
export function allocateCash(
  grossMinor: number,
  netMinor: number,
  entries: CashEntry[],
  opts: { capAtTotal?: boolean } = {},
): CashDocument {
  const net = grossMinor > 0 ? Math.min(grossMinor, Math.max(0, netMinor)) : 0;
  const counted = (paid: number) =>
    opts.capAtTotal ? Math.min(Math.max(grossMinor, 0), Math.max(0, paid)) : paid;
  let paid = 0;
  const steps: CashStep[] = [...entries].sort(byDateThenId).map((e) => {
    const beforeMinor = counted(paid);
    paid += e.amountMinor;
    const afterMinor = counted(paid);
    const allocatedMinor = afterMinor - beforeMinor;
    const step = {
      ...e,
      beforeMinor,
      afterMinor,
      allocatedMinor,
      excessMinor: e.amountMinor - allocatedMinor,
      netMinor: 0,
      taxMinor: 0,
    };
    step.netMinor = grossMinor > 0 ? stepShareMinor(net, grossMinor, step) : allocatedMinor;
    step.taxMinor = allocatedMinor - step.netMinor;
    return step;
  });
  return { grossMinor, netMinor: net, steps };
}

/**
 * Split one step's tax over the document's tax lines (`partsMinor`, e.g. GST and PST), each by
 * its own cumulative share. When the parts add up to the document's tax, the last part takes the
 * remainder, so the parts add up to the step's tax exactly.
 */
export function stepTaxPartsMinor(
  doc: CashDocument,
  step: CashStep,
  partsMinor: number[],
): number[] {
  const shares = partsMinor.map((p) => stepShareMinor(p, doc.grossMinor, step));
  const total = partsMinor.reduce((s, p) => s + p, 0);
  if (shares.length > 0 && doc.grossMinor > 0 && total === doc.grossMinor - doc.netMinor) {
    const others = shares.slice(0, -1).reduce((s, v) => s + v, 0);
    shares[shares.length - 1] = step.taxMinor - others;
  }
  return shares;
}
