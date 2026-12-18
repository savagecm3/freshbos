/**
 * The one rule for valuing tracked time, shared by the server (invoicing, the dashboard, reports)
 * and the client (previews). Everything that puts a money value on a time entry goes through
 * `rateForEntry` and `timeEntryValue`, so the dashboard, the project page, the Time Tracking invoice
 * modal, the Time Entry Details report and the generate_invoice action/MCP tool always agree.
 *
 * The rule:
 * 1. Time on a flat-rate (fixed price) project has no hourly value: the project's fixed price covers it.
 * 2. Otherwise an explicit rate (typed in the invoice modal, or `rate` on the action) wins.
 * 3. Otherwise the project's billing method picks which rate is tried first, then the others follow
 *    as fallbacks, ending with the business default hourly rate:
 *    - project_rate (also the default for a project with no/unknown method):
 *        project, service, team member, task, business default
 *    - service_rate:     service, project, team member, task, business default
 *    - team_member_rate: team member, service, project, task, business default
 *    - business_rate:    business default, project, service, team member, task
 *    - no project:       service, team member, task, business default
 * 4. No rate anywhere: 0 (a rate is never invented).
 *
 * An entry's value is its hours (seconds / 3600, kept to 4 decimals, the invoice line quantity)
 * times the rate, rounded once to the cent: the same amount its invoice line gets.
 */

import { lineAmountMinor } from "./money";

export type BillingMethod = "project_rate" | "service_rate" | "team_member_rate" | "business_rate";
export type RateSource =
  | "explicit"
  | "project"
  | "service"
  | "team_member"
  | "task"
  | "business"
  | "flat"
  | "none";

export const BILLING_METHODS: ReadonlyArray<{ value: BillingMethod; label: string }> = [
  { value: "project_rate", label: "Project rate" },
  { value: "service_rate", label: "Service rates" },
  { value: "team_member_rate", label: "Team member rates" },
  { value: "business_rate", label: "Business default rate" },
];

export type RateProject = {
  billingMethod?: string | null;
  projectType?: string | null;
  /** The project's hourly rate. */
  rate?: number | string | null;
};

export type RateInputs = {
  /** The entry's project, or null/undefined for time with no project. */
  project?: RateProject | null;
  serviceRate?: number | string | null;
  taskRate?: number | string | null;
  /** The billable rate of the team member who logged the time. */
  teamMemberRate?: number | string | null;
  /** The business default hourly rate (Settings). */
  businessRate?: number | string | null;
  /** A rate typed for this invoice; overrides the rule for hourly time. */
  explicitRate?: number | string | null;
};

export type EntryRate = { rate: number; source: RateSource };

function positive(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function normalizeBillingMethod(method: string | null | undefined): BillingMethod {
  const m = String(method ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/[\s-]+/g, "_");
  if (m === "service_rate" || m === "service_rates" || m === "service") return "service_rate";
  if (
    m === "team_member_rate" ||
    m === "team_member_rates" ||
    m === "team_member" ||
    m === "staff_rate"
  )
    return "team_member_rate";
  if (m === "business_rate" || m === "business") return "business_rate";
  return "project_rate";
}

/** True for flat-rate (fixed price) projects. */
export function isFlatRateProject(
  project: { projectType?: string | null } | null | undefined,
): boolean {
  const t = String(project?.projectType ?? "").toLowerCase();
  return t === "fixed_price" || t === "flat_rate";
}

const ORDER: Record<BillingMethod | "none", RateSource[]> = {
  project_rate: ["project", "service", "team_member", "task", "business"],
  service_rate: ["service", "project", "team_member", "task", "business"],
  team_member_rate: ["team_member", "service", "project", "task", "business"],
  business_rate: ["business", "project", "service", "team_member", "task"],
  none: ["service", "team_member", "task", "business"],
};

/** The hourly rate for one time entry, and where it came from. See the rule above. */
export function rateForEntry(inputs: RateInputs): EntryRate {
  const project = inputs.project ?? null;
  if (project && isFlatRateProject(project)) return { rate: 0, source: "flat" };
  const explicit = positive(inputs.explicitRate);
  if (explicit > 0) return { rate: explicit, source: "explicit" };
  const candidates: Record<string, number> = {
    project: positive(project?.rate),
    service: positive(inputs.serviceRate),
    team_member: positive(inputs.teamMemberRate),
    task: positive(inputs.taskRate),
    business: positive(inputs.businessRate),
  };
  const order = project ? ORDER[normalizeBillingMethod(project.billingMethod)] : ORDER.none;
  for (const source of order) {
    if (candidates[source] > 0) return { rate: candidates[source], source };
  }
  return { rate: 0, source: "none" };
}

/** Hours for an invoice line: seconds / 3600 to 4 decimals (sub-second precision). */
export function entryHours(seconds: number): number {
  const s = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return Math.round((s / 3600) * 10000) / 10000;
}

/** Money value of `seconds` at `rate`: hours (4 decimals) x rate, rounded once to the cent. */
export function timeEntryValue(seconds: number, rate: number): number {
  if (!(rate > 0)) return 0;
  // Exactly an invoice line's amount (src/shared/document-math.ts): qty x unit cost, rounded once to the cent.
  return lineAmountMinor(entryHours(seconds), rate) / 100;
}

export const RATE_SOURCE_LABEL: Record<RateSource, string> = {
  explicit: "typed rate",
  project: "project rate",
  service: "service rate",
  team_member: "team member rate",
  task: "task rate",
  business: "default hourly rate",
  flat: "flat-rate project",
  none: "no rate",
};

/**
 * Settings → Time Tracking → Round time: each billable entry is rounded UP to the next multiple of
 * this many minutes before it is valued or invoiced ("none" keeps the exact time). The logged
 * entry itself is never changed, so the setting can be changed or turned off at any time.
 */
export const TIME_ROUNDING_CHOICES = ["none", "1", "5", "6", "10", "15", "30", "60"];

/** Minutes to round to from the stored setting, or 0 for no rounding. */
export function roundingMinutes(value: unknown): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && TIME_ROUNDING_CHOICES.includes(String(n)) ? n : 0;
}

/** `seconds` rounded up to the next multiple of `minutes` (0 = unchanged). */
export function roundTimeSeconds(seconds: number, minutes: number): number {
  const s = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (!(minutes > 0) || s === 0) return s;
  const step = minutes * 60;
  return Math.ceil(s / step - 1e-9) * step;
}
