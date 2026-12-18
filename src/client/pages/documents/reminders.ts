// Late-payment reminders from the invoice pages (src/server/reminders).
import { apiSend } from "../../lib/api";

/** Sends a one-off reminder for an unpaid, sent invoice. Doesn't use up a scheduled one. */
export function sendInvoiceReminder(invoiceSourceId: string) {
  return apiSend(
    `/api/resources/invoices/${encodeURIComponent(invoiceSourceId)}/actions/send_reminder`,
    "POST",
    {},
  );
}

/** Whether an invoice list row can get a reminder: sent, unpaid, not archived or deleted. */
export function canSendReminder(inv: {
  status?: string | null;
  v3Status?: string | null;
  displayStatus?: string | null;
  outstanding?: unknown;
  amount?: unknown;
  visibilityState?: number | null;
}): boolean {
  if (Number(inv.visibilityState ?? 0) !== 0) return false;
  if (inv.displayStatus === "draft" || inv.v3Status === "draft" || inv.status === "draft")
    return false;
  return Number(inv.outstanding ?? inv.amount ?? 0) > 0;
}
