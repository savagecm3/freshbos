/**
 * Charge card (the virtual terminal, FreshBooks Advanced Payments): an owner or admin enters the
 * client's card in Stripe's Payment Element and charges it on the invoice, optionally saving it for
 * AutoPay. The card is typed into Stripe's own field (an iframe from js.stripe.com) and goes to
 * Stripe directly; Freshbos only makes the PaymentIntent and records the payment.
 */
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { useCanRequest } from "../lib/can";
import { money } from "../lib/format";
import { Field, Modal } from "./form-bits";
import { MoneyInput } from "./inputs";
import { useToast } from "./toast";

type ChargeInfo = {
  available: boolean;
  reason: string | null;
  publishableKey: string | null;
  outstanding: string;
  currencyCode: string;
  canSaveCard: boolean;
};

/* Just the parts of Stripe.js used here. */
type StripeElement = {
  mount: (el: HTMLElement) => void;
  destroy: () => void;
  on: (event: string, handler: (e: { error?: { message?: string } }) => void) => void;
};
type StripeElements = {
  create: (type: "payment", options?: Record<string, unknown>) => StripeElement;
  update: (options: Record<string, unknown>) => void;
  submit: () => Promise<{ error?: { message?: string } }>;
};
type StripeJs = {
  elements: (options: Record<string, unknown>) => StripeElements;
  confirmPayment: (options: Record<string, unknown>) => Promise<{
    error?: { message?: string };
    paymentIntent?: { id: string; status: string };
  }>;
};
declare global {
  interface Window {
    Stripe?: (key: string) => StripeJs;
  }
}

let stripeScript: Promise<void> | null = null;
/** Loads Stripe.js from Stripe (it must be, for the card field to be Stripe's). */
function loadStripeJs(): Promise<void> {
  if (window.Stripe) return Promise.resolve();
  stripeScript ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://js.stripe.com/v3/";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      stripeScript = null;
      reject(new Error("Stripe couldn't be loaded. Check your connection and try again."));
    };
    document.head.appendChild(script);
  });
  return stripeScript;
}

const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
const toMinor = (value: number, currency: string) =>
  ZERO_DECIMAL.has(currency) ? Math.round(value) : Math.round(value * 100);

/** "Charge card" for the invoice's More Actions: shown to owners and admins. */
export function useCanChargeCard(invoiceSourceId: string): boolean {
  const can = useCanRequest();
  return can("POST", `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge`);
}

export function ChargeCardModal({
  invoiceSourceId,
  onClose,
}: {
  invoiceSourceId: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const path = `/api/invoices/${encodeURIComponent(invoiceSourceId)}/charge`;
  const q = useQuery({
    queryKey: ["charge-card", invoiceSourceId],
    queryFn: () => apiGet<{ data: ChargeInfo }>(path),
  });
  const info = q.data?.data;
  const [amount, setAmount] = useState("");
  const [saveCard, setSaveCard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  // One per form: a retried request gets the same PaymentIntent back from Stripe.
  const [requestId] = useState(() => crypto.randomUUID().replaceAll("-", ""));
  const mountRef = useRef<HTMLDivElement | null>(null);
  const stripeRef = useRef<{ stripe: StripeJs; elements: StripeElements } | null>(null);

  const currency = info?.currencyCode ?? "USD";
  const value = amount.trim() ? Number(amount) : Number(info?.outstanding ?? 0);

  useEffect(() => {
    if (!info?.available || !info.publishableKey || !mountRef.current) return;
    let element: StripeElement | null = null;
    let live = true;
    loadStripeJs()
      .then(() => {
        if (!live || !window.Stripe || !mountRef.current) return;
        const stripe = window.Stripe(info.publishableKey!);
        const elements = stripe.elements({
          mode: "payment",
          amount: toMinor(Number(info.outstanding), info.currencyCode),
          currency: info.currencyCode.toLowerCase(),
          paymentMethodTypes: ["card"],
        });
        element = elements.create("payment", { layout: "tabs" });
        element.on("ready", () => live && setReady(true));
        // A wrong publishable key, or Stripe unreachable: say so instead of an empty box.
        element.on(
          "loaderror",
          (e) =>
            live &&
            setError(
              e.error?.message ||
                "Stripe's card field couldn't load. Check the publishable key in Settings → Payments.",
            ),
        );
        element.mount(mountRef.current);
        stripeRef.current = { stripe, elements };
      })
      .catch((err) => live && setError(errorMessage(err, "Stripe couldn't be loaded")));
    return () => {
      live = false;
      element?.destroy();
      stripeRef.current = null;
    };
  }, [info?.available, info?.publishableKey, info?.outstanding, info?.currencyCode]);

  // Stripe's field must know the amount and whether the card is saved before it confirms.
  useEffect(() => {
    if (!ready || !stripeRef.current || !(value > 0)) return;
    stripeRef.current.elements.update({
      amount: toMinor(value, currency),
      setupFutureUsage: saveCard ? "off_session" : null,
    });
  }, [ready, value, currency, saveCard]);

  const charge = async () => {
    const s = stripeRef.current;
    if (!s || !info) return;
    const outstanding = Number(info.outstanding);
    if (!(value > 0) || value > outstanding + 1e-9) {
      setError(`Enter an amount up to ${money(outstanding, currency)}.`);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const submitted = await s.elements.submit();
      if (submitted.error) throw new Error(submitted.error.message || "Check the card details.");
      const res = await apiSend<{ data: { clientSecret: string; paymentIntentId: string } }>(
        path,
        "POST",
        { amount: value.toFixed(2), saveCard, requestId },
      );
      const result = await s.stripe.confirmPayment({
        elements: s.elements,
        clientSecret: res.data.clientSecret,
        redirect: "if_required",
        confirmParams: { return_url: window.location.href },
      });
      if (result.error) throw new Error(result.error.message || "The card wasn't charged.");
      const status = result.paymentIntent?.status ?? "";
      if (status === "succeeded" || status === "processing") {
        await apiSend(`${path}/confirm`, "POST", {
          paymentIntentId: result.paymentIntent!.id,
        }).catch(() => undefined); // the webhook records it anyway
        await Promise.all([
          qc.invalidateQueries({ queryKey: ["resources", "invoices"] }),
          qc.invalidateQueries({ queryKey: ["resources", "payments"] }),
          qc.invalidateQueries({ queryKey: ["saved-card"] }),
        ]);
        toast(
          status === "succeeded"
            ? `Charged ${money(value, currency)}`
            : `Charge of ${money(value, currency)} is processing`,
          "success",
        );
        onClose();
        return;
      }
      throw new Error(`The charge is ${status.replaceAll("_", " ")}.`);
    } catch (err) {
      setError(errorMessage(err, "The card wasn't charged"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Charge Card"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={charge}
            disabled={busy || !ready || !info?.available}
          >
            <CreditCard size={14} aria-hidden />{" "}
            {busy ? "Charging…" : `Charge ${money(value > 0 ? value : 0, currency)}`}
          </button>
        </>
      }
    >
      {q.isLoading ? (
        <p className="muted" style={{ marginTop: 0 }}>
          Loading…
        </p>
      ) : !info?.available ? (
        <p className="muted" style={{ marginTop: 0 }}>
          {info?.reason ?? (q.error ? errorMessage(q.error, "Unavailable") : "Unavailable")}
        </p>
      ) : (
        <>
          <p className="muted" style={{ marginTop: 0 }}>
            Enter the card your client gave you. It goes straight to Stripe in Stripe's secure
            field; Freshbos never sees the card number.
          </p>
          <Field label={`Amount (${money(Number(info.outstanding), currency)} due)`}>
            <MoneyInput value={amount} onChange={setAmount} placeholder={info.outstanding} />
          </Field>
          <div ref={mountRef} style={{ margin: "12px 0", minHeight: 120 }} />
          {info.canSaveCard ? (
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
              <input
                type="checkbox"
                checked={saveCard}
                onChange={(e) => setSaveCard(e.target.checked)}
              />
              Save this card to the client for AutoPay (it replaces any saved card or bank account)
            </label>
          ) : null}
          {error ? (
            <div role="alert" style={{ color: "#b42318", marginTop: 10 }}>
              {error}
            </div>
          ) : null}
        </>
      )}
    </Modal>
  );
}
