import type { DatabaseClient } from "../../db/client";
import { expenseCategories } from "../../db/schema";
import { createTypedResource } from "./resources";

/** Generic starter categories for a fresh install (editable; nothing country- or business-specific). */
export const DEFAULT_EXPENSE_CATEGORIES: Array<{ category: string; isCogs?: boolean }> = [
  { category: "Advertising & Marketing" },
  { category: "Bank Fees" },
  { category: "Cost of Goods Sold", isCogs: true },
  { category: "Equipment" },
  { category: "Insurance" },
  { category: "Meals & Entertainment" },
  { category: "Office Supplies" },
  { category: "Professional Services" },
  { category: "Rent" },
  { category: "Software & Subscriptions" },
  { category: "Telephone & Internet" },
  { category: "Travel" },
  { category: "Utilities" },
];

/**
 * Seeds the default expense categories when the business has none (a fresh install without an
 * import). Returns how many were created.
 */
export function ensureDefaultExpenseCategories(db: DatabaseClient): number {
  const hasAny =
    db.select({ id: expenseCategories.id }).from(expenseCategories).limit(1).all().length > 0;
  if (hasAny) return 0;
  for (const c of DEFAULT_EXPENSE_CATEGORIES) {
    createTypedResource(db, "expenseCategories", {
      category: c.category,
      isCogs: Boolean(c.isCogs),
    });
  }
  return DEFAULT_EXPENSE_CATEGORIES.length;
}
