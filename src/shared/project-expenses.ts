// A project's billable expenses as invoice lines, for "Generate Invoice" on a project. Shared by the
// server (src/server/ops/projects.ts) and the app, so both bill the same lines.
import { fromMinor, toMinor } from "./business";

/** An expense row as the expenses table (or GET /api/expenses) gives it. */
export type ProjectExpenseRow = {
  source_id?: string | null;
  sourceId?: string | null;
  project_source_id?: string | null;
  invoice_source_id?: string | null;
  billable?: boolean | number | null;
  visibility_state?: number | null;
  status?: number | null;
  currency_code?: string | null;
  amount?: string | number | null;
  markup_percent?: string | number | null;
  vendor?: string | null;
  category_name?: string | null;
  date?: string | null;
  notes?: string | null;
};

/**
 * One invoice line per unbilled billable expense of the project in the invoice currency: the
 * expense total plus its markup. The server marks each expense billed when the invoice is created.
 * `otherCurrency` counts the project's billable expenses in another currency (left off).
 */
export function billableExpenseLines(
  expenses: ProjectExpenseRow[],
  projectSourceId: string,
  currency: string,
) {
  const rows = expenses.filter(
    (e) =>
      String(e.project_source_id ?? "") === projectSourceId &&
      Boolean(e.billable) &&
      Number(e.visibility_state ?? 0) === 0 &&
      Number(e.status ?? 0) < 2 &&
      !e.invoice_source_id,
  );
  const inCurrency = rows.filter(
    (e) => String(e.currency_code ?? currency).toUpperCase() === currency.toUpperCase(),
  );
  const lines = inCurrency.map((e) => {
    const markup = Number(e.markup_percent ?? 0) || 0;
    const total = fromMinor(Math.round(toMinor(e.amount ?? 0) * (1 + markup / 100)));
    return {
      name: e.vendor || e.category_name || "Expense",
      description: [e.date, e.notes, markup > 0 ? `incl. ${markup}% markup` : ""]
        .filter(Boolean)
        .join(" · "),
      qty: 1,
      unitCost: total,
      modernTimeEntries: [] as string[],
      expenseSourceId: String(e.source_id ?? e.sourceId ?? ""),
    };
  });
  return { lines, otherCurrency: rows.length - inCurrency.length };
}
