/**
 * Recurring expenses: /api/expenses/recurring and /api/expenses/recurring/:sourceId.
 * The schedule runs in the Durable Object alarm (src/server/recurring/recurring-expenses.ts).
 *
 * Scoped like expenses: a template belongs to the member who set it up (staff_source_id), and
 * members who only see their own expenses (employees) only see and change their own templates.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { expenseCategories, recurringExpenses } from "../../db/schema";
import { parseFrequency } from "../recurring/recurring";
import { actorOf, PathId } from "./domain-shared";
import { ExpenseWriteSchema } from "./domain-expenses";
import { ownExpensesSql } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** The expense each run creates: the expense form's fields, minus what belongs to one expense. */
export const RecurringExpenseTemplateSchema = ExpenseWriteSchema.omit({
  date: true,
  invoiceSourceId: true,
  receiptFileSourceId: true,
  hasReceipt: true,
  isDuplicate: true,
  status: true,
  visibilityState: true,
});

const DateField = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates must be YYYY-MM-DD");

/** "w", "m", "y" or a custom interval ("2w", "3m", "10d"): FreshBooks frequency codes. */
const FrequencyField = z
  .string()
  .trim()
  .max(20)
  .transform((value, ctx) => {
    const f = parseFrequency(value);
    if (!f) {
      ctx.addIssue({ code: "custom", message: "Choose how often the expense repeats" });
      return z.NEVER;
    }
    return `${f.count === 1 ? "" : f.count}${f.unit}`;
  });

const scheduleFields = {
  frequency: FrequencyField,
  /** "Next Expense Date": the date the next expense is created on. */
  nextDate: DateField,
  /** "How Many?": 0 = infinite (until stopped). */
  totalOccurrences: z.number().int().min(0).max(1000).optional(),
  /** Optional last date (FreshBooks' end_date); null for none. */
  endDate: DateField.nullable().optional(),
  status: z.enum(["active", "paused"]).optional(),
};

export const CreateRecurringExpenseInput = z.object({
  ...scheduleFields,
  template: RecurringExpenseTemplateSchema,
});

export const UpdateRecurringExpenseBody = z.object({
  frequency: scheduleFields.frequency.optional(),
  nextDate: scheduleFields.nextDate.optional(),
  totalOccurrences: scheduleFields.totalOccurrences,
  endDate: scheduleFields.endDate,
  status: scheduleFields.status,
  template: RecurringExpenseTemplateSchema.optional(),
});

export const RecurringExpenseRefInput = z.object({ sourceId: PathId });
export const UpdateRecurringExpenseInput = z.object({
  sourceId: PathId,
  body: UpdateRecurringExpenseBody,
});

type Template = z.infer<typeof RecurringExpenseTemplateSchema>;

/** Checks the expense a template will create, so problems show now rather than on the run date. */
function checkTemplate(ctx: OpContext, template: Template): void {
  const amount = Number(template.amount);
  if (template.amount === undefined || template.amount === "" || !Number.isFinite(amount))
    throw new OpError(400, "Enter the expense amount");
  if (amount <= 0) throw new OpError(400, "The amount must be greater than zero");
  if (!template.categorySourceId) throw new OpError(400, "Choose a category");
  const category = ctx.db
    .select()
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, template.categorySourceId))
    .get();
  if (!category || category.visibilityState === 1)
    throw new OpError(400, "Expense category not found");
}

function templateColumns(template: Template) {
  return {
    vendor: template.vendor ?? null,
    categorySourceId: template.categorySourceId ?? null,
    amount: template.amount === undefined ? null : String(template.amount),
    currencyCode: template.currencyCode ?? null,
  };
}

const STAFF_NAME_SQL = `COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email)`;

function selectSql(where: string): string {
  return `SELECT r.*, c.category AS category_name, ${STAFF_NAME_SQL} AS staff_name,
      (SELECT COUNT(*) FROM expenses e WHERE e.profile_source_id = r.source_id
        AND COALESCE(e.visibility_state, 0) = 0) AS expense_count,
      (SELECT MAX(e.date) FROM expenses e WHERE e.profile_source_id = r.source_id
        AND COALESCE(e.visibility_state, 0) = 0) AS last_expense_date
    FROM recurring_expenses r
    LEFT JOIN expense_categories c ON c.source_id = r.category_source_id
    LEFT JOIN users u ON u.source_id = r.staff_source_id
    ${where}`;
}

/** API shape of a template row (camelCase, JSON parsed). */
function present(row: Record<string, unknown>) {
  const parse = (v: unknown) => {
    if (typeof v !== "string") return v ?? null;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  };
  return {
    sourceId: String(row.source_id),
    status: String(row.status),
    frequency: String(row.frequency),
    startDate: (row.start_date as string | null) ?? null,
    nextDate: (row.next_date as string | null) ?? null,
    endDate: (row.end_date as string | null) ?? null,
    occurrences: Number(row.occurrences ?? 0),
    totalOccurrences: Number(row.total_occurrences ?? 0),
    staffSourceId: (row.staff_source_id as string | null) ?? null,
    staffName: (row.staff_name as string | null) ?? null,
    vendor: (row.vendor as string | null) ?? null,
    categorySourceId: (row.category_source_id as string | null) ?? null,
    categoryName: (row.category_name as string | null) ?? null,
    amount: (row.amount as string | null) ?? null,
    currencyCode: (row.currency_code as string | null) ?? null,
    template: parse(row.template_json) as Template,
    imported: Boolean(row.imported),
    lastError: (row.last_error as string | null) ?? null,
    expenseCount: Number(row.expense_count ?? 0),
    lastExpenseDate: (row.last_expense_date as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export type RecurringExpenseView = ReturnType<typeof present>;

/** The template, or 404 when it doesn't exist or is someone else's and the member sees only their own. */
function findTemplate(ctx: OpContext, sourceId: string): RecurringExpenseView {
  const own = ownExpensesSql(ctx, "r");
  const row = ctx.sqlite
    .prepare(selectSql(`WHERE r.source_id = ?${own ? ` AND ${own.clause}` : ""}`))
    .get(sourceId, ...(own?.params ?? [])) as Record<string, unknown> | undefined;
  if (!row) throw new OpError(404, "Recurring expense not found");
  return present(row);
}

export const list = defineOp({
  access: "session",
  run: (ctx) => {
    const own = ownExpensesSql(ctx, "r");
    const rows = ctx.sqlite
      .prepare(
        selectSql(`${own ? `WHERE ${own.clause}` : ""} ORDER BY r.created_at DESC, r.id DESC`),
      )
      .all(...(own?.params ?? [])) as Array<Record<string, unknown>>;
    return { data: rows.map(present) };
  },
});

export const get = defineOp({
  access: "session",
  input: RecurringExpenseRefInput,
  run: (ctx, { sourceId }) => ({ data: findTemplate(ctx, sourceId) }),
});

export const create = defineOp({
  access: "session",
  input: CreateRecurringExpenseInput,
  run: (ctx, input) => {
    checkTemplate(ctx, input.template);
    const now = new Date().toISOString();
    const sourceId = `rexp-${crypto.randomUUID()}`;
    ctx.db
      .insert(recurringExpenses)
      .values({
        sourceId,
        status: input.status ?? "active",
        frequency: input.frequency,
        startDate: input.nextDate,
        nextDate: input.nextDate,
        endDate: input.endDate ?? null,
        anchorDay: null,
        occurrences: 0,
        totalOccurrences: input.totalOccurrences ?? 0,
        // The member who set it up: each expense is logged as theirs.
        staffSourceId: actorOf(ctx).userSourceId,
        ...templateColumns(input.template),
        templateJson: input.template,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    ctx.services.recordEvent("recurring_expenses.create", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: findTemplate(ctx, sourceId) };
  },
});

export const update = defineOp({
  access: "session",
  input: UpdateRecurringExpenseInput,
  run: (ctx, { sourceId, body }) => {
    const current = findTemplate(ctx, sourceId);
    if (body.template) checkTemplate(ctx, body.template);
    const set: Partial<typeof recurringExpenses.$inferInsert> = {
      updatedAt: new Date().toISOString(),
    };
    if (body.template) {
      Object.assign(set, templateColumns(body.template), { templateJson: body.template });
    }
    if (body.frequency !== undefined) set.frequency = body.frequency;
    if (body.endDate !== undefined) set.endDate = body.endDate;
    if (body.totalOccurrences !== undefined) set.totalOccurrences = body.totalOccurrences;
    if (body.nextDate !== undefined && body.nextDate !== current.nextDate) {
      set.nextDate = body.nextDate;
      // A new date sets the day of the month monthly and yearly schedules keep.
      set.anchorDay = null;
    }
    if (body.status !== undefined) {
      set.status = body.status;
      if (body.status === "active") set.lastError = null;
    }
    // A completed template that's given more to do (a new date, more expenses, a later end) runs again.
    const next = set.nextDate ?? current.nextDate;
    const total = set.totalOccurrences ?? current.totalOccurrences;
    const reopened =
      current.status === "completed" &&
      body.status !== "paused" &&
      next &&
      (total === 0 || current.occurrences < total);
    if (reopened) set.status = "active";
    ctx.db.update(recurringExpenses).set(set).where(eq(recurringExpenses.sourceId, sourceId)).run();
    ctx.services.recordEvent("recurring_expenses.update", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
      fields: Object.keys(body),
    });
    return { ok: true as const, data: findTemplate(ctx, sourceId) };
  },
});

/** Stops the template for good. The expenses it already created stay. */
export const remove = defineOp({
  access: "session",
  input: RecurringExpenseRefInput,
  run: (ctx, { sourceId }) => {
    findTemplate(ctx, sourceId);
    ctx.db.delete(recurringExpenses).where(eq(recurringExpenses.sourceId, sourceId)).run();
    ctx.sqlite
      .prepare("DELETE FROM recurring_expense_runs WHERE profile_source_id = ?")
      .run(sourceId);
    ctx.services.recordEvent("recurring_expenses.delete", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
    });
    return { ok: true as const };
  },
});
