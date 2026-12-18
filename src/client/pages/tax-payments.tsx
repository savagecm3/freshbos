// Accounting → Tax Payments (/tax-payments): record the sales tax paid to the tax agency (a
// remittance) or refunded by it. Each one posts Dr Sales Taxes Payable / Cr Cash, shows on the Tax
// Payments and Sales Tax Summary reports, and can be matched in bank reconciliation.
// Server: src/server/repositories/tax-payments.ts.
import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Edit2, Plus, Trash2 } from "lucide-react";
import { apiGet, apiSend, errorMessage, useResourceList } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { EmptyState, Loading, PageHeader } from "../components/ui";
import { Field, Modal } from "../components/form-bits";
import { MoneyInput, Select } from "../components/inputs";
import { useToast } from "../components/toast";
import { formatDate, money } from "../lib/format";
import { useCanRequest } from "../lib/can";
import { useBusinessProfile, useToday } from "../lib/business";
import { currencyChoices } from "./reporting/currencies";

type TaxPayment = {
  sourceId: string;
  taxName: string;
  date: string;
  amount: string;
  currencyCode: string;
  periodStart: string | null;
  periodEnd: string | null;
  reference: string | null;
  notes: string | null;
  matched: boolean;
  reconciled: boolean;
};

const QUERY_KEY = ["tax-payments"];

export function TaxPaymentsPage() {
  const can = useCanRequest();
  const canWrite = can("POST", "/api/tax-payments");
  const canDelete = can("DELETE", "/api/tax-payments/x");
  const toast = useToast();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => apiGet<{ taxPayments: TaxPayment[] }>("/api/tax-payments"),
  });
  const [editing, setEditing] = useState<TaxPayment | "new" | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: QUERY_KEY });
    void qc.invalidateQueries({ queryKey: ["report"] });
  };

  const remove = async (p: TaxPayment) => {
    if (!window.confirm(`Delete this ${p.taxName} payment of ${money(p.amount, p.currencyCode)}?`))
      return;
    try {
      await apiSend(`/api/tax-payments/${encodeURIComponent(p.sourceId)}`, "DELETE");
      toast("Tax payment deleted", "success");
      refresh();
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  const rows = q.data?.taxPayments ?? [];
  return (
    <div>
      <PageHeader
        title="Tax Payments"
        description="Record the sales tax you pay to the tax agency, or get back from it. Each payment lowers Sales Taxes Payable and comes out of cash."
        actions={
          <>
            <Link to="/reports/$reportId" params={{ reportId: "tax-payments" }} className="btn">
              Tax Payments report
            </Link>
            <Link to="/reports/$reportId" params={{ reportId: "tax-summary" }} className="btn">
              Sales Tax Summary
            </Link>
            {canWrite ? (
              <button type="button" className="btn primary" onClick={() => setEditing("new")}>
                <Plus size={16} /> Record Tax Payment
              </button>
            ) : null}
          </>
        }
      />
      {q.isLoading ? (
        <Loading />
      ) : rows.length === 0 ? (
        <EmptyState message="No tax payments yet. When you file a sales tax return and pay it, record the payment here." />
      ) : (
        <table className="tbl" style={{ width: "100%" }}>
          <thead>
            <tr>
              <th>Date</th>
              <th>Tax</th>
              <th>Period covered</th>
              <th>Reference</th>
              <th style={{ textAlign: "right" }}>Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.sourceId}>
                <td>{formatDate(p.date)}</td>
                <td>{p.taxName}</td>
                <td>
                  {p.periodEnd
                    ? `${p.periodStart ? formatDate(p.periodStart) : "…"} – ${formatDate(p.periodEnd)}`
                    : "—"}
                </td>
                <td>
                  {p.reference || "—"}
                  {p.reconciled ? (
                    <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
                      Reconciled
                    </span>
                  ) : p.matched ? (
                    <span className="muted" style={{ marginLeft: 8, fontSize: 12 }}>
                      Matched
                    </span>
                  ) : null}
                </td>
                <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                  {Number(p.amount) < 0
                    ? `${money(Math.abs(Number(p.amount)), p.currencyCode)} refund`
                    : money(p.amount, p.currencyCode)}
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  {canWrite ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label="Edit tax payment"
                      onClick={() => setEditing(p)}
                    >
                      <Edit2 size={14} />
                    </button>
                  ) : null}{" "}
                  {canDelete && !p.reconciled ? (
                    <button
                      type="button"
                      className="btn sm"
                      aria-label="Delete tax payment"
                      onClick={() => remove(p)}
                    >
                      <Trash2 size={14} />
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing ? (
        <TaxPaymentModal
          payment={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            toast(message, "success");
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

function TaxPaymentModal({
  payment,
  onClose,
  onSaved,
}: {
  payment: TaxPayment | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const toast = useToast();
  const profile = useBusinessProfile();
  const today = useToday();
  const taxes = useResourceList<GenericRow & { name?: string | null }>("taxes");
  const initialAmount = payment ? payment.amount.replace(/^-/, "") : "";
  const [taxName, setTaxName] = useState(payment?.taxName ?? "");
  const [date, setDate] = useState(payment?.date ?? today);
  const [amount, setAmount] = useState(initialAmount);
  const [refund, setRefund] = useState(payment ? payment.amount.startsWith("-") : false);
  const [currency, setCurrency] = useState(payment?.currencyCode ?? profile.currency);
  const [periodStart, setPeriodStart] = useState(payment?.periodStart ?? "");
  const [periodEnd, setPeriodEnd] = useState(payment?.periodEnd ?? "");
  const [reference, setReference] = useState(payment?.reference ?? "");
  const [notes, setNotes] = useState(payment?.notes ?? "");
  const [busy, setBusy] = useState(false);

  const taxOptions = useMemo(() => {
    const names = new Set<string>();
    for (const t of taxes.data ?? []) if (t.name) names.add(String(t.name).trim());
    if (payment?.taxName) names.add(payment.taxName);
    return Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .map((n) => ({ value: n, label: n }));
  }, [taxes.data, payment?.taxName]);
  const currencyOptions = useMemo(
    () =>
      currencyChoices([profile.currency, payment?.currencyCode]).map((c) => ({
        value: c,
        label: c,
      })),
    [profile.currency, payment?.currencyCode],
  );

  const submit = async () => {
    const clean = amount.replaceAll(",", "").trim().replace(/^-/, "");
    setBusy(true);
    try {
      const body = {
        taxName,
        date,
        amount: clean ? `${refund ? "-" : ""}${clean}` : "",
        currencyCode: currency,
        periodStart: periodStart || null,
        periodEnd: periodEnd || null,
        reference: reference || null,
        notes: notes || null,
      };
      if (payment) {
        await apiSend(`/api/tax-payments/${encodeURIComponent(payment.sourceId)}`, "PATCH", body);
        onSaved("Tax payment updated");
      } else {
        await apiSend("/api/tax-payments", "POST", body);
        onSaved(refund ? "Tax refund recorded" : "Tax payment recorded");
      }
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={payment ? "Edit Tax Payment" : "Record Tax Payment"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !taxName || !date || amount.trim() === ""}
            onClick={submit}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <Field label="Tax" required>
          {taxOptions.length > 0 ? (
            <Select
              value={taxName}
              options={taxOptions}
              onChange={setTaxName}
              placeholder="Choose a tax"
            />
          ) : (
            <input
              className="input"
              value={taxName}
              placeholder="GST"
              onChange={(e) => setTaxName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Payment date" required>
          <input
            className="input"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>
        <Field label="Amount" required>
          <MoneyInput value={amount} onChange={setAmount} currency={currency} />
        </Field>
        <Field label="Currency">
          <Select value={currency} options={currencyOptions} onChange={setCurrency} searchable />
        </Field>
        <Field label="Type" full>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={refund} onChange={(e) => setRefund(e.target.checked)} />
            This is a refund from the tax agency (money in)
          </label>
        </Field>
        <Field label="Period covered: start">
          <input
            className="input"
            type="date"
            value={periodStart}
            onChange={(e) => setPeriodStart(e.target.value)}
          />
        </Field>
        <Field
          label="Period covered: end"
          hint="The filing period this pays for. Reports count the payment in that period."
        >
          <input
            className="input"
            type="date"
            value={periodEnd}
            onChange={(e) => setPeriodEnd(e.target.value)}
          />
        </Field>
        <Field label="Reference">
          <input
            className="input"
            value={reference}
            placeholder="Confirmation number"
            onChange={(e) => setReference(e.target.value)}
          />
        </Field>
        <Field label="Notes" full>
          <textarea
            className="input"
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </Field>
      </div>
    </Modal>
  );
}
