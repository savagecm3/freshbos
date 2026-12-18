// Dashboard figures that come from the server's report engine, so the dashboard and
// the reports always agree (income net of tax, same expense rules, same periods).
import { useQuery } from "@tanstack/react-query";
import { apiGet } from "../../lib/api";
import { fiscalMonthLabels, fiscalYearRange } from "../../../shared/fiscal-year";

type ReportRowLite = {
  label: string;
  cells: Array<string | number>;
  kind?: string;
  clickable?: boolean;
};
type ReportLite = { rows: ReportRowLite[]; currency: string };

/** Query string for fiscal year `year` (the year it starts in). */
function yearQuery(
  year: string,
  currency: string,
  startMonth: number,
  extra: Record<string, string> = {},
) {
  const qs = new URLSearchParams({ ...fiscalYearRange(year, startMonth), currency, ...extra });
  return qs.toString();
}

const num = (v: unknown) => {
  const x = typeof v === "number" ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** Twelve monthly values plus the total for a row of a full-year report (empty when missing). */
function monthly(row: ReportRowLite | undefined): { months: number[]; total: number } {
  if (!row) return { months: new Array(12).fill(0), total: 0 };
  const months = row.cells.slice(0, 12).map(num);
  while (months.length < 12) months.push(0);
  return { months, total: num(row.cells[row.cells.length - 1]) };
}

export type DashboardProfitLoss = {
  months: Array<{ label: string; income: number; expenses: number; net: number }>;
  totalIncome: number;
  totalExpenses: number;
  netProfit: number;
};

export function useProfitLossYear(
  year: string,
  currency: string,
  method: "accrual" | "cash",
  startMonth = 1,
) {
  return useQuery({
    queryKey: ["dashboard-pl", year, currency, method, startMonth],
    enabled: Boolean(year && currency),
    queryFn: async (): Promise<DashboardProfitLoss> => {
      const report = await apiGet<ReportLite>(
        `/api/reports/profit-loss?${yearQuery(year, currency, startMonth, { method })}`,
      );
      const find = (pred: (r: ReportRowLite) => boolean) => report.rows.find(pred);
      const income = monthly(find((r) => r.label === "Total Income"));
      const cogs = monthly(find((r) => r.label === "Cost of Goods Sold"));
      const expenses = monthly(find((r) => r.label === "Total Expenses"));
      const net = monthly(find((r) => r.kind === "total" && r.label.startsWith("Net Profit")));
      return {
        months: fiscalMonthLabels(startMonth).map((label, i) => ({
          label,
          income: income.months[i],
          expenses: cogs.months[i] + expenses.months[i],
          net: net.months[i],
        })),
        totalIncome: income.total,
        totalExpenses: cogs.total + expenses.total,
        netProfit: net.total,
      };
    },
  });
}

export type RevenueStream = { name: string; amount: number; pct: number };

export function useRevenueStreams(year: string, currency: string, startMonth = 1) {
  return useQuery({
    queryKey: ["dashboard-revenue-streams", year, currency, startMonth],
    enabled: Boolean(year && currency),
    queryFn: async (): Promise<{ list: RevenueStream[]; total: number }> => {
      const report = await apiGet<ReportLite>(
        `/api/reports/revenue-by-client?${yearQuery(year, currency, startMonth)}`,
      );
      const rows = report.rows
        .filter((r) => r.kind === "line" && r.clickable)
        .map((r) => ({ name: r.label, amount: num(r.cells[r.cells.length - 1]) }))
        .filter((r) => r.amount > 0);
      const total = rows.reduce((s, r) => s + r.amount, 0);
      const list = rows
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 5)
        .map((r) => ({ ...r, pct: total > 0 ? (r.amount / total) * 100 : 0 }));
      return { list, total };
    },
  });
}
