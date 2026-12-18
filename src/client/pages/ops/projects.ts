// Project helpers: read first-class project columns (rawJson is only import provenance)
// and generate invoices from projects correctly (flat-rate vs hourly).
import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { fromMinor, toMinor } from "../../../shared/business";
import { ApiError, apiGet, apiSend } from "../../lib/api";
import type { ClientRow, ExpenseRow, GenericRow, Raw } from "../../lib/api";
import { entryHours } from "../../../shared/time-rates";

/** Project list/detail rows include these columns from the projects table. */
type ProjectCols = {
  projectType?: string | null;
  billingMethod?: string | null;
  fixedPriceAmount?: string | null;
  rateAmount?: string | null;
  flatRate?: string | null;
  budget?: string | number | null;
  internal?: boolean | number | null;
  projectManagerId?: string | null;
  billedAmount?: string | null;
  billedStatus?: string | null;
  loggedDuration?: number | null;
  description?: string | null;
};

function cols(p: GenericRow): ProjectCols {
  return p as unknown as ProjectCols;
}

function raw(p: GenericRow): Raw {
  return (p.rawJson ?? {}) as Raw;
}

function firstNumber(...values: unknown[]): number {
  for (const v of values) {
    if (v === null || v === undefined || v === "") continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function projectClientId(p: GenericRow): string {
  return String(p.clientSourceId ?? raw(p).client_id ?? "");
}

/**
 * The projects a time entry can pick for a client: only that client's once one is chosen (as in
 * FreshBooks, and the timer), else every project (choosing one then fills in its client).
 */
export function projectsForClient<T extends GenericRow>(projects: T[], clientId: string): T[] {
  return clientId ? projects.filter((p) => projectClientId(p) === clientId) : projects;
}

export function projectIsInternal(p: GenericRow): boolean {
  return Boolean(cols(p).internal ?? raw(p).internal);
}

/** True for flat-rate (fixed price) projects. */
export function projectIsFlatRate(p: GenericRow): boolean {
  const type = String(cols(p).projectType ?? raw(p).project_type ?? "").toLowerCase();
  return type === "fixed_price" || type === "flat_rate";
}

export function projectFixedPrice(p: GenericRow): number {
  const r = raw(p);
  return firstNumber(cols(p).fixedPriceAmount, cols(p).flatRate, r.fixed_price);
}

export function projectHourlyRate(p: GenericRow): number {
  return firstNumber(cols(p).rateAmount, raw(p).rate);
}

/** Budget in seconds (FreshBooks stores project budgets as seconds). */
export function projectBudgetSeconds(p: GenericRow): number {
  return firstNumber(cols(p).budget, raw(p).budget);
}

export function projectBilledAmount(p: GenericRow): number {
  return firstNumber(cols(p).billedAmount, raw(p).billed_amount);
}

export function projectLoggedSeconds(p: GenericRow): number {
  return firstNumber(cols(p).loggedDuration, raw(p).logged_duration);
}

export function projectManagerId(p: GenericRow): string {
  return String(cols(p).projectManagerId ?? raw(p).project_manager_id ?? "");
}

export function projectDueDate(p: GenericRow): string {
  return String(p.dueDate ?? raw(p).due_date ?? "");
}

export function projectDescription(p: GenericRow): string {
  return String(cols(p).description ?? raw(p).description ?? "");
}

// ---- time entry accessors (columns first, raw fallback) ----
type EntryCols = {
  serviceSourceId?: string | null;
  identitySourceId?: string | null;
  duration?: number | null;
  billed?: boolean | number | null;
  billable?: boolean | number | null;
  note?: string | null;
  startedAt?: string | null;
  localStartedAt?: string | null;
};

function ecols(e: GenericRow): EntryCols {
  return e as unknown as EntryCols;
}

export function entryProjectId(e: GenericRow): string {
  return String(e.projectSourceId ?? raw(e).project_id ?? "");
}

export function entryServiceId(e: GenericRow): string {
  return String(ecols(e).serviceSourceId ?? raw(e).service_id ?? "");
}

export function entryIdentityId(e: GenericRow): string {
  return String(ecols(e).identitySourceId ?? raw(e).identity_id ?? "");
}

export function entrySeconds(e: GenericRow): number {
  return firstNumber(ecols(e).duration, raw(e).duration, e.amount);
}

export function entryIsBilled(e: GenericRow): boolean {
  return Boolean(ecols(e).billed ?? raw(e).billed) || e.status === "billed";
}

export function entryIsBillable(e: GenericRow): boolean {
  const b = ecols(e).billable ?? raw(e).billable;
  return b !== false && b !== 0 && e.status !== "non-billable";
}

export function entryNote(e: GenericRow): string {
  return String(ecols(e).note ?? raw(e).note ?? "");
}

export function entryDate(e: GenericRow): string {
  const r = raw(e);
  return String(
    ecols(e).localStartedAt ??
      r.local_started_at ??
      ecols(e).startedAt ??
      e.startDate ??
      r.started_at ??
      "",
  ).slice(0, 10);
}

/** A project's billable expenses as invoice lines (shared with the server). */
export { billableExpenseLines } from "../../../shared/project-expenses";

/** Exact hours for an invoice line (4 decimals = sub-second precision), so the amount matches the logged time. */
export const lineHours = entryHours;

/** Result of the generate_invoice action (src/server/repositories/resources.ts generateInvoiceFromTime). */
export type GenerateInvoiceResult = {
  ok: boolean;
  error?: string;
  code?: string;
  invoiceSourceId?: string;
  /** Project invoices: the billable expenses added, and those left off (another currency). */
  expensesAdded?: number;
  expensesOtherCurrency?: number;
  alreadyBilled?: Array<{ projectSourceId: string; title: string; billedAmount: string }>;
  preview?: {
    clientSourceId: string | null;
    currencyCode: string;
    total: number;
    entriesCount: number;
    lines: Array<{
      name: string;
      description: string;
      qty: number;
      unitCost: number;
      amount: number;
      rateSource: string;
      modernTimeEntries: string[];
    }>;
    alreadyBilled: Array<{ projectSourceId: string; title: string; billedAmount: string }>;
  };
};

/** Runs generate_invoice; returns the action result (an error result instead of throwing on 400). */
export async function runGenerateInvoice(
  resource: "timeEntries" | "projects",
  sourceId: string,
  body: Record<string, unknown>,
): Promise<GenerateInvoiceResult> {
  try {
    return await apiSend<GenerateInvoiceResult>(
      `/api/resources/${resource}/${encodeURIComponent(sourceId)}/actions/generate_invoice`,
      "POST",
      body,
    );
  } catch (err) {
    if (err instanceof ApiError && err.body && typeof err.body === "object")
      return err.body as GenerateInvoiceResult;
    throw err;
  }
}

/**
 * Generate a draft invoice for a project with the server's generate_invoice action, so the project page
 * bills exactly what the dashboard and Time Entry Details show (src/shared/time-rates.ts):
 * - flat-rate projects bill one line for the fixed price (asks before billing it a second time);
 * - hourly projects bill each unbilled, billable entry at the rate the project's billing method gives.
 * The server marks the time billed and links it to the invoice in the same request.
 */
export function useProjectInvoicing(opts: {
  clients: ClientRow[] | undefined;
  services?: GenericRow[] | undefined;
  baseCurrency: string;
  today: string;
  toast: (msg: string, kind?: "default" | "success" | "error") => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { clients, baseCurrency, toast } = opts;

  const generate = useCallback(
    async (project: GenericRow, _projectEntries?: GenericRow[]): Promise<string | null> => {
      const title = project.title ?? "Project";
      const clientId = projectClientId(project);
      if (!clientId || projectIsInternal(project)) {
        toast("Assign a client to this project before invoicing it.", "error");
        return null;
      }
      // `clients` is undefined for members who can't read clients (a contractor or employee who
      // manages the project): the server checks the client and bills in its currency then.
      const client = clients?.find((c) => c.sourceId === clientId);
      if (clients && !client) {
        toast(
          "This project's client no longer exists. Edit the project and choose a client.",
          "error",
        );
        return null;
      }
      const currency = client ? client.currencyCode || baseCurrency : null;

      // The server adds the project's unbilled billable expenses (in the invoice currency) to the
      // same invoice, from every expense on the project.
      const body = { ...(currency ? { currencyCode: currency } : {}), includeExpenses: true };

      setBusy(true);
      try {
        let res = await runGenerateInvoice("projects", project.sourceId, body);
        if (!res.ok && res.code === "already_billed") {
          const a = res.alreadyBilled?.[0];
          const ok = window.confirm(
            `"${a?.title || title}" has already been billed ${a?.billedAmount ?? ""}${currency ? ` ${currency}` : ""}. Bill the full flat rate again?`,
          );
          if (!ok) return null;
          res = await runGenerateInvoice("projects", project.sourceId, { ...body, rebill: true });
        }
        if (!res.ok) {
          toast(res.error || "Could not create the invoice.", "error");
          return null;
        }
        const n = res.expensesAdded ?? 0;
        const skipped = res.expensesOtherCurrency ?? 0;
        toast(
          `Draft invoice created for ${title}${n ? ` with ${n} billable expense${n === 1 ? "" : "s"}` : ""}` +
            (skipped
              ? `. ${skipped} expense${skipped === 1 ? " is" : "s are"} in another currency and ${skipped === 1 ? "was" : "were"} left off.`
              : ""),
          "success",
        );
        return res.invoiceSourceId ?? null;
      } catch (err) {
        toast(
          `Could not create invoice: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        return null;
      } finally {
        setBusy(false);
        await qc.invalidateQueries({ queryKey: ["resources"] });
        await qc.invalidateQueries({ queryKey: ["expenses"] });
        await qc.invalidateQueries({ queryKey: ["dashboard"] });
      }
    },
    [clients, baseCurrency, toast, qc],
  );

  return { generate, busy };
}
