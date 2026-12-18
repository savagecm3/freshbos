/**
 * Copy the previous week's timesheet (Time Tracking → Week → Copy Previous Week): the time a team
 * member logged in the 7 days before `weekStart` is logged again, a week later, as new unbilled
 * entries with the same client, project, service, note, billable flag and hours. Then each copied
 * entry can be edited like any other.
 *
 * The copies are new time: never billed or on an invoice, and they follow the usual rules for new
 * time (the rate rules value them, a client's retainer draws them down). Running timers aren't copied.
 * The week must have no time for that member yet, so copying twice can't double the timesheet.
 */
import { and, asc, gte, lte } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { timeEntries } from "../../db/schema";
import { createTypedResource, inTransaction } from "./resources";
import type { ResourceActor } from "./resources";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function shiftDate(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export type CopyWeekOptions = {
  /** First day (YYYY-MM-DD) of the week to fill. The week before it is copied. */
  weekStart: string;
  /** Whose time: the IDs a member's entries carry (their user id, and identity UUID). */
  ownerIds: ReadonlySet<string>;
  /** Who the copies are logged for. */
  identitySourceId: string;
  /** Whether the member may log time on a project (employees: their assigned projects). */
  canUseProject?: (projectSourceId: string) => boolean;
  actor?: ResourceActor | null;
};

export type CopyWeekResult =
  | { ok: true; copied: number; skipped: number; data: unknown[] }
  | { ok: false; error: string; status: number };

const entryDate = (te: { localStartedAt: string | null; startedAt: string | null }) =>
  (te.localStartedAt || te.startedAt || "").slice(0, 10);

export function copyPreviousWeek(db: DatabaseClient, opts: CopyWeekOptions): CopyWeekResult {
  const weekStart = String(opts.weekStart ?? "").slice(0, 10);
  if (!ISO_DATE.test(weekStart) || Number.isNaN(Date.parse(weekStart)))
    return { ok: false, status: 400, error: "weekStart must be a date (YYYY-MM-DD)" };
  const prevStart = shiftDate(weekStart, -7);
  const weekEnd = shiftDate(weekStart, 6);

  return inTransaction(db, () => {
    // Read a day either side and filter on the local date, which is what the timesheet shows.
    const rows = db
      .select()
      .from(timeEntries)
      .where(
        and(
          gte(timeEntries.startedAt, shiftDate(prevStart, -1)),
          lte(timeEntries.startedAt, `${shiftDate(weekEnd, 1)}T99`),
        ),
      )
      .orderBy(asc(timeEntries.startedAt), asc(timeEntries.id))
      .all()
      .filter((te) => te.identitySourceId && opts.ownerIds.has(te.identitySourceId));

    if (rows.some((te) => entryDate(te) >= weekStart && entryDate(te) <= weekEnd))
      return {
        ok: false as const,
        status: 409,
        error:
          "This week already has time logged. Copy the previous week into an empty week, or add the rows by hand.",
      };

    const source = rows.filter((te) => {
      const d = entryDate(te);
      return d >= prevStart && d < weekStart && !te.activeTimer && Number(te.duration ?? 0) > 0;
    });
    if (source.length === 0)
      return { ok: false as const, status: 400, error: "No time was logged the previous week." };

    const created: unknown[] = [];
    let skipped = 0;
    for (const te of source) {
      if (te.projectSourceId && opts.canUseProject && !opts.canUseProject(te.projectSourceId)) {
        skipped++;
        continue;
      }
      const raw = (te.rawJson ?? {}) as Record<string, unknown>;
      // Same time of day, 7 days later.
      const started = te.startedAt ?? `${entryDate(te)}T12:00:00`;
      created.push(
        createTypedResource(
          db,
          "timeEntries",
          {
            clientSourceId: te.clientSourceId,
            projectSourceId: te.projectSourceId,
            serviceSourceId: te.serviceSourceId,
            taskSourceId: te.taskSourceId,
            note: te.note ?? "",
            duration: Number(te.duration ?? 0),
            billable: te.billable !== false,
            billed: false,
            isLogged: true,
            identitySourceId: opts.identitySourceId,
            startedAt: `${shiftDate(started, 7)}${started.slice(10)}`,
            ...(raw.apply_to_retainer === false ? { applyToRetainer: false } : {}),
          },
          { actor: opts.actor ?? null },
        ),
      );
    }
    if (created.length === 0)
      return {
        ok: false as const,
        status: 403,
        error: "The previous week's time is on projects you're no longer assigned to.",
      };
    return { ok: true as const, copied: created.length, skipped, data: created };
  });
}
