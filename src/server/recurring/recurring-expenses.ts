/**
 * Recurring expenses, the way FreshBooks does them (Expenses → Recurring Expenses,
 * https://support.freshbooks.com/hc/en-us/articles/216631488):
 *
 * - A template (recurring_expenses, FreshBooks' "expense profile") holds an expense: vendor,
 *   category, amount, taxes, notes, billable client/project and markup.
 * - "Next Expense Date": the date the next expense is created on. Each run creates the expense dated
 *   that day, then moves the date on by "How Often": weekly, monthly, yearly or a custom interval
 *   (FreshBooks codes "w", "m", "y", "2w", "3m", "10d", ...). Monthly and yearly keep the day of the
 *   month and clamp to short months, exactly like recurring invoices.
 * - "How Many?": infinite (until stopped), a number of expenses, or (FreshBooks' API end_date) until
 *   a date. When it runs out the template is marked completed.
 * - Each created expense is a normal expense (it counts in reports), owned by the member who set the
 *   template up, and keeps the template's id in profile_source_id, like FreshBooks' expense profileid.
 * - Editing a template changes only the expenses still to come. Pausing stops it; deleting removes it
 *   and keeps the expenses it already made.
 *
 * - When the member who set one up is removed from the team or archived, their recurring expenses
 *   are deleted, as FreshBooks does; the expenses already created stay (stopRecurringExpensesOf).
 *
 * Runs in the Durable Object's alarm next to recurring invoices, sharing their schedule code
 * (./recurring.ts). Each date is recorded in recurring_expense_runs before the expense is created, so
 * a retried alarm never creates one twice. Missed dates are all created (at most 24 per run) with
 * their own dates, so the books show every month. If an expense can't be created (say its category
 * was deleted), the date is released, the template is paused and the error kept for the owner.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq, inArray } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { expenses, recurringExpenseRuns, recurringExpenses, users } from "../../db/schema";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { isDateLocked } from "../repositories/lock-date";
import { addLockedSkip } from "./locked-skips";
import type { LockedSkip } from "./locked-skips";
import { createTypedResource } from "../repositories/resources";
import type { ResourceActor } from "../repositories/resources";
import {
  claimRun,
  datesDue,
  nextIssueDate,
  RECURRING_ACTOR,
  scheduleAlarmAt,
  scheduleAnchorDay,
  scheduleFinished,
  scheduleLive,
} from "./recurring";
import type { Schedule } from "./recurring";

export type RecurringExpense = typeof recurringExpenses.$inferSelect;
type Deps = { db: DatabaseClient; sqlite: SqliteDatabase };
type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type RecurringExpenseRun = {
  profileSourceId: string;
  date: string;
  expenseSourceId: string | null;
  skipped?: "already-created" | "books-locked";
  error?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nowStamp(): string {
  return new Date().toISOString();
}

function scheduleOf(r: RecurringExpense): Schedule {
  return {
    nextDate: r.nextDate,
    frequency: r.frequency,
    anchorDay: r.anchorDay,
    occurrences: r.occurrences,
    totalOccurrences: r.totalOccurrences,
    endDate: r.endDate,
  };
}

/** Active, with a next date still inside its schedule. */
export function isRunning(r: RecurringExpense): boolean {
  return r.status === "active" && scheduleLive(scheduleOf(r));
}

/** Running templates whose next date is today or earlier (business timezone). */
export function dueRecurringExpenses(
  db: DatabaseClient,
  today = businessToday(loadReportBusinessInfo(db)),
): RecurringExpense[] {
  return db
    .select()
    .from(recurringExpenses)
    .all()
    .filter((r) => isRunning(r) && r.nextDate! <= today);
}

/** When the alarm should next run for recurring expenses, or null when none is running. */
export function recurringExpensesPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  let earliest: string | null = null;
  for (const r of db.select().from(recurringExpenses).all()) {
    if (!isRunning(r)) continue;
    if (!earliest || r.nextDate! < earliest) earliest = r.nextDate!;
  }
  return scheduleAlarmAt(db, earliest, now);
}

/** The member each expense is logged as: the template's owner. */
function actorFor(db: DatabaseClient, staffSourceId: string | null): ResourceActor | null {
  if (!staffSourceId) return null;
  const user = db.select().from(users).where(eq(users.sourceId, staffSourceId)).get();
  const name = user
    ? [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || ""
    : "";
  return { userSourceId: staffSourceId, name: name || "Recurring expense" };
}

/** Creates the expense for one date of a template. Idempotent per (template, date). */
function createOne(
  deps: Deps,
  r: RecurringExpense,
  date: string,
  recordEvent?: RecordEvent,
): RecurringExpenseRun {
  const base: RecurringExpenseRun = { profileSourceId: r.sourceId, date, expenseSourceId: null };
  if (!claimRun(deps.sqlite, "recurring_expense_runs", r.sourceId, date))
    return { ...base, skipped: "already-created" };
  try {
    const template = isRecord(r.templateJson) ? r.templateJson : {};
    const created = createTypedResource(
      deps.db,
      "expenses",
      { ...template, date },
      { actor: actorFor(deps.db, r.staffSourceId) },
    ) as Record<string, unknown> | undefined;
    const expenseSourceId = created ? String(created.sourceId) : null;
    if (expenseSourceId) {
      deps.db
        .update(expenses)
        .set({ profileSourceId: r.sourceId })
        .where(eq(expenses.sourceId, expenseSourceId))
        .run();
    }
    deps.sqlite
      .prepare(
        "UPDATE recurring_expense_runs SET expense_source_id = ? WHERE profile_source_id = ? AND issue_date = ?",
      )
      .run(expenseSourceId, r.sourceId, date);
    const audit = trackAutomaticChanges(deps.db);
    audit.created("expenses", expenseSourceId);
    audit.record(recordEvent, RECURRING_ACTOR, "recurring");
    return { ...base, expenseSourceId };
  } catch (err) {
    // Release the date so it's created when the owner fixes the template and resumes it.
    deps.sqlite
      .prepare("DELETE FROM recurring_expense_runs WHERE profile_source_id = ? AND issue_date = ?")
      .run(r.sourceId, date);
    return { ...base, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }
}

/**
 * Creates every expense a template has due by `today` (missed dates too, each with its own date),
 * then moves its next date on. Returns what was created.
 */
export function runRecurringExpense(
  deps: Deps,
  r: RecurringExpense,
  opts: { today?: string; recordEvent?: RecordEvent; lockedSkips?: LockedSkip[] } = {},
): RecurringExpenseRun[] {
  const today = opts.today ?? businessToday(loadReportBusinessInfo(deps.db));
  const schedule = scheduleOf(r);
  const anchorDay = scheduleAnchorDay(schedule) ?? null;
  const { dates } = datesDue(schedule, today);
  if (!dates.length) return [];

  const results: RecurringExpenseRun[] = [];
  let failure: RecurringExpenseRun | null = null;
  for (const date of dates) {
    // A missed date in locked books (Settings → Accounting) isn't back-dated into the closed period.
    if (isDateLocked(deps.db, date)) {
      addLockedSkip(
        opts.lockedSkips,
        { kind: "recurring_expense", sourceId: r.sourceId, label: r.vendor || "Expense" },
        date,
      );
      results.push({
        profileSourceId: r.sourceId,
        date,
        expenseSourceId: null,
        skipped: "books-locked",
      });
      continue;
    }
    const result = createOne(deps, r, date, opts.recordEvent);
    results.push(result);
    if (result.error) {
      failure = result;
      break;
    }
  }

  // Dates done (created now, or by an earlier run of a retried alarm); stop at a failure.
  const done = failure ? results.length - 1 : results.length;
  const created = (r.occurrences ?? 0) + results.filter((x) => x.expenseSourceId).length;
  const next =
    done > 0 ? nextIssueDate(dates[done - 1], r.frequency, anchorDay ?? undefined) : r.nextDate;
  const finished = !failure && scheduleFinished(schedule, created, next);
  deps.db
    .update(recurringExpenses)
    .set({
      nextDate: finished ? null : next,
      anchorDay,
      occurrences: created,
      status: failure ? "paused" : finished ? "completed" : r.status,
      lastError: failure ? failure.error : null,
      updatedAt: nowStamp(),
    })
    .where(eq(recurringExpenses.sourceId, r.sourceId))
    .run();
  if (failure) {
    opts.recordEvent?.("recurring_expense.failed", "recurring", {
      profileSourceId: r.sourceId,
      date: failure.date,
      message: failure.error,
    });
  }
  return results;
}

/** One alarm step: runs every due recurring expense. Returns when to run next. */
export async function runRecurringExpensesStep(
  deps: Deps & { recordEvent: RecordEvent; lockedSkips?: LockedSkip[] },
): Promise<number | null> {
  for (const r of dueRecurringExpenses(deps.db)) {
    try {
      const results = runRecurringExpense(deps, r, {
        recordEvent: deps.recordEvent,
        lockedSkips: deps.lockedSkips,
      });
      const created = results.filter((x) => x.expenseSourceId).length;
      if (created) {
        deps.recordEvent("recurring_expense.created", "recurring", {
          profileSourceId: r.sourceId,
          expenses: created,
          expenseSourceIds: results.map((x) => x.expenseSourceId).filter(Boolean),
        });
      }
    } catch (err) {
      deps.recordEvent("recurring_expense.error", "recurring", {
        profileSourceId: r.sourceId,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
  }
  return recurringExpensesPendingAt(deps.db);
}

/**
 * Deletes the recurring expenses a member set up, when they're removed from the team or archived:
 * FreshBooks deletes "recurring expenses created by a team member who is deleted". The expenses
 * already created stay. Returns the ids of the recurring expenses removed.
 */
export function stopRecurringExpensesOf(
  deps: Deps,
  ownerIds: Array<string | null | undefined>,
): string[] {
  const ids = [...new Set(ownerIds.filter((v): v is string => Boolean(v)))];
  if (!ids.length) return [];
  const removed = deps.db
    .select({ sourceId: recurringExpenses.sourceId })
    .from(recurringExpenses)
    .where(inArray(recurringExpenses.staffSourceId, ids))
    .all()
    .map((r) => r.sourceId);
  if (!removed.length) return [];
  deps.db.delete(recurringExpenses).where(inArray(recurringExpenses.sourceId, removed)).run();
  deps.db
    .delete(recurringExpenseRuns)
    .where(inArray(recurringExpenseRuns.profileSourceId, removed))
    .run();
  return removed;
}
