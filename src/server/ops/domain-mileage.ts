/**
 * Mileage tracking (/api/expenses/mileage): business trips valued at an official mileage rate
 * (CRA, HMRC or IRS, editable in the Rates tab) or a custom rate, each recorded as an expense.
 *
 * FreshBooks parity: FreshBooks logs trips with their distance, values business trips at the
 * country's mileage allowance rate (km in Canada, miles in the US and UK) and has a Mileage report
 * (support.freshbooks.com/hc/en-us/articles/360046621792). Here each trip is also an expense, so it
 * counts in Profit and Loss and can be billed to a client like any expense.
 *
 * The rules of expenses hold for the expense a trip makes: the lock date (a trip dated in a locked
 * period is refused), employee scoping (employees see and change only their own trips), webhooks
 * (expense.create / update / delete) and the expense's invoice (a trip whose expense is on an
 * invoice can't be changed or deleted).
 */
import { z } from "zod";
import { expenseCategories } from "../../db/schema";
import {
  CUSTOM_RATE_ID,
  mileageAmount,
  periodFor,
  rateIdForCountry,
  resolveMileageSettings,
  validateRatePeriods,
  yearEndFor,
  yearStartFor,
} from "../../shared/mileage";
import type { MileageCalculation, MileageSettings, MileageUnit } from "../../shared/mileage";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { auditSnapshot, recordAudit } from "../audit/record-changes";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import {
  createTypedResource,
  deleteTypedResource,
  inTransaction,
  updateTypedResource,
} from "../repositories/resources";
import { readSettings, writeSettingsSection } from "../settings-store";
import { newId } from "../webhooks/webhooks";
import { actorOf, asClientError, PathId, sessionOf } from "./domain-shared";
import { assertClientRefsVisible, scopedExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

type TripRow = {
  id: number;
  source_id: string;
  date: string;
  distance: string;
  unit: MileageUnit;
  rate_id: string;
  rate: string;
  rate_breakdown: string | null;
  amount: string;
  currency_code: string;
  purpose: string | null;
  start_location: string | null;
  end_location: string | null;
  vehicle: string | null;
  client_source_id: string | null;
  project_source_id: string | null;
  category_source_id: string | null;
  billable: number;
  expense_source_id: string | null;
  staff_source_id: string | null;
  created_at: string;
  updated_at: string;
};

/** The settings with the business's country deciding the default table until one is saved. */
export function mileageSettings(ctx: Pick<OpContext, "db">): MileageSettings {
  const all = readSettings(ctx.db) as Record<string, unknown>;
  const stored = (all.mileage ?? {}) as Record<string, unknown>;
  const resolved = resolveMileageSettings(stored);
  if (typeof stored.defaultRateId !== "string") {
    const business = (all.business ?? {}) as Record<string, unknown>;
    resolved.defaultRateId = rateIdForCountry(String(business.country ?? "")) ?? "US";
  }
  return resolved;
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));
const idField = z
  .string()
  .trim()
  .max(100)
  .nullable()
  .optional()
  .transform((v) => (v ? v : null));

export const TripWriteSchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  /** In the rate's unit: km for the CRA tables, miles for HMRC and IRS, either for a custom rate. */
  distance: z.union([z.string().trim().max(20), z.number()]),
  /** A rate table id (CA, CA-territories, UK, US) or "custom". */
  rateId: z.string().trim().max(40),
  /** Custom rate only: per unit, its unit and currency. */
  customRate: z
    .union([z.string().trim().max(20), z.number()])
    .nullable()
    .optional(),
  customUnit: z.enum(["km", "mi"]).nullable().optional(),
  customCurrency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter code")
    .nullable()
    .optional(),
  purpose: text(500),
  startLocation: text(300),
  endLocation: text(300),
  vehicle: text(200),
  clientSourceId: idField,
  projectSourceId: idField,
  categorySourceId: idField,
  billable: z.boolean().optional(),
});
export type TripWrite = z.infer<typeof TripWriteSchema>;

function parseDistance(value: string | number): number {
  const n = typeof value === "number" ? value : Number(String(value).replaceAll(",", ""));
  if (!Number.isFinite(n) || n <= 0) throw new OpError(400, "Enter a distance greater than zero");
  if (n > 100_000) throw new OpError(400, "That distance is too long for one trip");
  return Math.round(n * 100) / 100;
}

/** A category for mileage when none is picked: a vehicle category if there is one, else Travel. */
function defaultMileageCategory(ctx: OpContext): string | null {
  const cats = ctx.db.select().from(expenseCategories).all();
  const active = cats.filter((c) => c.visibilityState !== 1);
  const find = (re: RegExp) => active.find((c) => re.test(c.category ?? ""))?.sourceId ?? null;
  return (
    find(/mileage/i) ??
    find(/car|truck|vehicle|auto/i) ??
    find(/^travel$/i) ??
    find(/travel/i) ??
    null
  );
}

/** Distance the driver already logged at this rate table in the trip's (tax) year, before this trip. */
function priorDistance(
  ctx: OpContext,
  trip: { sourceId: string | null; id: number | null; date: string; staff: string | null },
  rateId: string,
  yearStart: string,
): number {
  const start = yearStartFor(yearStart, trip.date);
  const end = yearEndFor(yearStart, trip.date);
  const row = ctx.sqlite
    .prepare(
      `SELECT COALESCE(SUM(CAST(distance AS REAL)), 0) AS d FROM mileage_trips
       WHERE rate_id = ? AND staff_source_id IS ? AND date >= ? AND date < ?
         AND (date < ? OR (date = ? AND id < ?)) AND source_id IS NOT ?`,
    )
    .get(
      rateId,
      trip.staff,
      start,
      end,
      trip.date,
      trip.date,
      trip.id ?? Number.MAX_SAFE_INTEGER,
      trip.sourceId,
    ) as { d: number };
  return Math.round(Number(row.d ?? 0) * 100) / 100;
}

type Valued = MileageCalculation & { unit: MileageUnit; currency: string; distance: number };

/** What a trip is worth: the rate table's period on the trip's date, after the driver's earlier trips. */
export function valueTrip(
  ctx: OpContext,
  input: TripWrite,
  trip: { sourceId: string | null; id: number | null; staff: string | null },
): Valued {
  const distance = parseDistance(input.distance);
  if (input.rateId === CUSTOM_RATE_ID) {
    const rate = String(input.customRate ?? "").trim();
    if (!/^\d{1,4}(\.\d{1,4})?$/.test(rate) || Number(rate) <= 0)
      throw new OpError(400, "Enter the custom rate per km or mile, such as 0.65");
    const unit = input.customUnit ?? "km";
    const currency = (input.customCurrency ?? "").toUpperCase();
    if (!currency) throw new OpError(400, "Choose the custom rate's currency");
    const calc = mileageAmount({ rate, threshold: null, rateAfter: null }, distance, 0, unit);
    return { ...calc, unit, currency, distance };
  }
  const table = mileageSettings(ctx).rates.find((r) => r.id === input.rateId);
  if (!table) throw new OpError(400, "Unknown mileage rate");
  const period = periodFor(table, input.date);
  if (!period)
    throw new OpError(
      400,
      `${table.label} has no rate for ${input.date}. Add one in Expenses → Mileage → Rates.`,
    );
  const prior = priorDistance(ctx, { ...trip, date: input.date }, table.id, table.yearStart);
  const calc = mileageAmount(period, distance, prior, table.unit);
  return { ...calc, unit: table.unit, currency: table.currency, distance };
}

/** The expense for a trip: "Mileage" from the driver, with how the amount was worked out. */
function expenseBody(input: TripWrite, valued: Valued, categorySourceId: string | null) {
  const route = [input.startLocation, input.endLocation].filter(Boolean).join(" → ");
  const notes = [
    `Mileage: ${valued.breakdown} ${valued.currency}`,
    input.purpose,
    route ? `(${route})` : null,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    vendor: "Mileage",
    amount: valued.amount,
    currencyCode: valued.currency,
    date: input.date,
    categorySourceId,
    clientSourceId: input.clientSourceId ?? null,
    projectSourceId: input.projectSourceId ?? null,
    billable: Boolean(input.billable && input.clientSourceId),
    notes,
    // No tax on a mileage allowance: the amount is the whole expense.
    taxInclusive: true,
  };
}

const TRIP_SELECT = `SELECT t.*, e.status AS expense_status, e.invoice_source_id AS expense_invoice_source_id,
  c.category AS category_name,
  COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email) AS driver_name
  FROM mileage_trips t
  LEFT JOIN expenses e ON e.source_id = t.expense_source_id AND COALESCE(e.visibility_state, 0) <> 1
  LEFT JOIN expense_categories c ON c.source_id = t.category_source_id
  LEFT JOIN users u ON u.source_id = t.staff_source_id`;

/** The trip, or 404 when it doesn't exist or belongs to someone else (for members who see only their own). */
function findTrip(ctx: OpContext, sourceId: string): TripRow & Record<string, unknown> {
  const own = scopedExpensesSql(ctx, "t");
  const row = ctx.sqlite
    .prepare(`${TRIP_SELECT} WHERE t.source_id = ?${own ? ` AND ${own.clause}` : ""}`)
    .get(sourceId, ...(own?.params ?? [])) as (TripRow & Record<string, unknown>) | undefined;
  if (!row) throw new OpError(404, "Trip not found");
  return row;
}

function assertNotInvoiced(row: Record<string, unknown>) {
  if (row.expense_invoice_source_id || Number(row.expense_status ?? 0) >= 2)
    throw new OpError(
      409,
      "This trip's expense is on an invoice. Remove it from the invoice to change the trip.",
    );
}

export const ListTripsInput = z.object({
  start: z.string().max(10).optional(),
  end: z.string().max(10).optional(),
});

export const list = defineOp({
  access: "session",
  input: ListTripsInput,
  run: (ctx, { start, end }) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const own = scopedExpensesSql(ctx, "t");
    if (own) {
      clauses.push(own.clause);
      params.push(...own.params);
    }
    if (start) {
      clauses.push("t.date >= ?");
      params.push(start);
    }
    if (end) {
      clauses.push("t.date <= ?");
      params.push(end);
    }
    const rows = ctx.sqlite
      .prepare(
        `${TRIP_SELECT}${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY t.date DESC, t.id DESC`,
      )
      .all(...params);
    return { data: rows };
  },
});

export const TripRefInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: TripRefInput,
  run: (ctx, { sourceId }) => ({ data: findTrip(ctx, sourceId) }),
});

export const create = defineOp({
  access: "session",
  input: TripWriteSchema,
  run: async (ctx, input) => {
    assertClientRefsVisible(ctx, input);
    const actor = actorOf(ctx);
    const sourceId = newId("trip");
    const categorySourceId = input.categorySourceId ?? defaultMileageCategory(ctx);
    const result = await asClientError(() =>
      inTransaction(ctx.db, () => {
        const valued = valueTrip(ctx, input, {
          sourceId: null,
          id: null,
          staff: actor.userSourceId,
        });
        const expense = createTypedResource(
          ctx.db,
          "expenses",
          expenseBody(input, valued, categorySourceId),
          { actor },
        ) as Record<string, unknown> | undefined;
        const expenseSourceId = expense ? String(expense.sourceId) : null;
        // Settings → Accounting → Lock Date: a trip dated in the locked period is rolled back.
        assertTransactionUnlocked(ctx.db, "expenses", expenseSourceId);
        const now = new Date().toISOString();
        ctx.sqlite
          .prepare(
            `INSERT INTO mileage_trips (source_id, date, distance, unit, rate_id, rate, rate_breakdown,
              amount, currency_code, purpose, start_location, end_location, vehicle, client_source_id,
              project_source_id, category_source_id, billable, expense_source_id, staff_source_id,
              created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sourceId,
            input.date,
            String(valued.distance),
            valued.unit,
            input.rateId,
            valued.rate,
            valued.breakdown,
            valued.amount,
            valued.currency,
            input.purpose,
            input.startLocation,
            input.endLocation,
            input.vehicle,
            input.clientSourceId,
            input.projectSourceId,
            categorySourceId,
            input.billable && input.clientSourceId ? 1 : 0,
            expenseSourceId,
            actor.userSourceId,
            now,
            now,
          );
        return { expenseSourceId };
      }),
    );
    ctx.services.recordEvent("expenses.create", "mileage", {
      userSourceId: actor.userSourceId,
      sourceId: result.expenseSourceId,
      tripSourceId: sourceId,
      ...recordAudit(ctx.db, "expenses", result.expenseSourceId, null),
    });
    ctx.setStatus(201);
    return { ok: true as const, data: findTrip(ctx, sourceId) };
  },
});

export const UpdateTripInput = z.object({ sourceId: PathId, body: TripWriteSchema });

export const update = defineOp({
  access: "session",
  input: UpdateTripInput,
  run: async (ctx, { sourceId, body }) => {
    assertClientRefsVisible(ctx, body);
    const existing = findTrip(ctx, sourceId);
    assertNotInvoiced(existing);
    const linked = existing.expense_source_id
      ? (ctx.sqlite
          .prepare(
            "SELECT source_id FROM expenses WHERE source_id = ? AND COALESCE(visibility_state, 0) <> 1",
          )
          .get(existing.expense_source_id) as { source_id: string } | undefined)
      : undefined;
    if (linked) assertTransactionUnlocked(ctx.db, "expenses", linked.source_id);
    const before = linked ? auditSnapshot(ctx.db, "expenses", linked.source_id) : null;
    const categorySourceId =
      body.categorySourceId ?? existing.category_source_id ?? defaultMileageCategory(ctx);
    const result = await asClientError(() =>
      inTransaction(ctx.db, () => {
        const valued = valueTrip(ctx, body, {
          sourceId,
          id: existing.id,
          staff: existing.staff_source_id,
        });
        const expBody = expenseBody(body, valued, categorySourceId);
        let expenseSourceId: string;
        let created = false;
        if (linked) {
          updateTypedResource(ctx.db, "expenses", linked.source_id, expBody);
          expenseSourceId = linked.source_id;
        } else {
          // The trip's expense was deleted from Expenses: saving the trip records it again.
          const expense = createTypedResource(ctx.db, "expenses", expBody, {
            actor: actorOf(ctx),
          }) as Record<string, unknown>;
          expenseSourceId = String(expense.sourceId);
          created = true;
        }
        assertTransactionUnlocked(ctx.db, "expenses", expenseSourceId);
        ctx.sqlite
          .prepare(
            `UPDATE mileage_trips SET date = ?, distance = ?, unit = ?, rate_id = ?, rate = ?,
              rate_breakdown = ?, amount = ?, currency_code = ?, purpose = ?, start_location = ?,
              end_location = ?, vehicle = ?, client_source_id = ?, project_source_id = ?,
              category_source_id = ?, billable = ?, expense_source_id = ?, updated_at = ?
             WHERE source_id = ?`,
          )
          .run(
            body.date,
            String(valued.distance),
            valued.unit,
            body.rateId,
            valued.rate,
            valued.breakdown,
            valued.amount,
            valued.currency,
            body.purpose,
            body.startLocation,
            body.endLocation,
            body.vehicle,
            body.clientSourceId,
            body.projectSourceId,
            categorySourceId,
            body.billable && body.clientSourceId ? 1 : 0,
            expenseSourceId,
            new Date().toISOString(),
            sourceId,
          );
        return { expenseSourceId, created };
      }),
    );
    ctx.services.recordEvent(result.created ? "expenses.create" : "expenses.update", "mileage", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId: result.expenseSourceId,
      tripSourceId: sourceId,
      ...recordAudit(ctx.db, "expenses", result.expenseSourceId, result.created ? null : before),
    });
    return { ok: true as const, data: findTrip(ctx, sourceId) };
  },
});

export const remove = defineOp({
  access: "session",
  input: TripRefInput,
  run: (ctx, { sourceId }) => {
    const existing = findTrip(ctx, sourceId);
    assertNotInvoiced(existing);
    const expenseId = existing.expense_source_id;
    const hasExpense =
      expenseId &&
      ctx.sqlite
        .prepare(
          "SELECT 1 FROM expenses WHERE source_id = ? AND COALESCE(visibility_state, 0) <> 1",
        )
        .get(expenseId) !== undefined;
    if (hasExpense) assertTransactionUnlocked(ctx.db, "expenses", expenseId);
    const before = hasExpense ? auditSnapshot(ctx.db, "expenses", expenseId) : undefined;
    inTransaction(ctx.db, () => {
      if (hasExpense) deleteTypedResource(ctx.db, "expenses", expenseId);
      ctx.sqlite.prepare("DELETE FROM mileage_trips WHERE source_id = ?").run(sourceId);
    });
    if (hasExpense)
      ctx.services.recordEvent("expenses.delete", "mileage", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: expenseId,
        tripSourceId: sourceId,
        ...recordAudit(ctx.db, "expenses", expenseId, before, "delete"),
      });
    return { ok: true as const };
  },
});

/** POST /api/expenses/mileage/preview: what a trip would be worth, for the form. Saves nothing. */
export const PreviewTripInput = TripWriteSchema.extend({
  sourceId: z.string().max(100).optional(),
});

export const preview = defineOp({
  access: "session",
  input: PreviewTripInput,
  run: (ctx, input) => {
    const existing = input.sourceId ? findTrip(ctx, input.sourceId) : null;
    const valued = valueTrip(ctx, input, {
      sourceId: existing?.source_id ?? null,
      id: existing?.id ?? null,
      staff: existing?.staff_source_id ?? sessionOf(ctx).userSourceId,
    });
    return { data: valued };
  },
});

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

export const rates = defineOp({
  access: "session",
  run: (ctx) => {
    const level = sessionOf(ctx).member.permissions.level;
    return { data: mileageSettings(ctx), canEdit: level >= ROLE_DEFINITIONS.admin.level };
  },
});

export const UpdateRatesInput = z.object({
  defaultRateId: z.string().trim().max(40).optional(),
  rates: z
    .array(z.object({ id: z.string().trim().max(40), periods: z.array(z.unknown()).max(50) }))
    .max(20)
    .optional(),
});

/** PUT /api/expenses/mileage/rates: owners and admins edit the rates (they change every year). */
export const updateRates = defineOp({
  access: "session",
  input: UpdateRatesInput,
  run: (ctx, input) => {
    const auth = sessionOf(ctx);
    if (auth.member.permissions.level < ROLE_DEFINITIONS.admin.level)
      throw new OpError(403, "Only owners and admins can change mileage rates");
    const current = mileageSettings(ctx);
    const next: { defaultRateId: string; rates: Array<{ id: string; periods: unknown }> } = {
      defaultRateId: current.defaultRateId,
      rates: current.rates.map((r) => ({ id: r.id, periods: r.periods })),
    };
    if (input.defaultRateId !== undefined) {
      const ids = new Set([...current.rates.map((r) => r.id), CUSTOM_RATE_ID]);
      if (!ids.has(input.defaultRateId)) throw new OpError(400, "Unknown mileage rate");
      next.defaultRateId = input.defaultRateId;
    }
    for (const edit of input.rates ?? []) {
      const table = current.rates.find((r) => r.id === edit.id);
      if (!table) throw new OpError(400, `Unknown mileage rate: ${edit.id}`);
      let periods;
      try {
        periods = validateRatePeriods(edit.periods, table.label);
      } catch (err) {
        throw new OpError(400, (err as Error).message);
      }
      next.rates = next.rates.map((r) => (r.id === edit.id ? { id: r.id, periods } : r));
    }
    // An array replaces the stored one (sections merge objects shallowly).
    writeSettingsSection(ctx.db, "mileage", next);
    ctx.services.recordEvent("settings.mileage.update", "mileage", {
      userSourceId: auth.userSourceId,
      section: "mileage",
      fields: Object.keys(input),
    });
    return { ok: true as const, data: mileageSettings(ctx) };
  },
});
