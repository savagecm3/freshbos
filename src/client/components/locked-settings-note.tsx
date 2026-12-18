// Shown on the screens whose settings decide how transactions post (taxes, expense categories,
// account mappings) while the books are locked: a locked period keeps the settings it was closed
// with (#170, src/server/repositories/period-closes.ts), so a change here applies from the day after
// the lock date.
import type { CSSProperties } from "react";
import { useSettingsSection } from "../lib/api";
import { formatDate } from "../lib/format";

/** The day after a YYYY-MM-DD date (YYYY-MM-DD), or null for anything else. */
export function dayAfter(date: string | null | undefined): string | null {
  const day = String(date ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The note's text for a lock date, or null when the books aren't locked. */
export function lockedSettingsText(
  lockDate: string | null | undefined,
  format: (date: string) => string = formatDate,
): string | null {
  const from = dayAfter(lockDate);
  return from
    ? `Changes apply from ${format(from)}. Locked periods keep the settings they were closed with.`
    : null;
}

/** Nothing unless the books are locked (and the user can read Settings → Accounting). */
export function LockedSettingsNote({ style }: { style?: CSSProperties }) {
  const accounting = useSettingsSection<{ financialLockDate?: string | null }>("accounting");
  const text = lockedSettingsText(accounting.data?.financialLockDate);
  if (!text) return null;
  return (
    <div className="notice" role="status" style={style}>
      {text}
    </div>
  );
}
