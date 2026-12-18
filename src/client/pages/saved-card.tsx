import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, Landmark, RotateCw } from "lucide-react";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";

type SavedCardResponse = {
  data: {
    kind?: "card" | "bank";
    label?: string;
    brand: string;
    last4: string;
    expMonth: number | null;
    expYear: number | null;
    savedAt: string;
  } | null;
  autoBill: { enabled: boolean; stripeReady: boolean };
};

function cardName(brand: string, last4: string): string {
  const b = brand && brand !== "card" ? brand.charAt(0).toUpperCase() + brand.slice(1) : "Card";
  return last4 ? `${b} ending ${last4}` : b;
}

/**
 * The client's saved card for automatic billing (brand, last 4, expiry), with Remove. Shown when a
 * card is saved or one of the client's recurring templates charges a saved card.
 */
export function SavedCardBar({ clientSourceId }: { clientSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [removing, setRemoving] = useState(false);
  const path = `/api/clients/${encodeURIComponent(clientSourceId)}/saved-card`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["saved-card", clientSourceId],
    queryFn: () => apiGet<SavedCardResponse>(path),
  });
  if (!canRead || !q.data) return null;
  const { data: card, autoBill } = q.data;
  if (!card && !autoBill.enabled) return null;

  if (!card) {
    return (
      <div className="saved-card-bar" role="status">
        <span>
          <CreditCard size={15} aria-hidden /> Automatic billing is on, but no card or bank account
          is saved yet.{" "}
          {autoBill.stripeReady
            ? "The client's card or bank account is saved the next time they pay one of their invoices online."
            : "Set up Stripe in Settings → Payments so clients can pay online and save a card or bank account."}
        </span>
      </div>
    );
  }

  const bank = card.kind === "bank";
  const name = card.label || cardName(card.brand, card.last4);
  const expires =
    card.expMonth && card.expYear
      ? `expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`
      : "";
  const remove = async () => {
    if (
      !window.confirm(
        `Remove the ${name}? Recurring invoices will go out with a pay link until the client pays online again.`,
      )
    )
      return;
    setRemoving(true);
    try {
      await apiSend(path, "DELETE");
      await qc.invalidateQueries({ queryKey: ["saved-card", clientSourceId] });
      toast(bank ? "Saved bank account removed" : "Saved card removed", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't remove the card"), "error");
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="saved-card-bar" role="status">
      <span>
        {bank ? <Landmark size={15} aria-hidden /> : <CreditCard size={15} aria-hidden />}{" "}
        {bank ? "Saved bank account" : "Saved card"}: <strong>{name}</strong>
        {expires ? ` (${expires})` : ""}
        {autoBill.enabled
          ? bank
            ? ". Recurring invoices set to auto-bill are debited from it (bank debits take a few business days to clear)."
            : ". Recurring invoices set to auto-bill are charged to it."
          : ". No recurring template charges it right now."}
      </span>
      {can("DELETE", path) ? (
        <button type="button" className="btn sm" onClick={remove} disabled={removing}>
          {removing ? "Removing…" : bank ? "Remove bank account" : "Remove card"}
        </button>
      ) : null}
    </div>
  );
}

type AutoPayResponse = {
  data: {
    status: "pending" | "paid" | "failed" | "retrying";
    method: "card" | "bank";
    paymentMethod: string | null;
    message: string | null;
    attempt: number;
    retryAt: string | null;
    canRetry: boolean;
  } | null;
};

/**
 * An invoice's automatic payment, as FreshBooks shows it: charging (a bank debit takes days),
 * Retry (failed, tried again within 24 hours) or Declined, with Retry payment for owners and admins.
 * Hidden when the invoice was never auto-billed or is paid.
 */
export function AutoPayBar({ invoiceSourceId }: { invoiceSourceId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const [retrying, setRetrying] = useState(false);
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/autopay`;
  const canRead = can("GET", path);
  const q = useQuery({
    enabled: canRead,
    queryKey: ["autopay", invoiceSourceId],
    queryFn: () => apiGet<AutoPayResponse>(path),
  });
  const state = q.data?.data;
  if (!canRead || !state || state.status === "paid") return null;
  const what =
    state.paymentMethod || (state.method === "bank" ? "The saved bank account" : "The saved card");
  const when = state.retryAt
    ? new Date(state.retryAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : null;
  let text: string;
  if (state.status === "pending") {
    text =
      state.method === "bank"
        ? `AutoPay: ${what} is being debited. Bank payments take a few business days to clear; the payment is recorded when it does.`
        : `AutoPay: ${what} is being charged. The payment is recorded when Stripe confirms it.`;
  } else if (state.status === "retrying") {
    text = `AutoPay failed: ${state.message || "the payment didn't go through"}. ${what} will be tried again${when ? ` on ${when}` : " within 24 hours"}. The client was emailed.`;
  } else {
    text = `AutoPay declined: ${state.message || "the payment didn't go through"}. It won't be retried automatically; the client can pay with the invoice's link.`;
  }
  const retry = async () => {
    if (!window.confirm(`Charge ${what} again now for what's due on this invoice?`)) return;
    setRetrying(true);
    try {
      await apiSend(path, "POST", {});
      toast("Payment retried", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't retry the payment"), "error");
    } finally {
      setRetrying(false);
      await qc.invalidateQueries({ queryKey: ["autopay", invoiceSourceId] });
    }
  };
  return (
    <div className="saved-card-bar" role="status" style={{ marginBottom: 14 }}>
      <span>
        {state.method === "bank" ? (
          <Landmark size={15} aria-hidden />
        ) : (
          <CreditCard size={15} aria-hidden />
        )}{" "}
        {text}
      </span>
      {state.canRetry && can("POST", path) ? (
        <button type="button" className="btn sm" onClick={retry} disabled={retrying}>
          <RotateCw size={14} aria-hidden /> {retrying ? "Retrying…" : "Retry payment"}
        </button>
      ) : null}
    </div>
  );
}
