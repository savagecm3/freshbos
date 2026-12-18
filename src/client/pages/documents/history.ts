// "History and Comments" timeline for invoices and estimates. Only real records are shown:
// audit-log rows that belong to exactly this document, with the actor stored on the record.
import { useQuery } from "@tanstack/react-query";
import type { AuditAction, AuditFieldChange } from "../../../shared/audit-changes";
import { apiGet } from "../../lib/api";
import { formatDate } from "../../lib/format";

type Raw = Record<string, unknown>;
type AuditRow = {
  title?: string | null;
  type?: string | null;
  issueDate?: string | null;
  updatedAt?: string | null;
  rawJson?: unknown;
} & Record<string, unknown>;

export type HistoryEvent = { sortKey: string; date: string; actor: string; text: string };

/** Display name of the signed-in user (from GET /api/auth/session), or "" while unknown. */
export function useCurrentUserName(): string {
  const q = useQuery({
    queryKey: ["auth-session-user"],
    queryFn: async () => {
      const res = await fetch("/api/auth/session", { credentials: "same-origin" });
      if (!res.ok) return null;
      const body = (await res.json()) as { user?: Raw | null };
      return body.user ?? null;
    },
    staleTime: 60_000,
  });
  const u = q.data;
  if (!u) return "";
  const full = [u.firstName ?? u.first_name, u.lastName ?? u.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  return String(full || u.name || u.fullName || u.email || "");
}

/**
 * Audit-log rows that belong to this document: matched on the exact entity id, never by searching
 * descriptions (short numbers like "1" would match unrelated rows).
 */
export function documentAuditEvents(
  rows: AuditRow[] | undefined,
  entityType: "invoice" | "estimate",
  sourceId: string,
): HistoryEvent[] {
  const idKeys =
    entityType === "invoice"
      ? ["invoiceId", "invoiceSourceId", "invoiceid"]
      : ["estimateId", "estimateSourceId", "estimateid"];
  return (rows ?? [])
    .filter((a) => {
      if (!sourceId) return false;
      const r = (a.rawJson ?? {}) as Raw;
      if (
        String(r.entityType ?? a.entityType ?? "") === entityType &&
        String(r.entitySourceId ?? a.entitySourceId ?? "") === sourceId
      ) {
        return true;
      }
      return idKeys.some((k) => String(r[k] ?? a[k] ?? "") === sourceId && sourceId !== "");
    })
    .map((a) => {
      const r = (a.rawJson ?? {}) as Raw;
      const when = String(r.createdAt ?? r.created_at ?? a.issueDate ?? a.updatedAt ?? "");
      return {
        sortKey: when,
        date: formatDate(when),
        actor: String(r.actorName ?? r.userName ?? r.user_name ?? r.author ?? ""),
        text: String(r.description ?? a.title ?? ""),
      };
    })
    .filter((e) => e.text);
}

export function sortHistory(events: HistoryEvent[]): HistoryEvent[] {
  return [...events].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
}

/** One audited change to a financial record (GET /api/resources/:resource/:sourceId/history). */
export type RecordChange = {
  id: number;
  at: string;
  /** When, in the business's timezone ("YYYY-MM-DD HH:MM"). */
  localAt: string;
  timeZone: string;
  type: string;
  action: AuditAction;
  actor: string;
  changes: AuditFieldChange[];
  summary: string;
};

/**
 * The record's audited changes, oldest first (#171): who changed which accounting field, from what
 * to what. `version` (say, the record's amount and updated time) refetches it after an edit.
 */
export function useRecordChanges(
  resource: string,
  sourceId: string | null | undefined,
  version?: unknown,
): RecordChange[] {
  const path =
    resource === "taxPayments"
      ? `/api/tax-payments/${encodeURIComponent(sourceId ?? "")}/history`
      : `/api/resources/${resource}/${encodeURIComponent(sourceId ?? "")}/history`;
  const q = useQuery({
    enabled: Boolean(sourceId),
    queryKey: ["record-history", resource, sourceId, version ?? null],
    queryFn: () => apiGet<{ data: RecordChange[] }>(path).then((r) => r.data),
    retry: false,
  });
  return q.data ?? [];
}

/** Audited edits, deletions and restores as history rows (the document shows its own creation). */
export function recordChangeEvents(changes: RecordChange[]): HistoryEvent[] {
  return changes
    .filter((c) => c.action !== "create")
    .map((c) => ({
      sortKey: c.at,
      date: formatDate(c.localAt.slice(0, 10)),
      actor: c.actor,
      text: c.summary,
    }));
}
