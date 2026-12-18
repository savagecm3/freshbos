/**
 * Point-in-time reports show balances "as of" a single date instead of activity over
 * a range. Keep in sync with AS_OF_REPORTS in src/server/repositories/reports.ts.
 */
export const AS_OF_REPORT_IDS = new Set([
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
]);

export const isAsOfReport = (reportId: string): boolean => AS_OF_REPORT_IDS.has(reportId);

/** Reports whose figures change between the accrual and cash methods; the others ignore it. */
export const METHOD_REPORT_IDS = new Set([
  "profit-loss",
  "tax-summary",
  "tax-payments",
  "revenue-by-client",
]);

export const usesAccountingMethod = (reportId: string): boolean => METHOD_REPORT_IDS.has(reportId);
