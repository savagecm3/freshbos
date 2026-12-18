import { z } from "zod";

/**
 * Input validation for the generic resource API (create/update). It checks the shape of
 * the common fields every resource shares (dates, currency codes, money and quantity
 * values, line items) before anything is written, so a malformed request fails with a
 * clear 400 instead of half-writing a document. Unknown fields pass through untouched;
 * each resource handler still applies its own defaults.
 */

const isBlank = (v: unknown) => v === undefined || v === null || v === "";

const numeric = z.union([
  z.number().finite(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/, "must be a number"),
  z
    .object({
      amount: z.union([
        z.number().finite(),
        z
          .string()
          .trim()
          .regex(/^-?\d+(\.\d+)?$/, "must be a number"),
      ]),
    })
    .passthrough(),
]);

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/, "must be a date (YYYY-MM-DD)")
  .refine((s) => !Number.isNaN(Date.parse(s.slice(0, 10))), "must be a valid date");

const currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "must be a 3-letter ISO 4217 currency code");

const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (isBlank(v) ? undefined : v), schema.optional());

const DATE_FIELDS = [
  "date",
  "createDate",
  "create_date",
  "dueDate",
  "due_date",
  "issueDate",
  "issue_date",
  "userEnteredDate",
  "startDate",
  "endDate",
  "nextDate",
  "datePaid",
] as const;

const MONEY_FIELDS = [
  "amount",
  "rate",
  "unitCost",
  "unit_cost",
  "qty",
  "quantity",
  "discountValue",
  "discount_value",
  "discountTotal",
  "discount_total",
  "taxPercent1",
  "taxPercent2",
  "taxRate1",
  "taxRate2",
  "taxAmount1",
  "taxAmount2",
  "duration",
] as const;

const lineSchema = z
  .object({
    qty: optional(numeric),
    quantity: optional(numeric),
    unitCost: optional(numeric),
    unit_cost: optional(numeric),
    rate: optional(numeric),
    amount: optional(numeric),
    taxRate1: optional(numeric),
    taxRate2: optional(numeric),
    taxAmount1: optional(numeric),
    taxAmount2: optional(numeric),
    debit: optional(numeric),
    credit: optional(numeric),
  })
  .passthrough();

const bodySchema = z
  .object({
    ...Object.fromEntries(DATE_FIELDS.map((k) => [k, optional(isoDate)])),
    ...Object.fromEntries(MONEY_FIELDS.map((k) => [k, optional(numeric)])),
    currencyCode: optional(currency),
    currency_code: optional(currency),
    lines: optional(z.array(lineSchema)),
  })
  .passthrough();

/** Throws an Error (mapped to HTTP 400 by the routes) describing every invalid field. */
export function validateResourceBody(body: Record<string, unknown>): void {
  const result = bodySchema.safeParse(body);
  if (result.success) return;
  const problems = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
  throw new Error(`Invalid input: ${problems.join("; ")}`);
}
