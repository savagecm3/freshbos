/**
 * Server side of the time-rate rule (src/shared/time-rates.ts): loads the project, service, task,
 * team member and business default rates once and values time entries with `rateForEntry`.
 * Used by generate_invoice, the dashboard's unbilled time and the Time Entry Details report.
 */
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  invoiceLines,
  invoices,
  projects,
  serviceRates,
  tasks,
  timeEntries,
} from "../../db/schema";
import { listTeamMembers } from "../services/auth-service";
import {
  rateForEntry,
  roundingMinutes,
  roundTimeSeconds,
  timeEntryValue,
} from "../../shared/time-rates";
import { readSettings } from "../settings-store";
import type { EntryRate } from "../../shared/time-rates";
import { loadReportBusinessInfo } from "./business-info";

export type RateEntry = {
  projectSourceId?: string | null;
  serviceSourceId?: string | null;
  taskSourceId?: string | null;
  identitySourceId?: string | null;
};

type ProjectRow = typeof projects.$inferSelect;

export type TimeRateResolver = {
  rateFor: (te: RateEntry, explicitRate?: number | null) => EntryRate;
  project: (id: string | null | undefined) => ProjectRow | undefined;
  /** The seconds an entry bills: its logged time, rounded up per Settings → Time Tracking. */
  billedSeconds: (seconds: number) => number;
};

/** Settings → Time Tracking → Round time, in minutes (0 = exact time). */
export function timeRoundingMinutes(db: DatabaseClient): number {
  const section = readSettings(db)["time-tracking"] as Record<string, unknown> | undefined;
  return roundingMinutes(section?.roundTo);
}

function n(v: unknown): number {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(x) ? x : 0;
}

export function loadTeamMemberRates(db: DatabaseClient): Map<string, number> {
  const rates = new Map<string, number>();
  try {
    for (const m of listTeamMembers(db)) {
      if (!(m.billableRate > 0)) continue;
      if (m.userSourceId) rates.set(m.userSourceId, m.billableRate);
      if (m.sourceId && !rates.has(m.sourceId)) rates.set(m.sourceId, m.billableRate);
    }
  } catch {
    // No team tables yet (fresh install): no member rates.
  }
  return rates;
}

/** Loads every rate once; `rateFor` then values entries without more queries. */
export function timeRateResolver(db: DatabaseClient): TimeRateResolver {
  const businessRate = loadReportBusinessInfo(db).defaultHourlyRate ?? 0;
  const serviceRate = new Map<string, number>();
  for (const r of db.select().from(serviceRates).all()) {
    if (!serviceRate.has(r.serviceSourceId)) serviceRate.set(r.serviceSourceId, n(r.amount));
  }
  const projectById = new Map(
    db
      .select()
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const taskRate = new Map(
    db
      .select()
      .from(tasks)
      .all()
      .map((t) => [t.sourceId, n(t.rateAmount)]),
  );
  const memberRate = loadTeamMemberRates(db);
  const project = (id: string | null | undefined) => (id ? projectById.get(id) : undefined);
  const roundTo = timeRoundingMinutes(db);
  return {
    project,
    billedSeconds: (seconds) => roundTimeSeconds(seconds, roundTo),
    rateFor: (te, explicitRate) => {
      const p = project(te.projectSourceId);
      return rateForEntry({
        project: p
          ? { billingMethod: p.billingMethod, projectType: p.projectType, rate: p.rateAmount }
          : null,
        serviceRate: te.serviceSourceId ? serviceRate.get(te.serviceSourceId) : null,
        taskRate: te.taskSourceId ? taskRate.get(te.taskSourceId) : null,
        teamMemberRate: te.identitySourceId ? memberRate.get(te.identitySourceId) : null,
        businessRate,
        explicitRate,
      });
    },
  };
}

/**
 * What each billed time entry was actually invoiced for: the amount of the invoice line that lists
 * it (split by seconds when one line lists several entries). Deleted invoices are ignored.
 */
export function invoicedValueByEntry(db: DatabaseClient): Map<string, number> {
  const seconds = new Map(
    db
      .select({ id: timeEntries.sourceId, d: timeEntries.duration })
      .from(timeEntries)
      .all()
      .map((r) => [r.id, n(r.d)]),
  );
  const out = new Map<string, number>();
  const rows = db
    .select({ amount: invoiceLines.amount, entries: invoiceLines.modernTimeEntriesJson })
    .from(invoiceLines)
    .innerJoin(invoices, sql`${invoices.sourceId} = ${invoiceLines.invoiceSourceId}`)
    .where(
      sql`coalesce(${invoices.visibilityState}, 0) <> 1 and ${invoiceLines.modernTimeEntriesJson} is not null`,
    )
    .all();
  for (const r of rows) {
    const ids = Array.isArray(r.entries) ? (r.entries as unknown[]).map(String) : [];
    if (ids.length === 0) continue;
    const amountCents = Math.round(n(r.amount) * 100);
    const total = ids.reduce((s, id) => s + (seconds.get(id) ?? 0), 0);
    let left = amountCents;
    ids.forEach((id, i) => {
      const share =
        i === ids.length - 1
          ? left
          : total > 0
            ? Math.round((amountCents * (seconds.get(id) ?? 0)) / total)
            : Math.round(amountCents / ids.length);
      left -= share;
      out.set(id, (out.get(id) ?? 0) + share / 100);
    });
  }
  return out;
}

export type UnbilledValue = {
  seconds: number;
  amount: number;
  unratedSeconds: number;
  entries: number;
};

type TimeEntryRow = typeof timeEntries.$inferSelect;

/**
 * Unbilled, billable, logged time valued exactly as generate_invoice would bill it: hourly entries at
 * hours x rate (rounded per entry), and each flat-rate project with unbilled time that was never billed
 * at its fixed price, once. Totals and per-project figures (key "" = time with no project).
 */
export function valueUnbilledTime(
  db: DatabaseClient,
  include: (te: TimeEntryRow) => boolean = () => true,
): { total: UnbilledValue; byProject: Map<string, UnbilledValue> } {
  const rates = timeRateResolver(db);
  const empty = (): UnbilledValue => ({ seconds: 0, amount: 0, unratedSeconds: 0, entries: 0 });
  const total = empty();
  const byProject = new Map<string, UnbilledValue>();
  const cents = new Map<string, number>();
  let totalCents = 0;
  const flat = new Set<string>();
  for (const te of db.select().from(timeEntries).all()) {
    if (te.billed || te.billable === false || te.activeTimer) continue;
    const logged = Number(te.duration ?? 0);
    if (!Number.isFinite(logged) || logged <= 0 || !include(te)) continue;
    const dur = rates.billedSeconds(logged);
    const key = te.projectSourceId ?? "";
    const v = byProject.get(key) ?? empty();
    byProject.set(key, v);
    v.entries += 1;
    v.seconds += dur;
    total.entries += 1;
    total.seconds += dur;
    const { rate, source } = rates.rateFor(te);
    if (source === "flat") {
      flat.add(key);
    } else if (rate > 0) {
      const c = Math.round(timeEntryValue(dur, rate) * 100);
      cents.set(key, (cents.get(key) ?? 0) + c);
      totalCents += c;
    } else {
      v.unratedSeconds += dur;
      total.unratedSeconds += dur;
    }
  }
  for (const pid of flat) {
    const p = rates.project(pid);
    if (!p || n(p.billedAmount) > 0) continue;
    const c = Math.round(n(p.fixedPriceAmount ?? p.flatRate) * 100);
    cents.set(pid, (cents.get(pid) ?? 0) + c);
    totalCents += c;
  }
  for (const [key, v] of byProject) v.amount = (cents.get(key) ?? 0) / 100;
  total.amount = totalCents / 100;
  return { total, byProject };
}

export { timeEntryValue };
