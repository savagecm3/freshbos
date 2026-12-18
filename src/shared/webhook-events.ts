/**
 * Outbound webhook events (Settings → Webhooks), named the way FreshBooks names its webhook events:
 * `<noun>.<action>`, for example `invoice.create`, `time_entry.update` or `bill_vendor.delete`.
 * Plain data, shared by the server (src/server/webhooks) and the Settings page.
 */

export const WEBHOOK_ACTIONS = ["create", "update", "delete"] as const;
export type WebhookAction = (typeof WEBHOOK_ACTIONS)[number];

/** The record types that send webhooks: FreshBooks' event noun and Freshbos' resource name. */
export const WEBHOOK_RESOURCES = [
  { noun: "invoice", resource: "invoices", label: "Invoices" },
  { noun: "estimate", resource: "estimates", label: "Estimates" },
  { noun: "client", resource: "clients", label: "Clients" },
  { noun: "payment", resource: "payments", label: "Payments" },
  { noun: "credit_note", resource: "creditNotes", label: "Credit notes" },
  { noun: "recurring", resource: "recurringProfiles", label: "Recurring templates" },
  { noun: "expense", resource: "expenses", label: "Expenses" },
  { noun: "category", resource: "expenseCategories", label: "Expense categories" },
  { noun: "item", resource: "items", label: "Items" },
  { noun: "tax", resource: "taxes", label: "Taxes" },
  { noun: "project", resource: "projects", label: "Projects" },
  { noun: "service", resource: "services", label: "Services" },
  { noun: "time_entry", resource: "timeEntries", label: "Time entries" },
  { noun: "bill", resource: "bills", label: "Bills" },
  { noun: "bill_payment", resource: "billPayments", label: "Bill payments" },
  { noun: "bill_vendor", resource: "billVendors", label: "Vendors" },
] as const;

export type WebhookResource = (typeof WEBHOOK_RESOURCES)[number];
export type WebhookNoun = WebhookResource["noun"];

/** Every event a webhook can subscribe to, e.g. "invoice.create". */
export const WEBHOOK_EVENT_NAMES: readonly string[] = WEBHOOK_RESOURCES.flatMap((r) =>
  WEBHOOK_ACTIONS.map((a) => `${r.noun}.${a}`),
);

/** Sent by **Send test event**. Not subscribable: every webhook gets it when asked. */
export const WEBHOOK_TEST_EVENT = "webhook.test";

const BY_RESOURCE = new Map<string, WebhookResource>(WEBHOOK_RESOURCES.map((r) => [r.resource, r]));
const BY_NOUN = new Map<string, WebhookResource>(WEBHOOK_RESOURCES.map((r) => [r.noun, r]));

export function webhookResourceFor(resource: string): WebhookResource | undefined {
  return BY_RESOURCE.get(resource);
}

export function webhookResourceForNoun(noun: string): WebhookResource | undefined {
  return BY_NOUN.get(noun);
}

/**
 * Normalises a subscription list: "invoice" (FreshBooks' shorthand for every invoice event) expands
 * to invoice.create, invoice.update and invoice.delete; "*" is every event. Returns the known event
 * names, sorted, and the entries it didn't recognise.
 */
export function normalizeWebhookEvents(input: readonly string[]): {
  events: string[];
  unknown: string[];
} {
  const out = new Set<string>();
  const unknown: string[] = [];
  for (const raw of input) {
    const name = String(raw).trim();
    if (!name) continue;
    if (name === "*") {
      for (const e of WEBHOOK_EVENT_NAMES) out.add(e);
    } else if (BY_NOUN.has(name)) {
      for (const a of WEBHOOK_ACTIONS) out.add(`${name}.${a}`);
    } else if (WEBHOOK_EVENT_NAMES.includes(name)) {
      out.add(name);
    } else {
      unknown.push(name);
    }
  }
  return { events: WEBHOOK_EVENT_NAMES.filter((e) => out.has(e)), unknown };
}
