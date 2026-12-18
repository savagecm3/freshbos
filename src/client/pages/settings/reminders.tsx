// Settings → Reminders: the late-payment reminders and late fee new invoices start with, and the
// reminder email. Like FreshBooks, changes apply to new invoices; a client's own settings (on the
// client) and an invoice's own settings (in the invoice editor) take precedence.
import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, useSaveSettings } from "../../lib/api";
import { Loading } from "../../components/ui";
import { Field, TextField } from "../../components/form-bits";
import { useToast } from "../../components/toast";
import { LateFeeEditor, ReminderRowsEditor } from "../../components/late-payments";
import {
  REMINDER_TEMPLATE_VARIABLES,
  defaultRemindersSettings,
  normalizeRemindersSettings,
} from "../../../shared/late-payments";
import type { RemindersSettings as Settings } from "../../../shared/late-payments";

const heading = (title: string, desc?: string) => (
  <>
    <h3 style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: "0 0 4px" }}>{title}</h3>
    {desc ? <p style={{ fontSize: 13, color: "#556b82", margin: "0 0 14px" }}>{desc}</p> : null}
  </>
);

export function RemindersSettings() {
  const toast = useToast();
  const qc = useQueryClient();
  const save = useSaveSettings("reminders");
  const q = useQuery({
    queryKey: ["settings", "reminders"],
    queryFn: async () =>
      normalizeRemindersSettings(await apiGet<Record<string, unknown>>("/api/settings/reminders")),
  });
  const [form, setForm] = useState<Settings | null>(null);
  useEffect(() => {
    if (q.data && !form) setForm(q.data);
  }, [q.data, form]);

  if (q.isLoading || !form) return <Loading />;

  const doSave = async () => {
    try {
      const res = (await save.mutateAsync(form as unknown as Record<string, unknown>)) as {
        data?: unknown;
      };
      setForm(normalizeRemindersSettings(res?.data ?? form));
      await qc.invalidateQueries({ queryKey: ["settings"] });
      toast("Reminders saved", "success");
    } catch (e) {
      toast(`Couldn't save reminders: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
      <div>
        {heading(
          "Payment Reminders",
          "Up to three emails to clients about unpaid invoices, each a number of days before or after the due date. Drafts and paid invoices never get one. These are the defaults for new invoices; set them for one client on the client, or for one invoice in the invoice editor.",
        )}
        <ReminderRowsEditor
          value={form.reminders}
          onChange={(reminders) => setForm({ ...form, reminders })}
        />
      </div>

      <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

      <div>
        {heading(
          "Reminder Email",
          `Variables, filled in when the reminder is sent: ${REMINDER_TEMPLATE_VARIABLES.map((v) => `{{${v}}}`).join(", ")}. A line with an empty {{invoice_link}} (no APP_URL set: the PDF is attached instead) or {{reminder_message}} is left out.`,
        )}
        <div className="form-grid">
          <TextField
            label="Subject"
            value={form.subject}
            onChange={(subject) => setForm({ ...form, subject })}
            full
          />
          <Field label="Message" full>
            <textarea
              className="input"
              style={{ minHeight: 190 }}
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
          </Field>
        </div>
        <button
          type="button"
          className="btn"
          style={{ marginTop: 8, fontSize: 12.5 }}
          onClick={() => {
            const d = defaultRemindersSettings();
            setForm({ ...form, subject: d.subject, body: d.body });
          }}
        >
          Restore the default email
        </button>
      </div>

      <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

      <div>
        {heading(
          "Late Fees",
          "Added once to an unpaid invoice as a “Late Fee” line, the set number of days after its due date. The invoice total, the client's balance and your reports include it. Applies to new invoices.",
        )}
        <div style={{ maxWidth: 460 }}>
          <LateFeeEditor
            value={form.lateFee}
            onChange={(lateFee) => setForm({ ...form, lateFee })}
          />
        </div>
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <button type="button" className="btn primary" onClick={doSave} disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </button>
        <Link to="/settings" style={{ color: "var(--accent)", fontWeight: 600, fontSize: 13.5 }}>
          Back to all settings
        </Link>
      </div>
    </div>
  );
}
