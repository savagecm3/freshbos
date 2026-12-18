/**
 * Refund an online (Stripe or PayPal) payment, as in FreshBooks: Full Refund or Other Amount, with a
 * reason. The refund goes through the gateway; the payment and its invoice update when it confirms.
 */
import { useEffect, useState } from "react";
import { apiGet, apiSend } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { formatDate, money } from "../lib/format";
import { Field, Modal } from "./form-bits";
import { MoneyInput, Select } from "./inputs";
import { useToast } from "./toast";

type RefundInfo = {
  currencyCode: string;
  charged: string;
  refunded: string;
  pending: string;
  refundable: string;
  refunds: Array<{ id: string; amount: string; status: string; date: string; source: string }>;
};

const REASONS = [
  { value: "requested_by_customer", label: "Requested by Customer" },
  { value: "duplicate", label: "Duplicate" },
  { value: "fraudulent", label: "Fraudulent" },
];

type PaymentLike = Pick<GenericRow, "sourceId"> & {
  gateway?: string | null;
  rawJson?: Record<string, unknown> | null;
};

/** Online payments made through Stripe or PayPal; the server has the final say. */
export function isStripePayment(p: PaymentLike): boolean {
  const gw = String(p.gateway ?? p.rawJson?.gateway ?? "").toLowerCase();
  return gw === "stripe" || gw === "paypal";
}

/** The refund endpoint is for owners and admins: `false` hides the Refund action for others. */
export function useCanRefundPayments(): boolean {
  const can = useCanRequest();
  return can("POST", "/api/payments/0/refund");
}

/** "Refunded 25.00 USD" for a payment Stripe refunded, else null. */
export function refundedLabel(p: PaymentLike, currency: string): string | null {
  const refunded = Number(p.rawJson?.refunded_amount ?? 0);
  if (!(refunded > 0)) return null;
  const original = Number(p.rawJson?.original_amount ?? 0);
  return original > 0 && refunded >= original
    ? `Refunded in full (${money(refunded, currency)})`
    : `Refunded ${money(refunded, currency)}`;
}

export function RefundPaymentModal({
  payment,
  onClose,
  onDone,
}: {
  payment: PaymentLike;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [info, setInfo] = useState<RefundInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"full" | "other">("full");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("requested_by_customer");
  const [saving, setSaving] = useState(false);
  const [gateway, setGateway] = useState<"Stripe" | "PayPal">("Stripe");
  // One per form: Stripe returns the same refund if this request is sent again.
  const [requestId] = useState(() => crypto.randomUUID());
  const path = `/api/payments/${encodeURIComponent(payment.sourceId)}/refund`;

  useEffect(() => {
    let live = true;
    apiGet<{ data: RefundInfo; warning: string | null; gateway?: string }>(path)
      .then((res) => {
        if (!live) return;
        setGateway(res.gateway === "PayPal" ? "PayPal" : "Stripe");
        setInfo(res.data);
        setAmount(res.data.refundable);
      })
      .catch((err) => live && setLoadError(err instanceof Error ? err.message : String(err)));
    return () => {
      live = false;
    };
  }, [path]);

  const currency = info?.currencyCode ?? "";
  const refundable = Number(info?.refundable ?? 0);

  const save = async () => {
    if (!info) return;
    const value = mode === "full" ? refundable : Number(amount) || 0;
    if (!(value > 0)) return toast("Enter an amount greater than zero", "error");
    if (value > refundable)
      return toast(`You can refund up to ${money(refundable, currency)}`, "error");
    setSaving(true);
    try {
      const res = await apiSend<{ refund: { status: string } | null }>(path, "POST", {
        amount: mode === "full" ? null : value.toFixed(2),
        reason,
        requestId,
      });
      const pending = res.refund && res.refund.status !== "succeeded";
      toast(
        pending
          ? `Refund of ${money(value, currency)} started. The payment updates when ${gateway} completes it.`
          : `Refunded ${money(value, currency)}`,
        "success",
      );
      onDone();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't refund the payment", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Refund Payment"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={save}
            disabled={saving || !info || refundable <= 0}
          >
            {saving ? "Refunding…" : "Refund"}
          </button>
        </>
      }
    >
      {loadError ? (
        <p className="muted" style={{ marginTop: 0 }}>
          {loadError}
        </p>
      ) : !info ? (
        <p className="muted" style={{ marginTop: 0 }}>
          Loading…
        </p>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>
            {gateway === "PayPal"
              ? "The money goes back to the client's PayPal account. PayPal may keep its fee."
              : "The money goes back to the client's card through Stripe. Stripe's fee isn't returned."}
            Charged {money(info.charged, currency)}
            {Number(info.refunded) > 0 ? `, refunded ${money(info.refunded, currency)}` : ""}
            {Number(info.pending) > 0 ? `, ${money(info.pending, currency)} pending` : ""}.
          </p>
          {info.refunds.length > 0 ? (
            <ul className="muted" style={{ margin: "0 0 12px", paddingLeft: 18, fontSize: 13 }}>
              {info.refunds.map((r) => (
                <li key={r.id}>
                  {money(r.amount, currency)} on {formatDate(r.date)} ({r.status.replace("_", " ")}
                  {r.source === "stripe"
                    ? ", in Stripe"
                    : r.source === "paypal"
                      ? ", in PayPal"
                      : ""}
                  )
                </li>
              ))}
            </ul>
          ) : null}
          {refundable > 0 ? (
            <>
              <Field label="Refund">
                <div style={{ display: "flex", gap: 16 }}>
                  <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="radio"
                      checked={mode === "full"}
                      onChange={() => setMode("full")}
                    />
                    Full Refund ({money(refundable, currency)})
                  </label>
                  <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="radio"
                      checked={mode === "other"}
                      onChange={() => setMode("other")}
                    />
                    Other Amount
                  </label>
                </div>
              </Field>
              {mode === "other" ? (
                <Field label={`Amount (${currency})`}>
                  <MoneyInput value={amount} onChange={setAmount} currency={currency} />
                </Field>
              ) : null}
              <Field label="Reason">
                <Select value={reason} options={REASONS} onChange={setReason} />
              </Field>
            </>
          ) : (
            <p style={{ margin: 0 }}>This payment has been refunded in full.</p>
          )}
        </>
      )}
    </Modal>
  );
}
