/** Shapes shared by the Worker's email handler and the Durable Object's receipt inbox. */

/**
 * Key in an expense's raw JSON marking one created from an emailed receipt before drafts existed
 * (before migration 31). Cleared when someone saves the expense (src/server/ops/domain-expenses.ts);
 * the expense list shows it as "Review". New emailed receipts are drafts (`expense_drafts`) instead.
 */
export const REVIEW_FLAG = "receiptReview";

/** At most this many attachments are taken from one email. */
export const MAX_RECEIPT_ATTACHMENTS = 10;

export type InboundReceiptEmail = {
  /** The DMARC-checked `From:` address, or the envelope sender when the header has none. */
  from: string;
  subject: string | null;
  messageId: string | null;
  attachments: Array<{ filename: string; bytes: Uint8Array }>;
};

export type IngestResult =
  | {
      ok: true;
      /** Expense drafts created (receipt read), waiting for review. Not in the books yet. */
      drafts: string[];
      /** Receipts left in Uploads (not read: scanning off, unreadable or no total). */
      uploads: string[];
      duplicate?: boolean;
    }
  | { ok: false; reason: string };

/** `Jane <jane@example.com>` → `jane@example.com` (lowercase). */
export function normalizeAddress(value: string | null | undefined): string {
  const text = String(value ?? "").trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(text);
  return (angle ? angle[1] : text).trim().toLowerCase();
}
