/**
 * Cash-basis allocation of split payments (#172). The rules checked, for many payment schedules:
 *  - every payment's net plus tax is exactly the payment (so each period ties to the cash);
 *  - a fully paid document carries exactly its net and its tax;
 *  - adjacent periods add up to the combined report (each period starts where the earlier
 *    payments left off), however the payments were entered, deleted, back-dated or refunded.
 * All assertions are in integer cents. Fictional data only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { creditNotes, payments } from "../../db/schema";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { allocateCash, cumulativeShareMinor, stepTaxPartsMinor } from "./cash-allocation";
import type { CashEntry } from "./cash-allocation";
import { runReport } from "./reports";
import { executeResourceAction } from "./resources";

/** A small seeded random number generator (mulberry32), so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, int };
}

/** Split `total` cents into `k` positive parts. */
function partition(r: ReturnType<typeof rng>, total: number, k: number): number[] {
  const cuts = new Set<number>();
  while (cuts.size < Math.min(k, total) - 1) cuts.add(r.int(1, total - 1));
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), total];
  return sorted.slice(1).map((v, i) => v - sorted[i]);
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("allocateCash", () => {
  it("pays 105.00 (100.00 + 5.00 tax) in three 35.00 parts as exactly 100.00 and 5.00", () => {
    const doc = allocateCash(10500, 10000, [
      { id: "c", date: "2026-03-31", amountMinor: 3500 },
      { id: "a", date: "2026-01-31", amountMinor: 3500 },
      { id: "b", date: "2026-02-28", amountMinor: 3500 },
    ]);
    expect(doc.steps.map((s) => [s.id, s.netMinor, s.taxMinor])).toEqual([
      ["a", 3333, 167],
      ["b", 3334, 166],
      ["c", 3333, 167],
    ]);
  });

  it("orders by date, then id, whatever order the payments come in", () => {
    const entries: CashEntry[] = [
      { id: "p2", date: "2026-01-05", amountMinor: 1001 },
      { id: "p1", date: "2026-01-05", amountMinor: 999 },
      { id: "p0", date: "2026-01-06", amountMinor: 1 },
    ];
    const a = allocateCash(2001, 1907, entries);
    const b = allocateCash(2001, 1907, [...entries].reverse());
    expect(a).toEqual(b);
    expect(a.steps.map((s) => s.id)).toEqual(["p1", "p2", "p0"]);
  });

  it("treats a document with no total, or no tax, as all net", () => {
    expect(
      allocateCash(0, 0, [{ id: "x", date: "2026-01-01", amountMinor: 123 }]).steps[0],
    ).toEqual(expect.objectContaining({ netMinor: 123, taxMinor: 0 }));
    expect(
      allocateCash(500, 500, [{ id: "x", date: "2026-01-01", amountMinor: 333 }]).steps[0],
    ).toEqual(expect.objectContaining({ netMinor: 333, taxMinor: 0 }));
  });

  it("capped at the total (invoices): what is paid beyond it is excess, not net or tax", () => {
    const doc = allocateCash(
      10500,
      10000,
      [
        { id: "a", date: "2026-01-31", amountMinor: 3500 },
        { id: "b", date: "2026-02-28", amountMinor: 9000 },
        { id: "c", date: "2026-03-31", amountMinor: 500 },
      ],
      { capAtTotal: true },
    );
    expect(doc.steps.map((s) => [s.allocatedMinor, s.excessMinor, s.netMinor, s.taxMinor])).toEqual(
      [
        [3500, 0, 3333, 167],
        [7000, 2000, 6667, 333],
        [0, 500, 0, 0],
      ],
    );
    const r = rng(68);
    for (let n = 0; n < 500; n++) {
      const net = r.int(1, 100_000);
      const gross = net + r.int(0, 20_000);
      const parts = partition(r, gross + r.int(0, 5000), r.int(1, 6));
      const capped = allocateCash(
        gross,
        net,
        parts.map((amountMinor, i) => ({ id: `p${i}`, date: "2026-01-01", amountMinor })),
        { capAtTotal: true },
      );
      const ctx = JSON.stringify({ net, gross, parts });
      expect(sum(capped.steps.map((s) => s.allocatedMinor)), ctx).toBe(gross);
      expect(sum(capped.steps.map((s) => s.netMinor)), ctx).toBe(net);
      for (const st of capped.steps)
        expect(st.netMinor + st.taxMinor + st.excessMinor, ctx).toBe(st.amountMinor);
    }
  });

  it("rounds very large amounts without losing precision", () => {
    const gross = 9_007_199_254_740; // ~90 billion
    expect(cumulativeShareMinor(gross - 1, gross, gross)).toBe(gross - 1);
    expect(cumulativeShareMinor(1, 2, 1)).toBe(1); // half a cent rounds away from zero
    expect(cumulativeShareMinor(1, 2, -1)).toBe(-1);
  });

  it("holds the rules for 2,000 random schedules with refunds, overpayments and split taxes", () => {
    const r = rng(172);
    for (let n = 0; n < 2000; n++) {
      const net = r.int(1, 500_000);
      const taxA = r.int(0, Math.ceil(net * 0.15));
      const taxB = r.next() < 0.5 ? 0 : r.int(0, Math.ceil(net * 0.1));
      const gross = net + taxA + taxB;
      const parts = partition(r, gross, r.int(1, 8));
      const entries: CashEntry[] = parts.map((amountMinor, i) => ({
        id: `p${i}`,
        date: `2026-0${r.int(1, 6)}-1${r.int(0, 9)}`,
        amountMinor,
      }));
      // Sometimes overpay, then refund the overpayment (a negative entry) later.
      const extra = r.next() < 0.3 ? r.int(1, 5000) : 0;
      if (extra) {
        entries.push({ id: "over", date: "2026-06-20", amountMinor: extra });
        entries.push({ id: "refund", date: "2026-06-25", amountMinor: -extra });
      }
      const doc = allocateCash(gross, net, entries);
      const ctx = JSON.stringify({ n, net, taxA, taxB, entries });
      for (const st of doc.steps) {
        expect(st.netMinor + st.taxMinor, ctx).toBe(st.amountMinor);
        const taxParts = stepTaxPartsMinor(doc, st, [taxA, taxB]);
        expect(sum(taxParts), ctx).toBe(st.taxMinor);
      }
      // Fully settled: exactly the document's net and each tax.
      expect(sum(doc.steps.map((s) => s.netMinor)), ctx).toBe(net);
      const tA = sum(doc.steps.map((s) => stepTaxPartsMinor(doc, s, [taxA, taxB])[0]));
      expect([tA, sum(doc.steps.map((s) => s.taxMinor)) - tA], ctx).toEqual([taxA, taxB]);
      // Any period: its steps' net is the change in the rounded cumulative net over the period.
      const cut = `2026-0${r.int(1, 6)}-15`;
      const early = doc.steps.filter((s) => s.date < cut);
      const paidEarly = sum(early.map((s) => s.amountMinor));
      expect(sum(early.map((s) => s.netMinor)), ctx).toBe(
        cumulativeShareMinor(net, gross, paidEarly),
      );
    }
  });
});

// ---- Through the reports: cash Profit and Loss and cash Sales Tax Summary ----

let app: ReturnType<typeof createTestApp>;
const cents = (v: unknown) => {
  if (v == null || !Number.isFinite(Number(v))) throw Error("Missing money value");
  return Math.round(Number(v) * 100) || 0;
};
const money = (c: number) => (c / 100).toFixed(2);

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
const create = (what: string, body: unknown) => api("POST", "resources/" + what, body);

let client: string;
let vendor: string;
beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      currency: "CAD",
      country: "CA",
      timezone: "America/Vancouver",
      province: "British Columbia",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await create("taxes", { name: "GST", amount: "5", recoverable: true });
  await create("taxes", { name: "PST", amount: "7", recoverable: true });
  client = (await create("clients", { organization: "Acme Inc.", currencyCode: "CAD" })).sourceId;
  vendor = (await create("billVendors", { name: "Example Supplier", currencyCode: "CAD" }))
    .sourceId;
});
afterEach(() => app.close());

const MONTHS = [
  ["2026-01-01", "2026-01-31"],
  ["2026-02-01", "2026-02-28"],
  ["2026-03-01", "2026-03-31"],
] as const;
const WHOLE = ["2026-01-01", "2026-03-31"] as const;

function cashTotals(side: "sale" | "purchase", [start, end]: readonly [string, string]) {
  const opts = { currency: "CAD", method: "cash", start, end, asOf: end };
  const card = (kind: string, label: string) =>
    cents(runReport(app.db, kind, opts).summaryCards?.find((c) => c.label === label)?.value);
  return side === "sale"
    ? {
        net: card("profit-loss", "Total Income"),
        tax: card("tax-summary", "Taxes Billed (Sales)"),
      }
    : {
        net: card("profit-loss", "Total Expenses"),
        tax: card("tax-summary", "Taxes Paid (Expenses)"),
      };
}

/** A sale (GST, and PST when `pst`) of `netMinor` cents; returns its id and its tax. */
async function sale(netMinor: number, pst = true) {
  const inv = await create("invoices", {
    clientSourceId: client,
    createDate: "2026-01-01",
    dueDate: "2026-01-01",
    status: "sent",
    currencyCode: "CAD",
    lines: [
      {
        name: "Example product",
        qty: 1,
        unitCost: netMinor / 100,
        taxName1: "GST",
        taxPercent1: 5,
        ...(pst ? { taxName2: "PST", taxPercent2: 7 } : {}),
      },
    ],
  });
  return { id: inv.sourceId as string, gross: cents(inv.amount) };
}
const pay = (invoiceSourceId: string, c: number, date: string) =>
  create("payments", { invoiceSourceId, amount: c / 100, date, type: "Bank Transfer" });

async function purchase(netMinor: number, taxMinor: number) {
  const b = await create("bills", {
    vendorSourceId: vendor,
    title: "Example Supplier",
    bill_number: "B-1",
    category: "Supplies",
    currencyCode: "CAD",
    currency: "CAD",
    status: "unpaid",
    issue_date: "2026-01-01",
    due_date: "2026-01-01",
    subtotal: money(netMinor),
    tax: money(taxMinor),
    amount: money(netMinor + taxMinor),
    taxName: "GST",
  });
  return b.sourceId as string;
}
const payBill = (billSourceId: string, c: number, date: string) =>
  create("billPayments", {
    billSourceId,
    vendorSourceId: vendor,
    currencyCode: "CAD",
    date,
    amount: money(c),
    type: "Bank Transfer",
  });

/** Each month's net + tax is that month's cash, and the months add up to the whole quarter. */
function expectTies(side: "sale" | "purchase", cashByMonth: number[]) {
  const months = MONTHS.map((m) => cashTotals(side, m));
  const whole = cashTotals(side, WHOLE);
  const ctx = JSON.stringify({ months, whole, cashByMonth });
  expect(
    months.map((m) => m.net + m.tax),
    ctx,
  ).toEqual(cashByMonth);
  expect({ net: sum(months.map((m) => m.net)), tax: sum(months.map((m) => m.tax)) }, ctx).toEqual(
    whole,
  );
  return whole;
}

const randomDate = (r: ReturnType<typeof rng>) => {
  const m = r.int(0, 2);
  return { m, date: `2026-0${m + 1}-${String(r.int(1, 28)).padStart(2, "0")}` };
};

describe("cash reports with split payments", () => {
  it("random sale schedules (GST + PST): every month ties to cash, months sum to the quarter, settled sales keep their net and tax", async () => {
    const r = rng(2026);
    const expected = { net: 0, tax: 0 };
    const cashByMonth = [0, 0, 0];
    for (let n = 0; n < 12; n++) {
      const net = r.int(100, 200_000);
      const { id, gross } = await sale(net);
      expected.net += net;
      expected.tax += gross - net;
      // Entered in random order, so later entries are often back-dated.
      for (const part of partition(r, gross, r.int(1, 5))) {
        const { m, date } = randomDate(r);
        await pay(id, part, date);
        cashByMonth[m] += part;
      }
    }
    expect(expectTies("sale", cashByMonth)).toEqual(expected);
  });

  it("random bill schedules: every month ties to cash, months sum to the quarter, settled bills keep their cost and tax", async () => {
    const r = rng(160);
    const expected = { net: 0, tax: 0 };
    const cashByMonth = [0, 0, 0];
    for (let n = 0; n < 12; n++) {
      const net = r.int(100, 200_000);
      const tax = Math.round(net * 0.05);
      const id = await purchase(net, tax);
      expected.net += net;
      expected.tax += tax;
      for (const part of partition(r, net + tax, r.int(1, 5))) {
        const { m, date } = randomDate(r);
        await payBill(id, part, date);
        cashByMonth[m] += part;
      }
    }
    expect(expectTies("purchase", cashByMonth)).toEqual(expected);
  });

  it("a deleted payment drops out, and the rest re-allocate to exactly the sale's net and tax", async () => {
    const { id, gross } = await sale(10000, false);
    await pay(id, 3500, "2026-01-31");
    const extra = await pay(id, 1, "2026-02-15");
    await pay(id, 3500, "2026-02-28");
    await pay(id, 3500, "2026-03-31");
    await api("DELETE", "resources/payments/" + extra.sourceId);
    expect(gross).toBe(10500);
    expect(expectTies("sale", [3500, 3500, 3500])).toEqual({ net: 10000, tax: 500 });
  });

  it("a back-dated payment takes its place in date order", async () => {
    const { id } = await sale(10000, false);
    await pay(id, 3500, "2026-03-31");
    await pay(id, 3500, "2026-02-28");
    const before = cashTotals("sale", MONTHS[2]);
    await pay(id, 3500, "2026-01-31");
    expect(expectTies("sale", [3500, 3500, 3500])).toEqual({ net: 10000, tax: 500 });
    // March is now the third payment (33.33 + 1.67) rather than the first two's remainder.
    expect(cashTotals("sale", MONTHS[2])).toEqual({ net: 3333, tax: 167 });
    expect(before.net + before.tax).toBe(3500);
  });

  it("an overpayment is client credit, not income or tax, and refunding it only settles the credit", async () => {
    const { id } = await sale(10000, false);
    await pay(id, 3500, "2026-01-31");
    await pay(id, 9000, "2026-02-28"); // 20.00 over the 105.00 total
    expect(ledgerTie(MONTHS[1][1])).toEqual({ income: 10500, clientCredits: 2000, cash: 12500 });
    await executeResourceAction(
      app.db,
      "creditNotes",
      overpaymentCredit().sourceId,
      "refund_credit",
      {
        amount: 20,
        date: "2026-03-10",
        method: "Check",
      },
    );
    // Only the 70.00 that pays the invoice counts in February; the refund isn't income.
    expect(expectTies("sale", [3500, 7000, 0])).toEqual({ net: 10000, tax: 500 });
    expect(ledgerTie(WHOLE[1])).toEqual({ income: 10500, clientCredits: 0, cash: 10500 });
  });

  it("an overpayment credit counts once, when it pays another invoice", async () => {
    // Invoice A (100.00 + 5.00 GST) is paid 125.00: 20.00 becomes credit.
    const a = await sale(10000, false);
    await pay(a.id, 12500, "2026-01-15");
    expect(ledgerTie(MONTHS[0][1])).toEqual({ income: 10500, clientCredits: 2000, cash: 12500 });
    // Invoice B (100.00 + 5.00 GST): 35.00 cash, 20.00 from that credit, 50.00 cash.
    const b = await sale(10000, false);
    await pay(b.id, 3500, "2026-02-10");
    await applyCredit(b.id, 20, "2026-02-20");
    await pay(b.id, 5000, "2026-03-05");
    // The credit is income in February, when it pays B; it wasn't in January.
    expect(expectTies("sale", [10500, 5500, 5000])).toEqual({ net: 20000, tax: 1000 });
    expect(ledgerTie(WHOLE[1])).toEqual({ income: 21000, clientCredits: 0, cash: 21000 });
  });

  it("a payment from a credit note isn't cash and doesn't count", async () => {
    await create("creditNotes", {
      clientSourceId: client,
      currencyCode: "CAD",
      amount: 10,
      date: "2026-01-02",
    });
    const { id } = await sale(10000, false);
    await pay(id, 3500, "2026-01-31");
    await applyCredit(id, 10, "2026-02-10");
    await pay(id, 3500, "2026-02-28");
    await pay(id, 2500, "2026-03-31");
    // 95.00 of cash; the 10.00 from the credit note keeps its place in the order but isn't counted.
    const whole = expectTies("sale", [3500, 3500, 2500]);
    expect(whole.net + whole.tax).toBe(9500);
  });
});

/** The overpayment credit (there's only one in these tests). */
function overpaymentCredit() {
  const [cn] = app.db
    .select()
    .from(creditNotes)
    .all()
    .filter((c) => c.creditType === "overpayment");
  return cn;
}

/** Pay an invoice from the client's credit, dated `date`. */
async function applyCredit(invoiceSourceId: string, amount: number, date: string) {
  const res = (await executeResourceAction(app.db, "invoices", invoiceSourceId, "apply_credit", {
    amount,
  })) as unknown as { payment: { sourceId: string } };
  app.db.update(payments).set({ date }).where(eq(payments.sourceId, res.payment.sourceId)).run();
}

/**
 * From the start of the quarter to `end`: cash-basis income plus tax billed, the Client Credits
 * liability and cash from the trial balance (sales only, so cash = income + tax + credits).
 */
function ledgerTie(end: string) {
  const { net, tax } = cashTotals("sale", [WHOLE[0], end]);
  const revenue = cents(
    runReport(app.db, "revenue-by-client", {
      currency: "CAD",
      method: "cash",
      start: WHOLE[0],
      end,
      asOf: end,
    }).summaryCards?.find((c) => c.label === "Total Revenue")?.value,
  );
  expect(revenue, "Revenue by Client agrees with the Profit and Loss").toBe(net);
  const rows = runReport(app.db, "trial-balance", {
    currency: "CAD",
    start: WHOLE[0],
    end,
    asOf: end,
  }).rows;
  const balance = (prefix: string) =>
    sum(
      rows
        .filter((r) => r.label.startsWith(prefix + " ("))
        .map((r) => cents(r.cells[1]) - cents(r.cells[2])),
    );
  const out = {
    income: net + tax,
    clientCredits: 0 - balance("Client Credits"),
    cash: balance("Cash"),
  };
  expect(out.income + out.clientCredits, JSON.stringify(out)).toBe(out.cash);
  return out;
}
