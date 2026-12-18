// After an AI categorization run (Settings → AI) the Expense Auto-Categorizer's stats and the expense
// lists showed the old numbers until they went stale: the run didn't refresh them.
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vite-plus/test";
import { EXPENSE_CATEGORIZER_STATS_KEY, EXPENSE_CATEGORY_CHANGE_KEYS } from "./expense-query-keys";

describe("expense category change keys", () => {
  it("mark the categorizer stats, expense lists, details and dashboard stale", async () => {
    const qc = new QueryClient();
    const cached = [
      [...EXPENSE_CATEGORIZER_STATS_KEY],
      ["expenses", ""],
      ["expenses", "?category=Travel"],
      ["expense-detail", "exp-1"],
      ["dashboard", "summary"],
    ];
    for (const key of cached) qc.setQueryData(key, { n: 1 });
    qc.setQueryData(["invoices"], { n: 1 });

    await Promise.all(
      EXPENSE_CATEGORY_CHANGE_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey })),
    );

    for (const key of cached)
      expect(qc.getQueryState(key)?.isInvalidated, key.join("/")).toBe(true);
    expect(qc.getQueryState(["invoices"])?.isInvalidated).toBe(false);
  });
});
