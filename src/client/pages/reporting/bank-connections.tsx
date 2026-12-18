// Real bank connections (from the bank_connections table), shared by the Dashboard and Accounting hub.
import { Link } from "@tanstack/react-router";
import type { GenericRow } from "../../lib/api";
import { defaultLocale } from "../../lib/format";

export type BankConnectionRow = GenericRow & {
  institutionName?: string | null;
  accountName?: string | null;
  accountMask?: string | null;
  accountType?: string | null;
  lastSyncedAt?: string | null;
};

export function connectionLabel(c: BankConnectionRow): string {
  const name = c.accountName || c.title || "Account";
  return c.accountMask ? `${name} (•••• ${c.accountMask})` : name;
}

/** "3 days ago", "2 months ago" in the business locale. */
export function relativeTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "Never synced";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "Never synced";
  const diffSec = Math.round((t - now.getTime()) / 1000);
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ];
  try {
    const rtf = new Intl.RelativeTimeFormat(defaultLocale(), { numeric: "auto" });
    for (const [unit, sec] of units) {
      if (Math.abs(diffSec) >= sec) return rtf.format(Math.round(diffSec / sec), unit);
    }
    return rtf.format(0, "minute");
  } catch {
    return new Date(iso).toLocaleDateString();
  }
}

export function statusBadge(status: string | null | undefined): {
  label: string;
  className: string;
} {
  const s = (status ?? "").toLowerCase();
  if (s === "active" || s === "connected" || s === "ok")
    return { label: "Connected", className: "badge green" };
  if (s === "error" || s === "disconnected" || s === "reauth" || s === "login_required")
    return { label: "Needs attention", className: "badge red" };
  if (s === "manual" || s === "csv" || s === "imported")
    return { label: "Imported", className: "badge" };
  return {
    label: status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown",
    className: "badge",
  };
}

/** Empty state shown when no bank account is connected or imported. */
export function NoBankConnections() {
  return (
    <div
      style={{
        padding: "18px 20px",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 16,
        flexWrap: "wrap",
      }}
    >
      <div style={{ fontSize: 13.5, color: "var(--text-muted)" }}>
        No bank accounts yet. Connect a bank or import a CSV statement to start reconciling
        transactions.
      </div>
      <Link to="/banking" className="btn primary sm">
        Connect a bank / import CSV
      </Link>
    </div>
  );
}
