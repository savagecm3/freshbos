/**
 * Recurring invoices, the way FreshBooks recurring templates work:
 *
 * - A template (recurring_profiles) issues an invoice on its next issue date, then moves the date on
 *   by its frequency: "w", "2w", "m", "3m", "y", ... (FreshBooks codes; "d" days also works).
 * - "Send automatically" (sendEmail) emails each invoice to the client, with the PDF when includePdf
 *   is on, and marks it sent. Otherwise the invoice is left as a draft to review and send.
 * - A template can stop after a number of invoices (totalOccurrences; 0 = no end). It is then
 *   marked completed.
 * - FreshBooks date placeholders in lines and notes (::day::, ::month::, ::year::, with offsets such
 *   as ::year+1:: or ::month-1::) are filled in from the issue date.
 *
 * Runs in the Durable Object's alarm (src/server/runtime/database-do.ts). Each issue date is recorded
 * in recurring_runs before anything is sent, so a retried alarm never issues or emails twice.
 * When several issue dates were missed (the Worker was idle, or a date was set in the past), every
 * missed invoice is created, but only the most recent one is emailed: a client never gets a burst.
 *
 * Imported FreshBooks templates have no next issue date (FreshBooks' API doesn't return it), so they
 * do nothing until the owner sets one: FreshBooks keeps billing until then.
 *
 * Auto-bill (autoBill): the client's saved card is charged as soon as the invoice is created
 * (src/server/payments/saved-cards.ts), then the invoice is emailed or marked sent. Like email, only
 * the most recent missed date is charged. A failed charge leaves the invoice unpaid with its pay link.
 *
 * Client credit (Settings → Recurring Templates → "Automatically apply client credit", on by default
 * like FreshBooks): credit the client has (credit notes, overpayments) is applied to each new invoice
 * before it is charged or sent, so the client is only billed for what's left.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { and, eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { clients, recurringProfiles } from "../../db/schema";
import { autoBillInvoice } from "../payments/saved-cards";
import type { AutoBillResult } from "../payments/saved-cards";
import { loadReportBusinessInfo, businessToday } from "../repositories/business-info";
import { isDateLocked } from "../repositories/lock-date";
import { addLockedSkip } from "./locked-skips";
import type { LockedSkip } from "./locked-skips";
import { createTypedResource, executeResourceAction, getResource } from "../repositories/resources";
import { readSettings } from "../settings-store";
import { sendEmail } from "../services/email-service";
import type { StripeConfig } from "../stripe";

type Profile = typeof recurringProfiles.$inferSelect;
/** `stripe`: the Stripe config when online payments are ready (needed to auto-bill). */
export type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; stripe?: StripeConfig | null };
export type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

/** Most invoices one template issues in one run (catch-up after a long idle period). */
const MAX_CATCH_UP = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

function parseISO(date: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  return m ? { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) } : null;
}

function iso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function addDays(date: string, days: number): string {
  const p = parseISO(date);
  if (!p) return date;
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Adds months, keeping `anchorDay` (the template's day of month) and clamping to short months. */
export function addMonths(date: string, months: number, anchorDay?: number): string {
  const p = parseISO(date);
  if (!p) return date;
  const total = p.y * 12 + (p.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return iso(y, m, Math.min(anchorDay ?? p.d, daysInMonth(y, m)));
}

/** Parses a FreshBooks frequency ("m", "2w", "3m", "y", "14d"). Null when it isn't one. */
const FREQUENCY_LABELS: Record<string, string> = {
  daily: "d",
  weekly: "w",
  "every 2 weeks": "2w",
  biweekly: "2w",
  "every 4 weeks": "4w",
  monthly: "m",
  "every 2 months": "2m",
  quarterly: "3m",
  "every 6 months": "6m",
  "semi-annually": "6m",
  yearly: "y",
  annually: "y",
  "every 2 years": "2y",
};

export function parseFrequency(
  frequency: string | null | undefined,
): { count: number; unit: "d" | "w" | "m" | "y" } | null {
  const trimmed = (frequency ?? "").trim();
  const code = FREQUENCY_LABELS[trimmed.toLowerCase()] ?? trimmed;
  const m = /^(\d*)\s*([dwmy])$/i.exec(code);
  if (!m) return null;
  const count = Number(m[1] || 1);
  if (!Number.isFinite(count) || count < 1 || count > 366) return null;
  return { count, unit: m[2].toLowerCase() as "d" | "w" | "m" | "y" };
}

/** The issue date after `date` for a frequency. Monthly and yearly keep the template's day. */
export function nextIssueDate(
  date: string,
  frequency: string | null | undefined,
  anchorDay?: number,
): string | null {
  const f = parseFrequency(frequency);
  if (!f) return null;
  if (f.unit === "d") return addDays(date, f.count);
  if (f.unit === "w") return addDays(date, 7 * f.count);
  return addMonths(date, f.unit === "m" ? f.count : 12 * f.count, anchorDay);
}

// ---------------------------------------------------------------------------
// FreshBooks placeholders: ::day::, ::month::, ::year::, with +/- offsets
// ---------------------------------------------------------------------------

export function fillDatePlaceholders(text: string, issueDate: string, locale = "en-US"): string {
  if (!text.includes("::")) return text;
  const p = parseISO(issueDate);
  if (!p) return text;
  return text.replaceAll(
    /::(day|month|year)([+-]\d{1,3})?::/gi,
    (_m, unit: string, offsetRaw?: string) => {
      const offset = offsetRaw ? Number(offsetRaw) : 0;
      const u = unit.toLowerCase();
      if (u === "year") return String(p.y + offset);
      if (u === "month") {
        const shifted = parseISO(addMonths(iso(p.y, p.m, 1), offset))!;
        try {
          return new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
            new Date(Date.UTC(shifted.y, shifted.m - 1, 1)),
          );
        } catch {
          return new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(
            new Date(Date.UTC(shifted.y, shifted.m - 1, 1)),
          );
        }
      }
      return String(parseISO(addDays(issueDate, offset))!.d);
    },
  );
}

// ---------------------------------------------------------------------------
// Which templates are due
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Schedules, shared by recurring invoices and recurring expenses (recurring-expenses.ts)
// ---------------------------------------------------------------------------

/** The schedule part of any recurring template. */
export type Schedule = {
  nextDate: string | null;
  frequency: string | null;
  /** Day of the month monthly and yearly schedules keep (defaults to the next date's day). */
  anchorDay?: number | null;
  /** How many have been created so far, and how many in total (0 = until stopped). */
  occurrences?: number | null;
  totalOccurrences?: number | null;
  /** Last date anything may be created on (inclusive), or null for no end date. */
  endDate?: string | null;
};

/** True when the schedule has an end and has reached it after `created` occurrences / at `next`. */
export function scheduleFinished(s: Schedule, created: number, next: string | null): boolean {
  const total = s.totalOccurrences ?? 0;
  if (total > 0 && created >= total) return true;
  if (!next) return true;
  return Boolean(s.endDate && parseISO(s.endDate) && next > s.endDate);
}

/** Whether a schedule still has a next date to act on (ignores status, which each kind keeps). */
export function scheduleLive(s: Schedule): boolean {
  if (!s.nextDate || !parseISO(s.nextDate)) return false;
  if (!parseFrequency(s.frequency)) return false;
  return !scheduleFinished(s, s.occurrences ?? 0, s.nextDate);
}

export function scheduleAnchorDay(s: Schedule): number | undefined {
  return Number(s.anchorDay) || parseISO(s.nextDate ?? "")?.d;
}

/**
 * Every date due by `today` (oldest first, at most `max`, never past the schedule's end), the
 * date after them, and whether the schedule ends once those dates are created.
 */
export function datesDue(
  s: Schedule,
  today: string,
  max = MAX_CATCH_UP,
): { dates: string[]; next: string | null; finished: boolean } {
  const anchorDay = scheduleAnchorDay(s);
  const created = s.occurrences ?? 0;
  const dates: string[] = [];
  let next: string | null = s.nextDate;
  while (
    next &&
    next <= today &&
    dates.length < max &&
    !scheduleFinished(s, created + dates.length, next)
  ) {
    dates.push(next);
    next = nextIssueDate(next, s.frequency, anchorDay);
  }
  return { dates, next, finished: scheduleFinished(s, created + dates.length, next) };
}

/**
 * When an alarm should run for schedules whose earliest next date is `earliestDate`: now if it's
 * due, otherwise early that morning (06:00 in the business timezone). Null when nothing is pending.
 */
export function scheduleAlarmAt(
  db: DatabaseClient,
  earliestDate: string | null,
  now = Date.now(),
): number | null {
  if (!earliestDate) return null;
  const info = loadReportBusinessInfo(db);
  if (earliestDate <= businessToday(info)) return now + 2_000;
  return Math.max(now + 2_000, zonedMorning(earliestDate, info.timezone));
}

/**
 * Records one run of a template for a date, before anything is created. False when it was already
 * recorded (a retried alarm): the caller must then do nothing. Both run tables share this shape.
 */
export function claimRun(
  sqlite: SqliteDatabase,
  table: "recurring_runs" | "recurring_expense_runs",
  profileSourceId: string,
  issueDate: string,
): boolean {
  const res = sqlite
    .prepare(
      `INSERT OR IGNORE INTO ${table} (profile_source_id, issue_date, created_at) VALUES (?, ?, ?)`,
    )
    .run(profileSourceId, issueDate, new Date().toISOString()) as { changes?: number };
  return (res.changes ?? 0) > 0;
}

function isActive(p: Profile): boolean {
  if ((p.visibilityState ?? 0) !== 0) return false;
  const status = (p.status ?? "active").toLowerCase();
  if (status !== "active") return false;
  return scheduleLive(p);
}

/** Active templates whose next issue date is today or earlier (business timezone). */
export function dueProfiles(
  db: DatabaseClient,
  today = businessToday(loadReportBusinessInfo(db)),
): Profile[] {
  return db
    .select()
    .from(recurringProfiles)
    .all()
    .filter((p) => isActive(p) && p.nextDate! <= today);
}

/**
 * When the alarm should next run for recurring invoices: now if something is due, otherwise early on
 * the next issue date (06:00 in the business timezone). Null when no template is active.
 */
export function recurringPendingAt(db: DatabaseClient, now = Date.now()): number | null {
  let earliest: string | null = null;
  for (const p of db.select().from(recurringProfiles).all()) {
    if (!isActive(p)) continue;
    if (!earliest || p.nextDate! < earliest) earliest = p.nextDate!;
  }
  return scheduleAlarmAt(db, earliest, now);
}

/** Epoch ms of 06:00 on `date` in `timeZone`. */
export function zonedMorning(date: string, timeZone: string): number {
  const p = parseISO(date)!;
  const guess = Date.UTC(p.y, p.m - 1, p.d, 6, 0, 0);
  try {
    // The zone's offset at that moment: format the UTC guess in the zone and compare.
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date(guess));
    const get = (t: string) => Number(parts.find((x) => x.type === t)?.value);
    const asIfUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
    return guess - (asIfUtc - guess);
  } catch {
    return guess;
  }
}

// ---------------------------------------------------------------------------
// Issuing
// ---------------------------------------------------------------------------

export type IssueResult = {
  profileSourceId: string;
  issueDate: string;
  invoiceSourceId: string | null;
  sent: boolean;
  /** Why it wasn't emailed when the template sends automatically (left as a draft). */
  sendError?: string;
  skipped?: "already-issued";
  /** What happened when the template auto-bills the client's saved card. */
  autoBill?: AutoBillResult;
  /** Client credit applied to the new invoice (Settings → Recurring Templates), e.g. "25.00". */
  creditApplied?: string;
};

/** Settings → Recurring Templates → "Automatically apply client credit" (default on). */
export function autoApplyCreditsEnabled(db: DatabaseClient): boolean {
  const section = readSettings(db)["recurring-templates"] as Record<string, unknown> | undefined;
  return section?.autoApplyCredits !== false;
}

/**
 * Applies the client's available credit to a new invoice, oldest credit first, until the invoice is
 * paid or the credit runs out (credit in another currency is left alone). Returns the amount applied.
 */
export async function applyClientCredits(
  db: DatabaseClient,
  invoiceSourceId: string,
): Promise<number> {
  let appliedMinor = 0;
  // Each pass uses one credit (or what's left of it); a client rarely has more than a few.
  for (let i = 0; i < 50; i += 1) {
    const before = getResource(db, "invoices", invoiceSourceId) as Record<string, unknown> | null;
    if (!before || !(Number(before.outstanding ?? before.amount ?? 0) > 0)) break;
    const res = (await executeResourceAction(
      db,
      "invoices",
      invoiceSourceId,
      "apply_credit",
      {},
    )) as { ok: boolean; payment?: Record<string, unknown> };
    if (!res.ok) break;
    const amount = Math.round(Number(res.payment?.amount ?? 0) * 100);
    if (!(amount > 0)) break;
    appliedMinor += amount;
  }
  return appliedMinor / 100;
}

function dueOffsetDays(profile: Profile): number {
  const raw = isRecord(profile.rawJson) ? profile.rawJson : {};
  const n = Number(raw.due_offset_days ?? raw.dueOffsetDays);
  return Number.isFinite(n) && n >= 0 && n <= 365 ? Math.round(n) : 30;
}

function templateLines(profile: Profile, issueDate: string, locale: string) {
  const lines = Array.isArray(profile.linesJson)
    ? (profile.linesJson as Array<Record<string, unknown>>)
    : [];
  const fill = (v: unknown) =>
    typeof v === "string" ? fillDatePlaceholders(v, issueDate, locale) : v;
  return lines.map((l) => {
    const unitCost = isRecord(l.unitCost)
      ? l.unitCost.amount
      : isRecord(l.unit_cost)
        ? l.unit_cost.amount
        : (l.unitCost ?? l.unit_cost ?? l.rate);
    return {
      ...l,
      name: fill(l.name),
      description: fill(l.description),
      qty: l.qty ?? l.quantity ?? 1,
      unitCost,
    };
  });
}

/** Creates the invoice for one issue date of a template. Idempotent per (template, date). */
async function issueOne(
  deps: Deps,
  profile: Profile,
  issueDate: string,
  opts: { send: boolean; autoBill?: boolean; locale: string; recordEvent?: RecordEvent },
): Promise<IssueResult> {
  const base: IssueResult = {
    profileSourceId: profile.sourceId,
    issueDate,
    invoiceSourceId: null,
    sent: false,
  };
  if (!claimRun(deps.sqlite, "recurring_runs", profile.sourceId, issueDate))
    return { ...base, skipped: "already-issued" };

  const fill = (v: string | null) => (v ? fillDatePlaceholders(v, issueDate, opts.locale) : v);
  const invoice = createTypedResource(deps.db, "invoices", {
    clientSourceId: profile.clientSourceId,
    currencyCode: profile.currencyCode,
    createDate: issueDate,
    dueDate: addDays(issueDate, dueOffsetDays(profile)),
    status: "draft",
    lines: templateLines(profile, issueDate, opts.locale),
    discountValue: profile.discountValue,
    notes: fill(profile.notes),
    terms: fill(profile.terms),
    poNumber: profile.poNumber,
    description: fill(profile.description),
    presentation: profile.presentationJson ?? undefined,
    recurringProfileSourceId: profile.sourceId,
    // A template with online payments turned off makes invoices without them (and without AutoPay).
    ...(isRecord(profile.rawJson) && profile.rawJson.onlinePaymentsEnabled === false
      ? { onlinePaymentsEnabled: false }
      : {}),
  }) as Record<string, unknown> | undefined;
  const invoiceSourceId = invoice ? String(invoice.sourceId) : null;
  deps.sqlite
    .prepare(
      "UPDATE recurring_runs SET invoice_source_id = ? WHERE profile_source_id = ? AND issue_date = ?",
    )
    .run(invoiceSourceId, profile.sourceId, issueDate);
  const result: IssueResult = { ...base, invoiceSourceId };
  if (!invoiceSourceId) return result;
  // The audit trail: the invoice as the template made it, then what delivery changed (sent, credit).
  const audit = trackAutomaticChanges(deps.db);
  audit.created("invoices", invoiceSourceId);
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  audit.watch("invoices", invoiceSourceId);
  const delivered = await deliverIssuedInvoice(deps, invoiceSourceId, {
    send: opts.send,
    autoBill: opts.autoBill,
    clientSourceId: profile.clientSourceId,
    includePdf: profile.includePdf !== false,
    recurringProfileSourceId: profile.sourceId,
    recordEvent: opts.recordEvent,
  });
  audit.record(opts.recordEvent, RECURRING_ACTOR, "recurring");
  return { ...result, ...delivered };
}

/** Who the audit trail names for what the schedule does. */
export const RECURRING_ACTOR = "System (recurring)";

type Delivered = Pick<IssueResult, "sent" | "sendError" | "autoBill" | "creditApplied">;

/**
 * Delivers an invoice issued on schedule: applies the client's credits (when that's on), charges
 * the saved card (autoBill), then emails it and marks it sent (send), or leaves it a draft. A failed
 * email leaves the draft for the owner. Also used by retainer periods (src/server/recurring/retainers.ts),
 * whose events carry retainerSourceId instead of profileSourceId.
 */
export async function deliverIssuedInvoice(
  deps: Deps,
  invoiceSourceId: string,
  opts: {
    send: boolean;
    autoBill?: boolean;
    clientSourceId: string | null;
    includePdf: boolean;
    recurringProfileSourceId?: string;
    retainerSourceId?: string;
    recordEvent?: RecordEvent;
  },
): Promise<Delivered> {
  const result: Delivered = { sent: false };
  const source = opts.retainerSourceId
    ? { retainerSourceId: opts.retainerSourceId }
    : { profileSourceId: opts.recurringProfileSourceId };

  if (opts.clientSourceId && autoApplyCreditsEnabled(deps.db)) {
    const applied = await applyClientCredits(deps.db, invoiceSourceId);
    if (applied > 0) {
      result.creditApplied = applied.toFixed(2);
      opts.recordEvent?.("recurring.credit_applied", "recurring", {
        ...source,
        invoiceSourceId,
        amount: result.creditApplied,
      });
    }
  }

  if (opts.autoBill) {
    result.autoBill = await autoBillInvoice(deps.db, deps.stripe ?? null, invoiceSourceId, {
      recurringProfileSourceId: opts.recurringProfileSourceId,
      recordEvent: opts.recordEvent,
    });
  }
  if (!opts.send) {
    // A charged invoice has been issued: it isn't a draft waiting for review.
    if (result.autoBill?.status === "charging")
      await executeResourceAction(deps.db, "invoices", invoiceSourceId, "mark_sent", {});
    return result;
  }

  try {
    await sendEmail(deps.db, {
      entityType: "invoice",
      entitySourceId: invoiceSourceId,
      clientSourceId: opts.clientSourceId,
      attachPdf: opts.includePdf,
    });
    await executeResourceAction(deps.db, "invoices", invoiceSourceId, "mark_sent", {});
    result.sent = true;
    opts.recordEvent?.("recurring.invoice_sent", "recurring", { ...source, invoiceSourceId });
  } catch (err) {
    // The invoice stays a draft for the owner to send; the run is never retried by email.
    result.sendError = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    opts.recordEvent?.("recurring.send_failed", "recurring", {
      ...source,
      invoiceSourceId,
      message: result.sendError,
    });
  }
  return result;
}

/**
 * Issues every due invoice of one template, then moves its next issue date on. Only the latest
 * missed date is emailed (when the template sends automatically); earlier ones stay drafts.
 */
export async function runProfile(
  deps: Deps,
  profile: Profile,
  opts: { today?: string; recordEvent?: RecordEvent; lockedSkips?: LockedSkip[] } = {},
): Promise<IssueResult[]> {
  const info = loadReportBusinessInfo(deps.db);
  const today = opts.today ?? businessToday(info);
  const settings = readSettings(deps.db) as Record<string, unknown>;
  const business = isRecord(settings.business) ? settings.business : {};
  const locale = typeof business.locale === "string" && business.locale ? business.locale : "en-US";
  const raw = isRecord(profile.rawJson) ? { ...profile.rawJson } : {};
  const schedule: Schedule = { ...profile, anchorDay: Number(raw.anchor_day) || null };
  const anchorDay = scheduleAnchorDay(schedule);

  // Every missed date up to today (bounded), then what's left of the template's run.
  const { dates, next } = datesDue(schedule, today);
  let issued = profile.occurrences ?? 0;
  const total = profile.totalOccurrences ?? 0;
  if (!dates.length) return [];

  const results: IssueResult[] = [];
  for (let i = 0; i < dates.length; i++) {
    const latest = i === dates.length - 1;
    // A missed date in locked books (Settings → Accounting) isn't back-dated into the closed period.
    if (isDateLocked(deps.db, dates[i])) {
      addLockedSkip(
        opts.lockedSkips,
        {
          kind: "recurring_invoice",
          sourceId: profile.sourceId,
          label: profileLabel(deps, profile),
        },
        dates[i],
      );
      continue;
    }
    results.push(
      await issueOne(deps, profile, dates[i], {
        send: Boolean(profile.sendEmail) && latest,
        autoBill: Boolean(profile.autoBill) && latest,
        locale,
        recordEvent: opts.recordEvent,
      }),
    );
  }

  issued += results.filter((r) => r.invoiceSourceId).length;
  const finished = total > 0 && issued >= total;
  deps.db
    .update(recurringProfiles)
    .set({
      nextDate: finished ? null : next,
      occurrences: issued,
      status: finished ? "completed" : profile.status,
      updatedAt: new Date().toISOString().replace("T", " ").slice(0, 19),
      rawJson: {
        ...raw,
        anchor_day: anchorDay,
        next_date: finished ? null : next,
        occurrences_to_date: issued,
      },
    })
    .where(and(eq(recurringProfiles.sourceId, profile.sourceId)))
    .run();
  return results;
}

/** The client a template bills, for messages to the owner. */
function profileLabel(deps: Deps, profile: Profile): string {
  const client = profile.clientSourceId
    ? deps.db
        .select({ organization: clients.organization })
        .from(clients)
        .where(eq(clients.sourceId, profile.clientSourceId))
        .get()
    : undefined;
  return (
    client?.organization || profile.description || `Template ${profile.profileNumber ?? ""}`.trim()
  );
}

/**
 * One alarm step: runs every due template. Returns when to run next. Dates skipped because the
 * books are locked are added to `lockedSkips` for the owner's notification.
 */
export async function runRecurringStep(
  deps: Deps & { recordEvent: RecordEvent; lockedSkips?: LockedSkip[] },
): Promise<number | null> {
  for (const profile of dueProfiles(deps.db)) {
    try {
      const results = await runProfile(deps, profile, {
        recordEvent: deps.recordEvent,
        lockedSkips: deps.lockedSkips,
      });
      if (results.length) {
        deps.recordEvent("recurring.issued", "recurring", {
          profileSourceId: profile.sourceId,
          invoices: results.filter((r) => r.invoiceSourceId).length,
          invoiceSourceIds: results.map((r) => r.invoiceSourceId).filter(Boolean),
          sent: results.filter((r) => r.sent).length,
          charged: results.filter((r) => r.autoBill?.status === "charging").length,
        });
      }
    } catch (err) {
      deps.recordEvent("recurring.error", "recurring", {
        profileSourceId: profile.sourceId,
        message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
  }
  return recurringPendingAt(deps.db);
}

/** "Generate now": issues the next invoice of a template immediately (dated today) and advances it. */
export async function generateNow(
  deps: Deps,
  profileSourceId: string,
  recordEvent?: RecordEvent,
): Promise<IssueResult> {
  const profile = deps.db
    .select()
    .from(recurringProfiles)
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .get();
  if (!profile) throw Object.assign(new Error("Recurring template not found"), { status: 404 });
  if (
    profile.clientSourceId &&
    !deps.db.select().from(clients).where(eq(clients.sourceId, profile.clientSourceId)).get()
  ) {
    throw Object.assign(new Error("This template's client no longer exists"), { status: 400 });
  }
  const today = businessToday(loadReportBusinessInfo(deps.db));
  const settings = readSettings(deps.db) as Record<string, unknown>;
  const business = isRecord(settings.business) ? settings.business : {};
  const locale = typeof business.locale === "string" && business.locale ? business.locale : "en-US";
  const result = await issueOne(deps, profile, today, { send: false, locale, recordEvent });
  if (result.skipped)
    throw Object.assign(new Error("An invoice was already issued from this template today"), {
      status: 409,
    });
  // Counts as one of the template's invoices; the schedule moves on if this was the due one.
  const raw = isRecord(profile.rawJson) ? { ...profile.rawJson } : {};
  const issued = (profile.occurrences ?? 0) + 1;
  const total = profile.totalOccurrences ?? 0;
  const finished = total > 0 && issued >= total;
  const anchorDay = Number(raw.anchor_day) || parseISO(profile.nextDate ?? "")?.d;
  const next =
    profile.nextDate && profile.nextDate <= today
      ? nextIssueDate(profile.nextDate, profile.frequency, anchorDay)
      : profile.nextDate;
  deps.db
    .update(recurringProfiles)
    .set({
      occurrences: issued,
      nextDate: finished ? null : next,
      status: finished ? "completed" : profile.status,
    })
    .where(eq(recurringProfiles.sourceId, profileSourceId))
    .run();
  return result;
}

export function getInvoiceFor(db: DatabaseClient, invoiceSourceId: string) {
  return getResource(db, "invoices", invoiceSourceId);
}
