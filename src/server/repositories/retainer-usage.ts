/**
 * Retainer drawdown, the way FreshBooks retainers work
 * (https://support.freshbooks.com/hc/en-us/articles/360015379391):
 *
 * - Time logged for a client with an active retainer is applied to it automatically, from the
 *   retainer's start date on, and marked billed: the period's fee covers it. "Apply to retainer" can
 *   be turned off per entry (applyToRetainer: false). Time on a project applies only when the project
 *   is set to apply its time to the retainer (projects.retainer_id).
 * - Each period includes a number of hours. Time draws them down; unused hours don't roll over to the
 *   next period. Time past the included hours is excess, billed at the excess rate on a separate
 *   invoice once the period has ended (src/server/recurring/retainers.ts).
 * - Expenses don't draw a retainer down (FreshBooks: use a recurring template for those).
 *
 * Periods are rows in retainer_periods, written when each period's invoice is issued.
 */
import { eq, isNotNull } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { invoices, projects, retainerPeriods, retainers, timeEntries } from "../../db/schema";
import { entryHours, timeEntryValue } from "../../shared/time-rates";

type Retainer = typeof retainers.$inferSelect;
type TimeEntry = typeof timeEntries.$inferSelect;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Not deleted, not inactive. */
export function isLiveRetainer(r: Retainer): boolean {
  if ((r.visibilityState ?? 0) !== 0) return false;
  return (r.status ?? "active").toLowerCase() === "active";
}

/** The day a time entry was logged (YYYY-MM-DD, the time zone it was logged in). */
export function entryDate(te: Pick<TimeEntry, "localStartedAt" | "startedAt">): string {
  return (te.localStartedAt || te.startedAt || "").slice(0, 10);
}

/**
 * The retainer that time for this client or project on `date` draws down, or null. A project applies
 * its time only when it is set to (its retainer_id); otherwise the client's active retainer does.
 */
export function retainerForTime(
  db: DatabaseClient,
  entry: { clientSourceId: string | null; projectSourceId: string | null; date: string },
): string | null {
  const covers = (r: Retainer | undefined) =>
    r && isLiveRetainer(r) && (!r.startDate || r.startDate.slice(0, 10) <= entry.date);
  if (entry.projectSourceId) {
    const p = db
      .select({ retainerId: projects.retainerId, clientSourceId: projects.clientSourceId })
      .from(projects)
      .where(eq(projects.sourceId, entry.projectSourceId))
      .get();
    if (p) {
      if (!p.retainerId) return null;
      const r = db.select().from(retainers).where(eq(retainers.sourceId, p.retainerId)).get();
      return covers(r) ? r!.sourceId : null;
    }
  }
  if (!entry.clientSourceId) return null;
  // FreshBooks allows one active retainer per client; the most recent wins if there are more.
  const live = db
    .select()
    .from(retainers)
    .where(eq(retainers.clientSourceId, entry.clientSourceId))
    .all()
    .filter(covers)
    .sort((a, b) => (b.startDate ?? "").localeCompare(a.startDate ?? "") || b.id - a.id);
  return live[0]?.sourceId ?? null;
}

/**
 * Applies a time entry to its retainer (or takes it off one) after it is created or changed. Applied
 * time is marked billed, like FreshBooks, so it never goes on an hourly invoice too. Time billed on an
 * invoice, and time marked billed by hand, is left alone.
 */
export function syncTimeEntryRetainer(db: DatabaseClient, sourceId: string): void {
  const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
  if (!te || te.invoiceSourceId) return;
  const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
  const onRetainer = Boolean(te.billed && te.retainerId);
  if (te.billed && !onRetainer) return;
  const eligible =
    raw.apply_to_retainer !== false &&
    te.billable !== false &&
    !te.activeTimer &&
    (te.duration ?? 0) > 0;
  const target = eligible
    ? retainerForTime(db, {
        clientSourceId: te.clientSourceId,
        projectSourceId: te.projectSourceId,
        date: entryDate(te),
      })
    : null;
  const billed = target !== null;
  if (target === (te.retainerId ?? null) && billed === Boolean(te.billed)) return;
  raw.retainer_id = target;
  raw.billed = billed;
  db.update(timeEntries)
    .set({ retainerId: target, billed, rawJson: raw })
    .where(eq(timeEntries.sourceId, sourceId))
    .run();
}

/** Takes time off its retainer for good (Mark as Unbilled on retainer time). */
export function detachTimeEntryFromRetainer(db: DatabaseClient, sourceId: string): void {
  const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
  if (!te || !te.retainerId) return;
  const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
  raw.retainer_id = null;
  raw.apply_to_retainer = false;
  db.update(timeEntries)
    .set({ retainerId: null, rawJson: raw })
    .where(eq(timeEntries.sourceId, sourceId))
    .run();
}

/** True when a time entry's billed flag comes from its retainer (not an invoice or by hand). */
export function isRetainerTime(te: {
  billed?: unknown;
  retainerId?: unknown;
  invoiceSourceId?: unknown;
}): boolean {
  return Boolean(te.billed && te.retainerId && !te.invoiceSourceId);
}

// ---------------------------------------------------------------------------
// Drawdown math
// ---------------------------------------------------------------------------

export type RetainerUsage = {
  /** Included hours for the period, or null when the retainer has none set. */
  includedHours: number | null;
  usedSeconds: number;
  usedHours: number;
  /** What's left of the included hours (never below zero; it doesn't roll over). */
  remainingSeconds: number;
  remainingHours: number;
  /** Time past the included hours. */
  excessSeconds: number;
  excessHours: number;
  /** Excess hours x the excess rate (0 when no rate is set: nothing to bill). */
  excessAmount: number;
};

/** Draws `usedSeconds` down against a period's included hours. */
export function retainerUsage(
  includedHours: number | null,
  excessRate: number | null,
  usedSeconds: number,
): RetainerUsage {
  const used = Math.max(0, Math.round(usedSeconds));
  const budget =
    includedHours !== null && Number.isFinite(includedHours) && includedHours >= 0
      ? Math.round(includedHours * 3600)
      : null;
  const remaining = budget === null ? 0 : Math.max(0, budget - used);
  const excess = budget === null ? 0 : Math.max(0, used - budget);
  return {
    includedHours: budget === null ? null : includedHours,
    usedSeconds: used,
    usedHours: entryHours(used),
    remainingSeconds: remaining,
    remainingHours: entryHours(remaining),
    excessSeconds: excess,
    excessHours: entryHours(excess),
    excessAmount: timeEntryValue(excess, Number(excessRate) || 0),
  };
}

export type RetainerPeriodView = {
  retainerSourceId: string;
  periodStart: string;
  /** The next period's start (exclusive). */
  periodEnd: string;
  /** The period's last day. */
  lastDay: string;
  fee: string | null;
  hoursBudget: string | null;
  excessRate: string | null;
  currencyCode: string | null;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  excessInvoiceSourceId: string | null;
  excessInvoiceNumber: string | null;
  /** today falls in this period. */
  current: boolean;
  /** The period is over: its excess can be invoiced. */
  ended: boolean;
  /** The excess can be invoiced now: the period is over, there is excess at a rate, and it isn't billed. */
  canInvoiceExcess: boolean;
  timeEntryCount: number;
  usage: RetainerUsage;
};

function minusOneDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/** Time counted against a retainer: logged, billable, not running. */
function countsAgainstRetainer(te: TimeEntry): boolean {
  return te.billable !== false && !te.activeTimer && (te.duration ?? 0) > 0;
}

/**
 * Every period of the given retainers (all of them when `retainerSourceIds` is omitted), newest
 * first, with the time drawn down in each.
 */
export function retainerPeriodsWithUsage(
  db: DatabaseClient,
  today: string,
  retainerSourceIds?: string[],
): Map<string, RetainerPeriodView[]> {
  const only = retainerSourceIds ? new Set(retainerSourceIds) : null;
  const periods = db
    .select()
    .from(retainerPeriods)
    .all()
    .filter((p) => !only || only.has(p.retainerSourceId));
  const out = new Map<string, RetainerPeriodView[]>();
  if (!periods.length) return out;
  const time = db
    .select()
    .from(timeEntries)
    .where(isNotNull(timeEntries.retainerId))
    .all()
    .filter((te) => countsAgainstRetainer(te) && (!only || only.has(te.retainerId!)));
  const invoiceIds = new Set(
    periods.flatMap((p) => [p.invoiceSourceId, p.excessInvoiceSourceId]).filter(Boolean),
  );
  const invoiceInfo = new Map<string, { number: string | null; live: boolean }>();
  if (invoiceIds.size) {
    for (const inv of db
      .select({
        sourceId: invoices.sourceId,
        invoiceNumber: invoices.invoiceNumber,
        v: invoices.visibilityState,
      })
      .from(invoices)
      .all()) {
      if (invoiceIds.has(inv.sourceId))
        invoiceInfo.set(inv.sourceId, {
          number: inv.invoiceNumber ?? null,
          live: Number(inv.v ?? 0) !== 1,
        });
    }
  }
  for (const p of periods) {
    const entries = time.filter((te) => {
      if (te.retainerId !== p.retainerSourceId) return false;
      const d = entryDate(te);
      return d >= p.periodStart && d < p.periodEnd;
    });
    const usage = retainerUsage(
      p.hoursBudget !== null && p.hoursBudget !== "" ? Number(p.hoursBudget) : null,
      p.excessRate !== null && p.excessRate !== "" ? Number(p.excessRate) : null,
      entries.reduce((s, te) => s + (te.duration ?? 0), 0),
    );
    const ended = p.periodEnd <= today;
    const excessInvoice = p.excessInvoiceSourceId
      ? invoiceInfo.get(p.excessInvoiceSourceId)
      : undefined;
    const excessBilled = Boolean(excessInvoice?.live);
    const list = out.get(p.retainerSourceId) ?? [];
    list.push({
      retainerSourceId: p.retainerSourceId,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      lastDay: minusOneDay(p.periodEnd),
      fee: p.fee,
      hoursBudget: p.hoursBudget,
      excessRate: p.excessRate,
      currencyCode: p.currencyCode,
      invoiceSourceId: p.invoiceSourceId,
      invoiceNumber: p.invoiceSourceId
        ? (invoiceInfo.get(p.invoiceSourceId)?.number ?? null)
        : null,
      excessInvoiceSourceId: excessBilled ? p.excessInvoiceSourceId : null,
      excessInvoiceNumber: excessBilled ? (excessInvoice?.number ?? null) : null,
      current: p.periodStart <= today && today < p.periodEnd,
      ended,
      canInvoiceExcess: ended && usage.excessAmount > 0 && !excessBilled,
      timeEntryCount: entries.length,
      usage,
    });
    out.set(p.retainerSourceId, list);
  }
  for (const list of out.values()) list.sort((a, b) => b.periodStart.localeCompare(a.periodStart));
  return out;
}

/** The period today falls in, else the latest one. */
export function currentRetainerPeriod(
  periods: RetainerPeriodView[] | undefined,
): RetainerPeriodView | null {
  if (!periods?.length) return null;
  return periods.find((p) => p.current) ?? periods[0];
}
