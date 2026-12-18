// Compound taxes (FreshBooks: "compound taxes are calculated on top of primary taxes"), tax
// registration numbers and the client's tax ID on documents, and taxable sales counted once per line
// in the Sales Tax Summary.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { resetRateLimit } from "./services/auth-store";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

beforeEach(async () => {
  resetRateLimit("setup-ip:unknown");
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5", number: "GST-0001" });
  await api("POST", "resources/taxes", { name: "PST", amount: "7", compound: true });
});
afterEach(() => {
  app.close();
});

function report(kind: string) {
  return runReport(app.db, kind, {
    method: "accrual",
    currency: "CAD",
    start: "2026-11-01",
    end: "2026-11-30",
    asOf: "2026-11-30",
  });
}

function balance(account: string) {
  return report("trial-balance")
    .rows.filter((r) => r.label.startsWith(account + " ("))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
}

async function client(extra: Record<string, unknown> = {}) {
  return api("POST", "resources/clients", {
    organization: "Example Customer",
    currencyCode: "CAD",
    ...extra,
  });
}

const taxed = (tax1: string, pct1: number, tax2: string, pct2: number) => ({
  name: "Consulting",
  qty: 1,
  unitCost: 1000,
  taxName1: tax1,
  taxPercent1: pct1,
  taxName2: tax2,
  taxPercent2: pct2,
});

async function invoice(lines: unknown[], extra: Record<string, unknown> = {}) {
  const c = await client();
  const inv = await api("POST", "resources/invoices", {
    clientSourceId: c.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-06",
    dueDate: "2026-11-26",
    status: "sent",
    lines,
    ...extra,
  });
  return api("GET", `resources/invoices/${inv.sourceId}`);
}

it("charges a compound second tax on the line plus the first tax", async () => {
  const inv = await invoice([taxed("GST", 5, "PST", 7)]);
  expect(Number(inv.amount)).toBe(1123.5);
  const [l] = inv.lines;
  expect([Number(l.taxAmount1), Number(l.taxAmount2), Boolean(l.compoundedTax)]).toEqual([
    50,
    73.5,
    true,
  ]);
});

it("puts a compound tax chosen first second, on top of the primary tax", async () => {
  const inv = await invoice([taxed("PST", 7, "GST", 5)]);
  expect(Number(inv.amount)).toBe(1123.5);
  const [l] = inv.lines;
  expect([l.taxName1, l.taxName2, Number(l.taxAmount2)]).toEqual(["GST", "PST", 73.5]);
});

it("charges a compound tax on its own, or two non-compound taxes, on the line", async () => {
  const alone = await invoice([{ ...taxed("PST", 7, "", 0), taxName2: null }]);
  expect(Number(alone.amount)).toBe(1070);
  await api("POST", "resources/taxes", { name: "HST", amount: "2" });
  const both = await invoice([taxed("GST", 5, "HST", 2)]);
  expect(Number(both.amount)).toBe(1070);
});

it("keeps what a line says about compounding (API and stored lines)", async () => {
  const inv = await invoice([{ ...taxed("GST", 5, "PST", 7), compoundedTax: false }]);
  expect(Number(inv.amount)).toBe(1120);
  // A discount-only update re-uses the stored lines and keeps their compounding.
  await api("PUT", `resources/invoices/${inv.sourceId}`, { discountValue: "10" });
  const after = await api("GET", `resources/invoices/${inv.sourceId}`);
  expect(Number(after.amount)).toBe(900 + 45 + 63);
});

it("compounds on estimates, and an edited invoice compounds again", async () => {
  const c = await client();
  const est = await api("POST", "resources/estimates", {
    clientSourceId: c.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-06",
    lines: [taxed("GST", 5, "PST", 7)],
  });
  expect(Number((await api("GET", `resources/estimates/${est.sourceId}`)).amount)).toBe(1123.5);

  const inv = await invoice([taxed("GST", 5, "", 0)]);
  await api("PUT", `resources/invoices/${inv.sourceId}`, { lines: [taxed("GST", 5, "PST", 7)] });
  expect(Number((await api("GET", `resources/invoices/${inv.sourceId}`)).amount)).toBe(1123.5);
});

it("posts the compounded tax to the ledger and the Sales Tax Summary, counting taxable sales once", async () => {
  await invoice([taxed("GST", 5, "PST", 7), { ...taxed("GST", 5, "", 0), taxName2: null }]);
  expect(balance("Sales Taxes Payable")).toBe(-173.5);
  const summary = report("tax-summary");
  const row = (name: string) => summary.rows.find((r) => r.label.startsWith(name))!;
  // Each tax's row shows the sales it was charged on (GST on both lines, PST on one).
  expect([Number(row("GST").cells[1]), Number(row("GST").cells[2])]).toEqual([2000, 100]);
  expect([Number(row("PST").cells[1]), Number(row("PST").cells[2])]).toEqual([1000, 73.5]);
  // In total, each taxed line counts once: 2,000, not 3,000.
  const total = summary.rows.find((r) => r.label.startsWith("Net Tax Owing"))!;
  expect([Number(total.cells[1]), Number(total.cells[2])]).toEqual([2000, 173.5]);
});

it("compounds the taxes on an expense, entered before or after tax", async () => {
  const exp = (body: Record<string, unknown>) =>
    api("POST", "resources/expenses", {
      vendor: "Example Supplier",
      currencyCode: "CAD",
      date: "2026-11-10",
      taxName1: "GST",
      taxPercent1: "5",
      taxName2: "PST",
      taxPercent2: "7",
      ...body,
    });
  const before = await exp({ amount: 1000, taxInclusive: false });
  expect([Number(before.amount), before.compoundedTax]).toEqual([1123.5, true]);
  const after = await exp({ amount: 1123.5, taxInclusive: true });
  const row = await api("GET", `resources/expenses/${after.sourceId}`);
  expect(Number(row.amount)).toBe(1123.5);
  expect(row.taxes.map((t: { taxAmount: string }) => Number(t.taxAmount))).toEqual([50, 73.5]);
});

it("prints each tax's registration number and the client's tax ID on the invoice", async () => {
  const c = await client({ vat_name: "VAT", vat_number: "VAT-CLIENT-1" });
  const created = await api("POST", "resources/invoices", {
    clientSourceId: c.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-06",
    status: "sent",
    lines: [taxed("GST", 5, "PST", 7)],
  });
  const fetchDoc = async (path: string) => {
    const res = await app.app.request(`https://books.example.com${path}`, {
      headers: { Cookie: app.getCookie() },
    });
    expect(res.status).toBe(200);
    // PDF text strings escape their brackets: "GST \(5%\)".
    return Buffer.from(await res.arrayBuffer())
      .toString("latin1")
      .replaceAll(String.raw`\(`, "(")
      .replaceAll(String.raw`\)`, ")");
  };
  const html = await fetchDoc(`/api/invoices/${created.sourceId}/pdf`);
  const pdf = await fetchDoc(`/api/invoices/${created.sourceId}/pdf?download=1`);
  for (const doc of [html, pdf]) {
    expect(doc).toContain("GST (5% #GST-0001)");
    expect(doc).toContain("PST (7%)");
    expect(doc).toContain("VAT: VAT-CLIENT-1");
  }
  // The client portal gets the numbers to show beside each tax.
  const share = await app.request("GET", `/api/invoices/${created.sourceId}/share-link`);
  const portal = await app.request("GET", `/api/public/invoices/${share.json.token}`);
  expect(portal.json.data.business.taxNumbers).toEqual({ GST: "GST-0001" });
  expect(portal.json.data.invoice.vatNumber).toBe("VAT-CLIENT-1");

  // Settings → Tax → Show Tax Number on Invoices off hides them.
  await app.request("PUT", "/api/settings/finance", { showTaxNumberOnInvoices: false });
  expect(await fetchDoc(`/api/invoices/${created.sourceId}/pdf`)).not.toContain("GST-0001");
});
