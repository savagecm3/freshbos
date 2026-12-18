import type { DatabaseClient } from "../../db/client";
import { journalEntryAccounts, journalEntryDetails } from "../../db/schema";

/**
 * Default chart of accounts for a fresh install. Seeded only when the business
 * has no accounts and no ledger lines at all (i.e. nothing was imported), so a
 * new user can post journal entries and the ledger reports have real accounts.
 * Seeded rows use the `default-<number>` source ID and `custom = false`.
 */
export const DEFAULT_CHART_OF_ACCOUNTS: Array<{ number: string; name: string; type: string }> = [
  { number: "1000", name: "Cash", type: "asset" },
  { number: "1200", name: "Accounts Receivable", type: "asset" },
  { number: "1500", name: "Equipment", type: "asset" },
  { number: "2000", name: "Accounts Payable", type: "liability" },
  { number: "2200", name: "Sales Taxes Payable", type: "liability" },
  { number: "2300", name: "Client Credits", type: "liability" },
  { number: "3000", name: "Owner's Equity", type: "equity" },
  { number: "3900", name: "Retained Earnings", type: "equity" },
  { number: "4000", name: "Sales", type: "income" },
  { number: "4900", name: "Other Income", type: "income" },
  { number: "5000", name: "Cost of Goods Sold", type: "expense" },
  { number: "6000", name: "Operating Expenses", type: "expense" },
];

export function ensureDefaultChartOfAccounts(db: DatabaseClient, currencyCode: string): void {
  const hasAccount =
    db.select({ id: journalEntryAccounts.id }).from(journalEntryAccounts).limit(1).all().length > 0;
  if (hasAccount) return;
  const hasLedger =
    db.select({ id: journalEntryDetails.id }).from(journalEntryDetails).limit(1).all().length > 0;
  if (hasLedger) return;
  const now = new Date().toISOString();
  for (const a of DEFAULT_CHART_OF_ACCOUNTS) {
    const sourceId = `default-${a.number}`;
    db.insert(journalEntryAccounts)
      .values({
        sourceId,
        accountNumber: a.number,
        name: a.name,
        accountName: a.name,
        accountType: a.type,
        balance: "0.00",
        currencyCode,
        custom: false,
        createdAt: now,
        subAccountsJson: [],
        rawJson: {
          id: sourceId,
          account_name: a.name,
          account_number: a.number,
          account_type: a.type,
          seeded: true,
        },
      })
      .onConflictDoNothing()
      .run();
  }
}
