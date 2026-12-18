/**
 * Time entered as start and end times, and the invoice line formats for tracked time.
 *
 * FreshBooks' Time Tracking settings choose how time is entered, for the whole team: as a duration
 * (H:MM) or as a start and an end time. An entry still stores a start (started_at) and a duration, so
 * the end time is the start plus the duration and the two formats can be switched at any time.
 * https://support.freshbooks.com/hc/en-us/articles/225525527
 */

/** Settings → Time Tracking → "Track time as". */
export const TIME_ENTRY_FORMATS = ["duration", "startEnd"] as const;
export type TimeEntryFormat = (typeof TIME_ENTRY_FORMATS)[number];

export function timeEntryFormat(value: unknown): TimeEntryFormat {
  return value === "startEnd" ? "startEnd" : "duration";
}

/**
 * Minutes after midnight for a typed clock time: "9:30", "09:30", "13:05", "930", "9", "9am", "9:30 pm",
 * "12 AM" (midnight). Null when it isn't a time of day.
 */
export function parseClockTime(value: unknown): number | null {
  const s = String(value ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, "")
    .replaceAll(".", "");
  const m = /^(\d{1,2})(?::?(\d{2}))?(am|pm|a|p)?$/.exec(s);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  const ampm = m[3]?.[0];
  if (min > 59) return null;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    if (h === 12) h = 0;
    if (ampm === "p") h += 12;
  } else if (h > 23) {
    return null;
  }
  return h * 60 + min;
}

/** "HH:MM" (24-hour) for minutes after midnight. */
export function clockString(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * The start timestamp and duration for an entry typed as a start and end time on `date`
 * (YYYY-MM-DD). The end must be after the start on the same day.
 */
export function startEndToEntry(
  date: string,
  start: unknown,
  end: unknown,
): { startedAt: string; duration: number } | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "Date must be YYYY-MM-DD" };
  const s = parseClockTime(start);
  const e = parseClockTime(end);
  if (s === null) return { error: "Enter a start time, like 9:00 or 9:00 AM" };
  if (e === null) return { error: "Enter an end time, like 17:30 or 5:30 PM" };
  if (e <= s) return { error: "The end time must be after the start time" };
  return { startedAt: `${date}T${clockString(s)}:00`, duration: (e - s) * 60 };
}

/**
 * The wall-clock start of an entry (minutes after midnight) in the business timezone. Entries typed
 * by hand store a local time ("2026-03-02T09:30:00"); a timer stores UTC ("…Z"), converted here.
 */
export function entryStartMinutes(
  startedAt: string | null | undefined,
  timeZone = "UTC",
): number | null {
  const v = String(startedAt ?? "");
  if (v.length < 16) return null;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const t = Date.parse(v);
    if (Number.isNaN(t)) return null;
    try {
      const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(t));
      const get = (k: string) => Number(parts.find((p) => p.type === k)?.value ?? Number.NaN);
      const mins = get("hour") * 60 + get("minute");
      return Number.isFinite(mins) ? mins : null;
    } catch {
      return null;
    }
  }
  const m = /T(\d{2}):(\d{2})/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * How generate_invoice lays tracked time out on the invoice, as FreshBooks' Generate Invoice offers
 * (https://support.freshbooks.com/hc/en-us/articles/227602308):
 * - detailed: one line per time entry, in date order;
 * - grouped: one line per service (or task), listing each entry's date, hours and note;
 * - simple: one line per project, with the total hours.
 * Time at different rates never shares a line, so each line is still hours x one rate.
 */
export const TIME_INVOICE_FORMATS = ["detailed", "grouped", "simple"] as const;
export type TimeInvoiceFormat = (typeof TIME_INVOICE_FORMATS)[number];

export function timeInvoiceFormat(value: unknown): TimeInvoiceFormat | null {
  if (value === undefined || value === null || value === "") return "detailed";
  return (TIME_INVOICE_FORMATS as readonly string[]).includes(String(value))
    ? (String(value) as TimeInvoiceFormat)
    : null;
}

export const TIME_INVOICE_FORMAT_LABEL: Record<TimeInvoiceFormat, string> = {
  detailed: "Detailed: one line per time entry",
  grouped: "Grouped: one line per service, with each entry's details",
  simple: "Simple: one line per project",
};
