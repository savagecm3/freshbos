/**
 * Query keys of what changes when expenses are (re)categorized: by an AI run, a reviewed AI
 * suggestion or the rule-based Expense Auto-Categorizer. Each is a prefix, so it refreshes every
 * query that starts with it.
 */
export const EXPENSE_CATEGORIZER_STATS_KEY = ["expense-categorizer-stats"] as const;

export const EXPENSE_CATEGORY_CHANGE_KEYS = [
  ["expenses"], // useExpenses: ["expenses", query]
  ["expense-detail"],
  ["resources", "expenses"],
  ["dashboard"],
  EXPENSE_CATEGORIZER_STATS_KEY,
] as const;
