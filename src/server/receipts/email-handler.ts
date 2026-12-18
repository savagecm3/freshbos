/**
 * Receipts emailed in: the Worker's `email()` handler (src/server.ts), for Cloudflare Email Routing.
 *
 * Route an address such as receipts@books.example.com to this Worker (docs/receipts.md). For each
 * message it:
 *   1. refuses mail over MAX_EMAIL_BYTES, and mail to another address when RECEIPTS_EMAIL is set,
 *   2. requires DMARC to pass, read from the `Authentication-Results` header Email Routing adds
 *      (so a forged `From:` can't post expenses as a team member),
 *   3. parses the MIME message (postal-mime) and passes the `From:` address and the attachments to
 *      the database Durable Object, which checks the sender is a team member (./inbox.ts).
 * Anything refused gets an SMTP rejection, so the sender sees a bounce explaining why.
 */
import PostalMime from "postal-mime";
import type { Email } from "postal-mime";
import { MAX_UPLOAD_BYTES } from "../file-storage";
import { MAX_RECEIPT_ATTACHMENTS, normalizeAddress } from "./types";
import type { InboundReceiptEmail, IngestResult } from "./types";

/** Whole-message limit. Email Routing itself accepts up to 25 MiB. */
export const MAX_EMAIL_BYTES = 20 * 1024 * 1024;

/** The parts of Cloudflare's `ForwardableEmailMessage` this handler uses. */
export type IncomingEmail = {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
};

export type ReceiptEmailDeps = {
  /** Hands the parsed receipt to the database Durable Object. */
  deliver(email: InboundReceiptEmail): Promise<IngestResult>;
  /** RECEIPTS_EMAIL: when set, mail to any other address is refused. */
  inboxAddress?: string | null;
  /** Local development only: Email Routing's `Authentication-Results` header isn't there. */
  skipDmarc?: boolean;
};

/**
 * True when the first `Authentication-Results` header was added by Cloudflare's MX
 * (`mx.cloudflare.net`) and records `dmarc=pass`. Later ones may come from the sender.
 */
export function dmarcPassed(headers: Email["headers"]): boolean {
  const first = headers.find((h) => h.key === "authentication-results");
  if (!first) return false;
  const value = first.value.trim();
  return /^mx\.cloudflare\.net\b/i.test(value) && /\bdmarc=pass\b/i.test(value);
}

function bytesOf(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** The parsed message in the shape the Durable Object takes, or a reason to refuse it. */
export function toInboundReceipt(
  parsed: Email,
  envelopeFrom: string,
): InboundReceiptEmail | { reject: string } {
  const header = parsed.from && "address" in parsed.from ? parsed.from.address : undefined;
  const from = normalizeAddress(header || envelopeFrom);
  if (!from) return { reject: "Missing sender address." };
  const attachments = parsed.attachments
    .filter((a) => !a.related)
    .map((a) => ({ filename: (a.filename ?? "receipt").slice(0, 200), bytes: bytesOf(a.content) }))
    .filter((a) => a.bytes.byteLength > 0 && a.bytes.byteLength <= MAX_UPLOAD_BYTES)
    .slice(0, MAX_RECEIPT_ATTACHMENTS);
  return {
    from,
    subject: parsed.subject ?? null,
    messageId: parsed.messageId ?? null,
    attachments,
  };
}

/** The `email()` handler. Never throws: failures become an SMTP rejection. */
export async function handleReceiptEmail(
  message: IncomingEmail,
  deps: ReceiptEmailDeps,
): Promise<void> {
  try {
    if (message.rawSize > MAX_EMAIL_BYTES) {
      message.setReject("Message too large: receipts can be up to 10 MB each, 20 MB in total.");
      return;
    }
    const inbox = normalizeAddress(deps.inboxAddress);
    if (inbox && normalizeAddress(message.to) !== inbox) {
      message.setReject("Unknown recipient.");
      return;
    }
    const parsed = await PostalMime.parse(message.raw);
    if (!deps.skipDmarc && !dmarcPassed(parsed.headers)) {
      message.setReject(
        "Sender authentication (DMARC) failed. Send receipts from your own mailbox, not through a forwarding service.",
      );
      return;
    }
    const inbound = toInboundReceipt(parsed, message.from);
    if ("reject" in inbound) {
      message.setReject(inbound.reject);
      return;
    }
    const result = await deps.deliver(inbound);
    if (!result.ok) message.setReject(result.reason);
  } catch (err) {
    console.error("[receipts] Could not process an emailed receipt", err);
    message.setReject("The receipt could not be processed. Try again, or upload it in the app.");
  }
}
