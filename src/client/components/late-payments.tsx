// Editors for late-payment reminders and late fees, used by Settings → Reminders, the invoice editor
// ("Settings for this invoice") and the client form. Shapes and rules: src/shared/late-payments.ts.
import { Toggle } from "./inputs";
import {
  MAX_REMINDER_DAYS,
  defaultLateFee,
  defaultReminders,
  describeReminder,
} from "../../shared/late-payments";
import type { LateFee, LateReminder } from "../../shared/late-payments";

// Wraps in narrow places (the invoice editor's settings panel): the select drops to its own line.
const rowStyle = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
} as const;

const smallInput = { height: 32, fontSize: 12.5 } as const;

function clampDays(v: string): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(MAX_REMINDER_DAYS, Math.max(0, n)) : 0;
}

/** Always three reminder slots, so each one can be switched on. */
export function reminderSlots(value: LateReminder[] | null | undefined): LateReminder[] {
  const defaults = defaultReminders();
  return defaults.map((d, i) => ({ ...d, ...(value?.[i] ?? {}), position: i + 1 }));
}

export function ReminderRowsEditor({
  value,
  onChange,
  showMessages,
}: {
  value: LateReminder[] | null | undefined;
  onChange: (v: LateReminder[]) => void;
  /** Show each reminder's optional personal message. */
  showMessages?: boolean;
}) {
  const rows = reminderSlots(value);
  const update = (i: number, patch: Partial<LateReminder>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {rows.map((r, i) => (
        <div key={r.position} style={{ display: "grid", gap: 6 }}>
          <div style={rowStyle}>
            <Toggle
              checked={r.enabled}
              onChange={(v) => update(i, { enabled: v })}
              label={<span style={{ fontSize: 12.5 }}>Reminder {r.position}</span>}
            />
            <input
              className="input"
              type="number"
              min={0}
              max={MAX_REMINDER_DAYS}
              aria-label={`Reminder ${r.position}: days`}
              style={{ ...smallInput, width: 70 }}
              value={r.delay}
              disabled={!r.enabled}
              onChange={(e) => update(i, { delay: clampDays(e.target.value) })}
            />
            <select
              className="select"
              aria-label={`Reminder ${r.position}: before or after the due date`}
              style={{ ...smallInput, flex: "1 1 180px", minWidth: 0 }}
              value={r.when}
              disabled={!r.enabled}
              onChange={(e) =>
                update(i, { when: e.target.value === "before" ? "before" : "after" })
              }
            >
              <option value="before">days before the due date</option>
              <option value="after">days after the due date</option>
            </select>
          </div>
          {showMessages && r.enabled ? (
            <textarea
              className="input"
              aria-label={`Reminder ${r.position}: personal message`}
              placeholder="Optional personal message for this reminder"
              style={{ minHeight: 48, fontSize: 12.5 }}
              value={r.body}
              onChange={(e) => update(i, { body: e.target.value.slice(0, 4096) })}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/** "Reminders 1 day before and 7 days after the due date", or "Off". */
export function summarizeReminders(value: LateReminder[] | null | undefined): string {
  const on = (value ?? []).filter((r) => r.enabled);
  if (!on.length) return "Off";
  return on.map((r) => describeReminder(r)).join(", ");
}

const FEE_KINDS = [
  { value: "percent:outstanding", label: "% of the outstanding balance" },
  { value: "percent:total", label: "% of the invoice total" },
  { value: "flat", label: "Flat amount" },
];

export function LateFeeEditor({
  value,
  onChange,
  currencyCode,
}: {
  value: LateFee | null | undefined;
  onChange: (v: LateFee) => void;
  currencyCode?: string;
}) {
  const fee = { ...defaultLateFee(), ...(value ?? {}) };
  const set = (patch: Partial<LateFee>) => onChange({ ...fee, ...patch });
  const kind = fee.type === "flat" ? "flat" : `percent:${fee.calculation_type}`;
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <Toggle
        checked={fee.enabled}
        onChange={(v) => set({ enabled: v })}
        label={<span style={{ fontSize: 12.5 }}>Charge a late fee</span>}
      />
      {fee.enabled ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "96px minmax(0, 1fr)", gap: 8 }}>
            <input
              className="input"
              type="number"
              min={0}
              step="0.01"
              aria-label={fee.type === "flat" ? `Late fee (${currencyCode ?? ""})` : "Late fee %"}
              style={smallInput}
              value={fee.value === "0" ? "" : fee.value}
              placeholder={fee.type === "flat" ? "0.00" : "0"}
              onChange={(e) => set({ value: e.target.value })}
            />
            <select
              className="select"
              aria-label="How the late fee is worked out"
              style={smallInput}
              value={kind}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "flat") set({ type: "flat" });
                else
                  set({
                    type: "percent",
                    calculation_type: v.endsWith("total") ? "total" : "outstanding",
                  });
              }}
            >
              {FEE_KINDS.map((k) => (
                <option key={k.value} value={k.value}>
                  {k.value === "flat" && currencyCode ? `Flat amount (${currencyCode})` : k.label}
                </option>
              ))}
            </select>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
            Added
            <input
              className="input"
              type="number"
              min={0}
              max={MAX_REMINDER_DAYS}
              aria-label="Days after the due date"
              style={{ ...smallInput, width: 74 }}
              value={fee.days}
              onChange={(e) => set({ days: clampDays(e.target.value) })}
            />
            days after the due date, once
          </label>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 74px", gap: 8 }}>
            <input
              className="input"
              aria-label="Late fee tax name"
              placeholder="Tax on the fee (optional)"
              style={smallInput}
              value={fee.first_tax_name ?? ""}
              onChange={(e) => set({ first_tax_name: e.target.value || null })}
            />
            <input
              className="input"
              type="number"
              min={0}
              max={100}
              step="0.001"
              aria-label="Late fee tax %"
              placeholder="%"
              style={smallInput}
              value={fee.first_tax_percent === "0" ? "" : fee.first_tax_percent}
              onChange={(e) => set({ first_tax_percent: e.target.value || "0" })}
            />
          </div>
        </>
      ) : null}
    </div>
  );
}

/** "10% of the outstanding balance, 30 days after the due date", or "Off". */
export function summarizeLateFee(value: LateFee | null | undefined, currencyCode?: string): string {
  if (!value?.enabled || !(Number(value.value) > 0)) return "Off";
  const what =
    value.type === "flat"
      ? `${currencyCode ? `${currencyCode} ` : ""}${Number(value.value).toFixed(2)}`
      : `${Number(value.value)}% of the ${value.calculation_type === "total" ? "invoice total" : "outstanding balance"}`;
  return `${what}, ${value.days} day${value.days === 1 ? "" : "s"} after the due date`;
}
