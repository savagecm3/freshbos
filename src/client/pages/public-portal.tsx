// Client-facing pages: shared invoice and estimate links, and checkout links.
// These pages are public. They only call the public endpoints (by unguessable token or slug), never
// the authenticated /api/resources/* APIs, never collect card data, and never record payments
// themselves: online payment goes through a hosted Stripe Checkout redirect created by the server.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { Download, FileText, Image as ImageIcon, Paperclip } from "lucide-react";
import { usePageTitle } from "../lib/page-title";
import { APP_NAME, FEEDBACK_URL } from "../../shared/app-info";
import { todayISO } from "../../shared/business";
import { documentTranslator } from "../../shared/document-i18n";
import type { DocumentLocale, Translate } from "../../shared/document-i18n";
import { DocumentStatusBanner, PaperDocumentSheet, CompanyLogo } from "../components/kit";
import type {
  PaperCompanyInfo,
  PaperDocumentData,
  PaperScheduleRow,
} from "../components/kit/PaperDocument";
import { Loading } from "../components/ui";
import { formatDate, formatFileSize, money } from "../lib/format";
import { ClientComments } from "./documents/client-comments";
import {
  clientPayError,
  PublicFetchError,
  businessTaxNumbers,
  businessToCompany,
  documentClient,
  documentLines,
  isProposalDocument,
  isRecord,
  num,
  parseMaybeJson,
  proposalSections,
  publicGet,
  publicPost,
  str,
} from "./documents/portal-data";
import type { Raw } from "./documents/portal-data";
import { documentDeposit, documentStyle } from "./documents/line-taxes";
import { storedDocumentTotals } from "./documents/totals";

/** Subtotal, discount, taxes and total for PaperDocumentSheet from the stored line rows and document. */
function storedSheetTotals(lines: unknown, doc: Raw, business?: unknown) {
  const rows = Array.isArray(lines) ? (lines as Raw[]) : [];
  const t = storedDocumentTotals(
    rows,
    { discountTotal: doc.discountTotal, amount: doc.amount },
    businessTaxNumbers(business),
  );
  const discountPercent = num(doc.discountValue);
  // No stored line rows (older imports): let the sheet work the lines out, but keep the stored total.
  if (rows.length === 0) return { discountAmount: t.discountAmount, total: t.total };
  return {
    subtotal: t.subtotal,
    discountAmount: t.discountAmount,
    discountPercent: discountPercent > 0 ? discountPercent : undefined,
    taxes: t.taxes,
    total: t.total,
  };
}

// ============================ Shared layout ============================

function PortalFooter({ t }: { t?: Translate }) {
  const onClientPortal = typeof window !== "undefined" && window.location.pathname === "/portal";
  return (
    <footer
      style={{
        textAlign: "center",
        fontSize: 12,
        color: "#94a3b8",
        padding: "28px 0 36px",
      }}
    >
      {onClientPortal ? null : (
        <>
          <a href="/portal" style={{ color: "inherit" }}>
            {t ? t("signInToSeeAll") : "Sign in to see all your documents"}
          </a>{" "}
          ·{" "}
        </>
      )}
      {t ? t("poweredBy", { name: APP_NAME }) : `Powered by ${APP_NAME}`} ·{" "}
      <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer" style={{ color: "inherit" }}>
        {t ? t("feedback") : "Feedback"}
      </a>
    </footer>
  );
}

export function PortalShell({
  company,
  actions,
  children,
  title,
  t,
}: {
  /** The client's language, for the footer. */
  t?: Translate;
  company?: PaperCompanyInfo;
  actions?: ReactNode;
  children: ReactNode;
  /** Tab title, e.g. "Invoice 0042 from Acme Inc.". */
  title?: string;
}) {
  usePageTitle(title);
  return (
    <div style={{ minHeight: "100vh", background: "#f1f5f9" }}>
      <header
        className="no-print"
        style={{
          background: "#fff",
          borderBottom: "1px solid #e2e8f0",
          padding: "12px 24px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
          {company?.logoUrl ? (
            <img
              src={company.logoUrl}
              alt={company.name}
              style={{ maxHeight: 36, maxWidth: 140, objectFit: "contain" }}
            />
          ) : null}
          <strong style={{ fontSize: 16, color: "#0f172a" }}>{company?.name}</strong>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{actions}</div>
      </header>
      <main style={{ maxWidth: 920, margin: "0 auto", padding: "24px 16px 0" }}>{children}</main>
      <PortalFooter t={t} />
    </div>
  );
}

function PortalMessage({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <PortalShell>
      <div
        className="card pad"
        style={{ textAlign: "center", padding: "48px 32px", maxWidth: 560, margin: "48px auto" }}
      >
        <h2 style={{ marginTop: 0, color: "#0f172a" }}>{title}</h2>
        {children ? (
          <div className="muted" style={{ maxWidth: 440, margin: "8px auto 0" }}>
            {children}
          </div>
        ) : null}
      </div>
    </PortalShell>
  );
}

function errorTitle(err: unknown, what: string): string {
  if (err instanceof PublicFetchError && (err.status === 404 || err.status === 410))
    return `${what} not found`;
  return `We couldn't load this ${what.toLowerCase()}`;
}

function contactLine(company: PaperCompanyInfo, t: Translate): ReactNode {
  const name = company.name || t("theSender");
  if (!company.email && !company.phone) return t("contactSender", { name });
  return (
    <>
      {t("contactSenderAt", { name })}{" "}
      {company.email ? <a href={`mailto:${company.email}`}>{company.email}</a> : null}
      {company.email && company.phone ? " · " : ""}
      {company.phone ?? ""}
    </>
  );
}

/** The client's language and locale, sent by the server with the document. */
function portalLocale(payload: { documentLocale?: DocumentLocale } | undefined) {
  const documentLocale = payload?.documentLocale;
  const locale = documentLocale?.locale;
  return {
    documentLocale,
    t: documentTranslator(documentLocale?.language),
    fmtMoney: (v: number, currency?: string) => money(v, currency, locale),
    fmtDate: (v: string) => formatDate(v, locale),
  };
}

function useToken(param: "invoiceId" | "estimateId" | "slug"): string {
  const params = useParams({ strict: false }) as Record<string, string | undefined>;
  return params[param] ?? "";
}

function searchParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

// ============================ Invoice portal ============================

type PublicInvoicePayload = {
  invoice?: Raw;
  lines?: unknown[];
  client?: unknown;
  payments?: Raw[];
  business?: Raw;
  /** Payment instructions configured by the business (shown when online payment isn't available). */
  paymentInstructions?: string;
  /** False when the server knows online payment isn't configured. */
  checkoutEnabled?: boolean;
  /** The gateways the client can pay with (Stripe: card or bank; PayPal). */
  onlinePayment?: { available?: boolean; providers?: Array<"stripe" | "paypal"> };
  /** The saved card being charged automatically ("Visa ending 4242"), or null. */
  autoBillCharging?: string | null;
  autoBillMethod?: "card" | "bank" | null;
  /** Settings → Payment Options (with the invoice's own override), the smallest partial amount, and the deposit. */
  paymentOptions?: PortalPaymentOptions;
  /** Token-scoped PDF URL, when the server provides one. */
  pdfUrl?: string;
  /** The invoice's payment schedule, with each installment's progress (null without one). */
  paymentSchedule?: PaperScheduleRow[] | null;
  /** The client's language and locale for the document. */
  documentLocale?: DocumentLocale;
  attachments?: PortalAttachment[];
};

/** A file the business attached to the document; `url` only works with this page's token. */
type PortalAttachment = {
  id: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  url: string;
};

/** The document's attachments, downloadable by the client (FreshBooks: invoice attachments). */
function PortalAttachments({
  attachments,
  t = documentTranslator("en"),
}: {
  attachments?: PortalAttachment[];
  t?: Translate;
}) {
  if (!attachments?.length) return null;
  return (
    <section
      className="card pad doc-attachments no-print"
      style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
      aria-label="Attachments"
    >
      <h3 style={{ marginTop: 0 }}>
        <Paperclip size={16} /> {t("attachmentsCount", { count: attachments.length })}
      </h3>
      <ul className="doc-attachments-list">
        {attachments.map((a) => (
          <li key={a.id}>
            <a href={a.url} target="_blank" rel="noopener noreferrer" download={a.filename}>
              {a.mediaType.startsWith("image/") ? <ImageIcon size={15} /> : <FileText size={15} />}
              <span className="doc-attachments-name">{a.filename}</span>
              {a.byteLength ? (
                <span className="doc-attachments-size">{formatFileSize(a.byteLength)}</span>
              ) : null}
            </a>
            <a className="btn sm" href={a.url} download={a.filename}>
              <Download size={14} /> {t("download")}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

type PortalDeposit = { amount: string; due: string; status: "due" | "partial" | "paid" };
type PortalPaymentOptions = {
  allowPartialPayments?: boolean;
  allowTips?: boolean;
  minimum?: string;
  outstanding?: string;
  deposit?: PortalDeposit | null;
  /** A payment schedule's next installment: its number, how many there are, its due date and what's owed. */
  installment?: { position: number; count: number; dueDate: string; due: string } | null;
};

function invoiceStatus(
  inv: Raw,
  today: string,
): "Paid" | "Partially paid" | "Overdue" | "Due" | "Draft" {
  const status = str(inv.v3Status ?? inv.displayStatus ?? inv.status).toLowerCase();
  if (status === "draft") return "Draft";
  const total = num(inv.amount);
  const outstanding = inv.outstanding != null ? num(inv.outstanding) : total;
  if (status === "paid" || (total > 0 && outstanding <= 0)) return "Paid";
  const due = str(inv.dueDate).slice(0, 10);
  if (due && due < today) return "Overdue";
  if (outstanding < total) return "Partially paid";
  return "Due";
}

/** Tell the server the client opened the document (it marks a sent invoice or estimate as viewed), once per load. */
function useMarkViewed(kind: "invoices" | "estimates", token: string, loaded: boolean) {
  const sent = useRef(false);
  useEffect(() => {
    if (!loaded || !token || sent.current) return;
    sent.current = true;
    void publicPost(`/api/public/${kind}/${encodeURIComponent(token)}/viewed`, {}).catch(
      () => undefined,
    );
  }, [kind, token, loaded]);
}

export function PublicInvoicePortalPage() {
  const token = useToken("invoiceId");
  const q = useQuery({
    enabled: Boolean(token),
    queryKey: ["public-invoice", token],
    queryFn: () =>
      publicGet<{ data?: PublicInvoicePayload }>(
        `/api/public/invoices/${encodeURIComponent(token)}`,
      ),
    retry: false,
  });
  const [payState, setPayState] = useState<"idle" | "redirecting" | "unavailable" | "error">(
    "idle",
  );
  const [payError, setPayError] = useState("");
  // Payment Options: the amount to pay ("" = the full balance) and an optional tip.
  const [payAmount, setPayAmount] = useState("");
  const [tipAmount, setTipAmount] = useState("");
  // Stripe (card or bank) or PayPal, when both are on.
  const [provider, setProvider] = useState<"stripe" | "paypal" | null>(null);
  useMarkViewed("invoices", token, Boolean(q.data?.data?.invoice));
  // Back from PayPal (?paypal=return&token=<order id>): capture the approved order, then reload.
  const paypalOrder = searchParam("paypal") === "return" ? searchParam("token") : null;
  const capture = useQuery({
    enabled: Boolean(token && paypalOrder),
    queryKey: ["paypal-capture", token, paypalOrder],
    queryFn: async () => {
      const res = await publicPost<{ status?: string }>(
        `/api/public/invoices/${encodeURIComponent(token)}/paypal-capture`,
        { orderId: paypalOrder },
      );
      void q.refetch();
      return res;
    },
    retry: false,
    staleTime: Infinity,
  });

  if (!token) return <PortalMessage title="Invoice not found" />;
  if (q.isLoading) return <Loading />;
  if (q.isError || !q.data?.data?.invoice) {
    return (
      <PortalMessage title={errorTitle(q.error, "Invoice")}>
        This link may have expired or been revoked. Please contact the sender for a new link.
      </PortalMessage>
    );
  }

  const payload = q.data.data;
  const { documentLocale, t, fmtMoney, fmtDate } = portalLocale(payload);
  const inv = payload.invoice as Raw;
  const raw = parseMaybeJson(inv.rawJson);
  const company = businessToCompany(payload.business);
  const timezone = str(payload.business?.timezone) || "UTC";
  const today = todayISO(timezone);
  const currency = str(inv.currencyCode) || str(payload.business?.currency) || undefined;
  const total = num(inv.amount);
  const outstanding = inv.outstanding != null ? num(inv.outstanding) : total;
  const paid = Math.max(0, num(inv.paidAmount ?? inv.paid ?? total - outstanding));
  const status = invoiceStatus(inv, today);
  const number = str(inv.invoiceNumber) || "";
  const returnedFromCheckout =
    searchParam("checkout") === "success" ||
    (capture.data?.ok === true && capture.data.data.status === "pending");
  const providers: Array<"stripe" | "paypal"> = payload.onlinePayment?.providers?.length
    ? payload.onlinePayment.providers
    : ["stripe"];
  const payProvider = provider && providers.includes(provider) ? provider : providers[0];
  const paypalError =
    capture.data && !capture.data.ok
      ? clientPayError(t, capture.data)
      : capture.isError
        ? t("payError")
        : "";
  const instructions = str(payload.paymentInstructions);
  const canPayOnline =
    outstanding > 0 && payload.checkoutEnabled !== false && payState !== "unavailable";
  const autoBillCard = outstanding > 0 ? str(payload.autoBillCharging) : "";
  const allowPartial = Boolean(payload.paymentOptions?.allowPartialPayments);
  const allowTips = Boolean(payload.paymentOptions?.allowTips);
  const minimum = Math.min(num(payload.paymentOptions?.minimum ?? 0.01) || 0.01, outstanding);
  const deposit = payload.paymentOptions?.deposit ?? null;
  const depositDue = deposit ? num(deposit.due) : 0;
  const installment = payload.paymentOptions?.installment ?? null;
  const installmentDue = installment ? num(installment.due) : 0;
  const chosenAmount = allowPartial && payAmount.trim() ? Number(payAmount) : outstanding;
  const chosenTip = allowTips && tipAmount.trim() ? Number(tipAmount) : 0;
  const tipToAdd = Number.isFinite(chosenTip) && chosenTip > 0 ? chosenTip : 0;
  const amountProblem =
    !Number.isFinite(chosenAmount) ||
    chosenAmount < minimum - 1e-9 ||
    chosenAmount <= 0 ||
    chosenAmount > outstanding + 1e-9
      ? t("enterAmountBetween", {
          min: fmtMoney(minimum, currency),
          max: fmtMoney(outstanding, currency),
        })
      : !Number.isFinite(chosenTip) || chosenTip < 0
        ? t("enterValidTip")
        : "";

  const docData: PaperDocumentData = {
    type: "invoice",
    documentNumber: number,
    issueDate: str(inv.createDate),
    dueDate: str(inv.dueDate) || undefined,
    poNumber: str(inv.poNumber ?? raw.po_number) || undefined,
    currencyCode: currency,
    client: documentClient(inv, payload.client),
    company,
    lines: documentLines(payload.lines, inv),
    // The totals the server stored (same as the PDF and the business's own view).
    ...storedSheetTotals(payload.lines, inv, payload.business),
    ...documentDeposit(inv, total), // the server sends the deposit; raw JSON stays private
    ...(deposit ? { depositStatus: deposit.status } : {}),
    ...(payload.paymentSchedule?.length ? { paymentSchedule: payload.paymentSchedule } : {}),
    amountPaid: paid,
    amountDue: outstanding,
    notes: str(inv.notes),
    terms: str(inv.terms),
    ...documentStyle(isRecord(inv.style) ? inv.style : raw),
  };

  /**
   * Starts Stripe Checkout. `pay` "deposit" charges the deposit still due, "installment" the payment
   * schedule's next installment, "full" the whole balance; otherwise the amount entered (partial
   * payments), else the balance. A tip, when entered, goes on top.
   */
  const startCheckout = async (pay?: "deposit" | "installment" | "full") => {
    setPayState("redirecting");
    setPayError("");
    const amount =
      pay === "deposit"
        ? depositDue.toFixed(2)
        : pay === "installment"
          ? installmentDue.toFixed(2)
          : pay !== "full" && allowPartial && payAmount.trim()
            ? chosenAmount.toFixed(2)
            : undefined;
    try {
      const res = await publicPost<{ url?: string }>(
        `/api/public/invoices/${encodeURIComponent(token)}/${payProvider === "paypal" ? "paypal" : "checkout"}`,
        {
          ...(amount ? { amount } : {}),
          ...(allowTips && chosenTip > 0 ? { tipAmount: chosenTip.toFixed(2) } : {}),
        },
      );
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      if (res.status === 501 || res.status === 404) {
        setPayState("unavailable");
        return;
      }
      setPayState("error");
      setPayError(clientPayError(t, res));
    } catch {
      setPayState("error");
      setPayError(t("payError"));
    }
  };

  const actions = (
    <>
      {payload.pdfUrl ? (
        <a className="btn" href={payload.pdfUrl}>
          {t("downloadPdf")}
        </a>
      ) : null}
      <button type="button" className="btn" onClick={() => window.print()}>
        {t("print")}
      </button>
      {canPayOnline ? (
        <button
          type="button"
          className="btn primary"
          disabled={payState === "redirecting" || Boolean(amountProblem)}
          onClick={() => startCheckout()}
        >
          {payState === "redirecting"
            ? t("openingCheckout")
            : t("payAmount", {
                amount: fmtMoney(amountProblem ? outstanding : chosenAmount + chosenTip, currency),
              })}
        </button>
      ) : null}
    </>
  );

  return (
    <PortalShell
      t={t}
      company={company}
      actions={actions}
      title={`Invoice ${number}${company.name ? ` from ${company.name}` : ""}`}
    >
      <div className="no-print" style={{ marginBottom: 14, display: "grid", gap: 10 }}>
        {returnedFromCheckout && status !== "Paid" ? (
          <DocumentStatusBanner status="sent" message={t("paymentProcessing")} />
        ) : null}
        <DocumentStatusBanner
          status={
            status === "Paid"
              ? "paid"
              : status === "Overdue"
                ? "overdue"
                : status === "Partially paid"
                  ? "partial"
                  : "sent"
          }
          message={
            status === "Paid"
              ? t("invoicePaidInFull")
              : status === "Overdue"
                ? t("invoiceOverdue", {
                    date: fmtDate(str(inv.dueDate)),
                    amount: fmtMoney(outstanding, currency),
                  })
                : inv.dueDate
                  ? t("amountDueBy", {
                      amount: fmtMoney(outstanding, currency),
                      date: fmtDate(str(inv.dueDate)),
                    })
                  : t("amountDueNow", { amount: fmtMoney(outstanding, currency) })
          }
        />
        {deposit && status !== "Paid" ? (
          <DocumentStatusBanner
            status={deposit.status === "paid" ? "paid" : "sent"}
            message={
              deposit.status === "paid"
                ? t("depositPaidBanner", {
                    amount: fmtMoney(num(deposit.amount), currency),
                    remaining: fmtMoney(outstanding, currency),
                  })
                : t(deposit.status === "partial" ? "depositPartialBanner" : "depositDueBanner", {
                    amount: fmtMoney(depositDue, currency),
                    deposit: fmtMoney(num(deposit.amount), currency),
                    total: fmtMoney(outstanding, currency),
                  })
            }
          />
        ) : null}
        {canPayOnline && !autoBillCard && depositDue > 0 ? (
          <div
            className="card pad"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
          >
            <button
              type="button"
              className="btn primary"
              disabled={payState === "redirecting"}
              onClick={() => startCheckout("deposit")}
            >
              {t("payDeposit", { amount: fmtMoney(depositDue + tipToAdd, currency) })}
            </button>
            <button
              type="button"
              className="btn"
              disabled={payState === "redirecting"}
              onClick={() => startCheckout("full")}
            >
              {t("payInFull", { amount: fmtMoney(outstanding + tipToAdd, currency) })}
            </button>
          </div>
        ) : null}
        {installment && installmentDue > 0 && status !== "Paid" ? (
          <DocumentStatusBanner
            status={installment.dueDate < today ? "overdue" : "sent"}
            message={t("installmentDueBanner", {
              n: installment.position,
              count: installment.count,
              amount: fmtMoney(installmentDue, currency),
              date: fmtDate(installment.dueDate),
              total: fmtMoney(outstanding, currency),
            })}
          />
        ) : null}
        {canPayOnline && !autoBillCard && installmentDue > 0 && installmentDue < outstanding ? (
          <div
            className="card pad"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
          >
            <button
              type="button"
              className="btn primary"
              disabled={payState === "redirecting"}
              onClick={() => startCheckout("installment")}
            >
              {t("payInstallment", { amount: fmtMoney(installmentDue + tipToAdd, currency) })}
            </button>
            <button
              type="button"
              className="btn"
              disabled={payState === "redirecting"}
              onClick={() => startCheckout("full")}
            >
              {t("payInFull", { amount: fmtMoney(outstanding + tipToAdd, currency) })}
            </button>
          </div>
        ) : null}
        {payState === "error" ? <DocumentStatusBanner status="overdue" message={payError} /> : null}
        {paypalError ? <DocumentStatusBanner status="overdue" message={paypalError} /> : null}
        {canPayOnline && !autoBillCard && providers.length > 1 ? (
          <div
            className="card pad"
            role="radiogroup"
            aria-label={t("payWith")}
            style={{
              display: "flex",
              gap: 16,
              flexWrap: "wrap",
              alignItems: "center",
              fontSize: 13.5,
            }}
          >
            <strong>{t("payWith")}</strong>
            {providers.map((p) => (
              <label key={p} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="radio"
                  name="pay-provider"
                  checked={payProvider === p}
                  onChange={() => setProvider(p)}
                />
                {p === "paypal" ? "PayPal" : t("payByCard")}
              </label>
            ))}
          </div>
        ) : null}
        {canPayOnline && !autoBillCard && (allowPartial || allowTips) ? (
          <div
            className="card pad"
            style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}
          >
            {allowPartial ? (
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span style={{ fontWeight: 600 }}>{t("amountToPay")}</span>
                <input
                  className="input"
                  inputMode="decimal"
                  style={{ width: 160 }}
                  placeholder={outstanding.toFixed(2)}
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                />
              </label>
            ) : null}
            {allowTips ? (
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span style={{ fontWeight: 600 }}>{t("addTip")}</span>
                <input
                  className="input"
                  inputMode="decimal"
                  style={{ width: 160 }}
                  placeholder="0.00"
                  value={tipAmount}
                  onChange={(e) => setTipAmount(e.target.value)}
                />
              </label>
            ) : null}
            <div style={{ fontSize: 12.5, color: "#64748b", flexBasis: "100%" }}>
              {amountProblem ||
                (allowPartial
                  ? t("payFullOrPart", { amount: fmtMoney(outstanding, currency) })
                  : "")}
            </div>
          </div>
        ) : null}
        {autoBillCard ? (
          <DocumentStatusBanner
            status="sent"
            message={t(
              payload.autoBillMethod === "bank" ? "autoBillDebiting" : "autoBillCharging",
              {
                card: autoBillCard,
              },
            )}
          />
        ) : null}
        {outstanding > 0 && !canPayOnline && !autoBillCard ? (
          <div className="card pad" style={{ fontSize: 13.5, lineHeight: 1.6 }}>
            <strong>{t("howToPay")}</strong>
            <div style={{ whiteSpace: "pre-line", marginTop: 4 }}>
              {instructions || (docData.terms ? t("seePaymentTerms") : null)}
            </div>
            <div style={{ marginTop: 4 }}>{contactLine(company, t)}</div>
          </div>
        ) : null}
      </div>

      <PaperDocumentSheet data={docData} documentLocale={documentLocale} />
      <PortalAttachments attachments={payload.attachments} t={t} />
      <ClientComments
        t={t}
        locale={documentLocale?.locale}
        business={company.name || t("theSender")}
        listUrl={`/api/public/invoices/${encodeURIComponent(token)}/comments`}
        postUrl={`/api/public/invoices/${encodeURIComponent(token)}/comments`}
      />
    </PortalShell>
  );
}

// ============================ Estimate / proposal portal ============================

type PublicEstimatePayload = {
  estimate?: Raw;
  lines?: unknown[];
  client?: unknown;
  business?: Raw;
  /** The deposit the estimate asks for: payable once accepted; then on the invoice it became. */
  deposit?: (PortalDeposit & { payable?: boolean; invoiceUrl?: string | null }) | null;
  pdfUrl?: string;
  documentLocale?: DocumentLocale;
  attachments?: PortalAttachment[];
};

export function PublicEstimatePortalPage() {
  const token = useToken("estimateId");
  const qc = useQueryClient();
  const q = useQuery({
    enabled: Boolean(token),
    queryKey: ["public-estimate", token],
    queryFn: () =>
      publicGet<{ data?: PublicEstimatePayload }>(
        `/api/public/estimates/${encodeURIComponent(token)}`,
      ),
    retry: false,
  });
  const formRef = useRef<HTMLDivElement | null>(null);
  const [signerName, setSignerName] = useState("");
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [paying, setPaying] = useState(false);
  const [payError, setPayError] = useState("");
  useMarkViewed("estimates", token, Boolean(q.data?.data?.estimate));

  const payload = q.data?.data;
  const est = (payload?.estimate ?? {}) as Raw;
  const sections = useMemo(() => proposalSections(est), [est]);

  if (!token) return <PortalMessage title="Estimate not found" />;
  if (q.isLoading) return <Loading />;
  if (q.isError || !payload?.estimate) {
    return (
      <PortalMessage title={errorTitle(q.error, "Estimate")}>
        This link may have expired or been revoked. Please contact the sender for a new link.
      </PortalMessage>
    );
  }

  const { documentLocale, t, fmtDate, fmtMoney } = portalLocale(payload);
  const raw = parseMaybeJson(est.rawJson);
  const company = businessToCompany(payload.business);
  const isProposal = isProposalDocument(est);
  const currency = str(est.currencyCode) || str(payload.business?.currency) || undefined;
  const status = str(est.uiStatus ?? est.displayStatus ?? est.status).toLowerCase();
  // The public DTO carries the signature as `acceptedBy`; older payloads kept it in rawJson.
  const signature = isRecord(est.acceptedBy)
    ? est.acceptedBy
    : isRecord(raw.signature)
      ? raw.signature
      : {};
  const isAccepted = Boolean(est.accepted) || status === "accepted" || status === "invoiced";
  // The server decides whether the client may sign (sent, not declined, archived or deleted).
  const canAccept = !isAccepted && est.acceptable !== false;
  const acceptedBy = str(signature.name ?? raw.acceptedBy);
  const acceptedAt = str(signature.acceptedAt ?? raw.acceptedAt);
  const number = str(est.estimateNumber);

  const docData: PaperDocumentData = {
    type: isProposal ? "proposal" : "estimate",
    documentNumber: number,
    issueDate: str(est.createDate),
    dueDate: str(raw.dueDate ?? raw.expiryDate) || undefined,
    poNumber: str(est.poNumber ?? raw.po_number) || undefined,
    currencyCode: currency,
    client: documentClient(est, payload.client),
    company,
    lines: documentLines(payload.lines, est),
    ...storedSheetTotals(payload.lines, est, payload.business),
    ...documentDeposit(est, num(est.amount)),
    ...(payload.deposit && payload.deposit.status !== "due"
      ? { depositStatus: payload.deposit.status }
      : {}),
    notes: str(est.notes),
    terms: str(est.terms),
    proposalSections: sections,
    // Images in the sections, through the share token (only images the sections show are served).
    proposalImageSrc: (fileId) =>
      `/api/public/estimates/${encodeURIComponent(token)}/images/${encodeURIComponent(fileId)}`,
    acceptedAt: isAccepted ? acceptedAt || undefined : undefined,
    acceptedBy: isAccepted ? acceptedBy || undefined : undefined,
    ...documentStyle(isRecord(est.style) ? est.style : raw),
  };

  const accept = async () => {
    const name = signerName.trim();
    if (!name || !consent) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await publicPost(`/api/public/estimates/${encodeURIComponent(token)}/accept`, {
        signerName: name,
        // Older servers read signatureName.
        signatureName: name,
      });
      if (!res.ok) {
        setError(t("acceptError"));
        return;
      }
      await qc.invalidateQueries({ queryKey: ["public-estimate", token] });
    } catch {
      setError(t("acceptError"));
    } finally {
      setSubmitting(false);
    }
  };

  const deposit = payload.deposit ?? null;
  const depositDue = deposit ? num(deposit.due) : 0;
  const canPayDeposit = Boolean(deposit?.payable) && depositDue > 0 && isAccepted;

  /** Pays the deposit (or everything): the estimate becomes an invoice and Stripe Checkout opens for it. */
  const payDeposit = async (pay: "deposit" | "full") => {
    setPaying(true);
    setPayError("");
    try {
      const res = await publicPost<{ url?: string }>(
        `/api/public/estimates/${encodeURIComponent(token)}/checkout`,
        { pay },
      );
      if (res.ok && res.data.url) {
        window.location.assign(res.data.url);
        return;
      }
      setPayError(clientPayError(t, res));
    } catch {
      setPayError(t("payError"));
    }
    setPaying(false);
  };

  const actions = (
    <>
      {payload.pdfUrl ? (
        <a className="btn" href={payload.pdfUrl}>
          {t("downloadPdf")}
        </a>
      ) : null}
      <button type="button" className="btn" onClick={() => window.print()}>
        {t("print")}
      </button>
      {canPayDeposit ? (
        <button
          type="button"
          className="btn primary"
          disabled={paying}
          onClick={() => payDeposit("deposit")}
        >
          {paying
            ? t("openingCheckout")
            : t("payDeposit", { amount: fmtMoney(depositDue, currency) })}
        </button>
      ) : null}
      {canAccept ? (
        <button
          type="button"
          className="btn primary"
          onClick={() => formRef.current?.scrollIntoView({ behavior: "smooth", block: "center" })}
        >
          {t("reviewAndAccept")}
        </button>
      ) : null}
    </>
  );

  return (
    <PortalShell
      t={t}
      company={company}
      actions={actions}
      title={`${isProposal ? "Proposal" : "Estimate"} ${number}${company.name ? ` from ${company.name}` : ""}`}
    >
      <div className="no-print" style={{ marginBottom: 14 }}>
        <DocumentStatusBanner
          status={isAccepted ? "accepted" : "sent"}
          message={
            isAccepted
              ? acceptedAt
                ? acceptedBy
                  ? t("acceptedByOn", { name: acceptedBy, date: fmtDate(acceptedAt) })
                  : t("acceptedOn", { date: fmtDate(acceptedAt) })
                : t("accepted")
              : canAccept
                ? t("reviewToAccept")
                : t("cannotAcceptOnline", { name: company.name || t("theSender") })
          }
        />
        {deposit ? (
          <div style={{ marginTop: 10 }}>
            <DocumentStatusBanner
              status={deposit.status === "paid" ? "paid" : "sent"}
              message={
                deposit.status === "paid"
                  ? t("depositPaidThanks", { amount: fmtMoney(num(deposit.amount), currency) })
                  : isAccepted
                    ? `${t("depositDue")}: ${fmtMoney(depositDue, currency)}.`
                    : t("depositAfterAccept", { amount: fmtMoney(depositDue, currency) })
              }
            />
          </div>
        ) : null}
        {canPayDeposit ? (
          <div
            className="card pad"
            style={{
              marginTop: 10,
              display: "flex",
              gap: 8,
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <button
              type="button"
              className="btn primary"
              disabled={paying}
              onClick={() => payDeposit("deposit")}
            >
              {t("payDeposit", { amount: fmtMoney(depositDue, currency) })}
            </button>
            <button
              type="button"
              className="btn"
              disabled={paying}
              onClick={() => payDeposit("full")}
            >
              {t("payInFull", { amount: fmtMoney(num(est.amount), currency) })}
            </button>
          </div>
        ) : null}
        {deposit?.invoiceUrl ? (
          <div style={{ marginTop: 10, fontSize: 13.5 }}>
            <a href={deposit.invoiceUrl}>{t("viewInvoiceForDocument")}</a>
          </div>
        ) : null}
        {payError ? (
          <div style={{ marginTop: 10 }}>
            <DocumentStatusBanner status="overdue" message={payError} />
          </div>
        ) : null}
      </div>

      <PaperDocumentSheet data={docData} documentLocale={documentLocale} />
      <PortalAttachments attachments={payload.attachments} t={t} />
      <ClientComments
        t={t}
        locale={documentLocale?.locale}
        business={company.name || t("theSender")}
        listUrl={`/api/public/estimates/${encodeURIComponent(token)}/comments`}
        postUrl={`/api/public/estimates/${encodeURIComponent(token)}/comments`}
      />

      {canAccept ? (
        <div
          ref={formRef}
          className="card pad no-print"
          style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
        >
          <h3 style={{ marginTop: 0 }}>{t("acceptAndSign")}</h3>
          <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
            {t("signIntro")}
          </p>
          <div className="field" style={{ maxWidth: 360 }}>
            <label className="req" htmlFor="signer-name">
              {t("yourFullName")}
            </label>
            <input
              id="signer-name"
              className="input"
              type="text"
              autoComplete="name"
              placeholder="Jane Doe"
              value={signerName}
              onChange={(e) => setSignerName(e.target.value)}
            />
          </div>
          <label
            style={{
              display: "flex",
              gap: 8,
              alignItems: "flex-start",
              fontSize: 13.5,
              margin: "12px 0",
            }}
          >
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>{t("signConsent")}</span>
          </label>
          {error ? (
            <div role="alert" style={{ color: "#b91c1c", fontSize: 13, marginBottom: 10 }}>
              {error}
            </div>
          ) : null}
          <button
            type="button"
            className="btn primary"
            disabled={!signerName.trim() || !consent || submitting}
            onClick={accept}
          >
            {submitting ? t("submitting") : t("acceptAndSign")}
          </button>
        </div>
      ) : null}
    </PortalShell>
  );
}

// ============================ Checkout links ============================

type PublicCheckoutLink = Raw & {
  sourceId?: string;
  name?: string;
  title?: string;
  description?: string;
  amount?: unknown;
  currencyCode?: string;
  active?: boolean;
  tax?: Raw | null;
  business?: Raw;
  /** Settings → Payment Options → Accept tips. */
  allowTips?: boolean;
};

export function PublicCheckoutPage() {
  const slug = useToken("slug");
  const q = useQuery({
    enabled: Boolean(slug),
    queryKey: ["public-checkout-link", slug],
    queryFn: () =>
      publicGet<{ data?: PublicCheckoutLink }>(
        `/api/public/checkout-links/${encodeURIComponent(slug)}`,
      ),
    retry: false,
  });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "redirecting" | "unavailable" | "error">("idle");
  const [error, setError] = useState("");
  const [tip, setTip] = useState("");

  if (!slug) return <PortalMessage title="Checkout link not found" />;
  if (q.isLoading) return <Loading />;
  const link = q.data?.data;
  if (q.isError || !link || link.active === false) {
    return (
      <PortalMessage
        title={q.isError ? errorTitle(q.error, "Checkout link") : "Checkout link not found"}
      >
        This checkout link may have been deactivated. Please contact the seller.
      </PortalMessage>
    );
  }

  const raw = parseMaybeJson(link.rawJson);
  const company = businessToCompany(link.business);
  const title = str(link.name ?? link.title ?? raw.name);
  const description = str(link.description ?? raw.description);
  const currency =
    str(link.currencyCode ?? raw.currencyCode) || str(link.business?.currency) || undefined;
  const price = num(link.amount ?? raw.amount);
  const tax = isRecord(link.tax) ? link.tax : null;
  const taxRate = tax ? num(tax.amount ?? tax.rate) : 0;
  const taxName = tax ? str(tax.name) : "";
  // Display only: the server computes the amount charged.
  const taxAmount = Math.round(price * taxRate) / 100;
  const tipValue = link.allowTips && tip.trim() ? Number(tip) : 0;
  const tipOk = Number.isFinite(tipValue) && tipValue >= 0;
  const total = Math.round((price + taxAmount + (tipOk ? tipValue : 0)) * 100) / 100;
  const returned = searchParam("checkout");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !email.trim() || !tipOk) return;
    setState("redirecting");
    setError("");
    const here = `${window.location.origin}${window.location.pathname}`;
    try {
      const res = await publicPost<{ url?: string; checkoutUrl?: string }>(
        `/api/public/checkout-links/${encodeURIComponent(slug)}/checkout`,
        {
          customerName: name.trim(),
          email: email.trim(),
          ...(tipValue > 0 ? { tipAmount: tipValue.toFixed(2) } : {}),
          successUrl: `${here}?checkout=success`,
          cancelUrl: `${here}?checkout=cancelled`,
        },
      );
      const url = res.data.url ?? res.data.checkoutUrl;
      if (res.ok && url) {
        window.location.assign(url);
        return;
      }
      if (res.status === 501 || res.status === 404) {
        setState("unavailable");
        return;
      }
      setState("error");
      // Never Stripe's own message (the owner finds it in the event log); an amount problem is shown.
      setError(
        res.status === 400 && res.data.error
          ? res.data.error
          : "Checkout couldn't be started. Please try again later.",
      );
    } catch {
      setState("error");
      setError("Checkout couldn't be started. Please try again later.");
    }
  };

  return (
    <PortalShell company={company}>
      <div style={{ display: "grid", gap: 16, maxWidth: 560, margin: "0 auto" }}>
        {returned === "success" ? (
          <DocumentStatusBanner
            status="paid"
            message="Thank you! Your payment was submitted. You'll receive a receipt by email."
          />
        ) : returned === "cancelled" ? (
          <DocumentStatusBanner
            status="sent"
            message="Checkout was cancelled. You haven't been charged."
          />
        ) : null}

        <div className="card pad" style={{ padding: 24 }}>
          {company.logoUrl || company.name ? (
            <div style={{ marginBottom: 12 }}>
              <CompanyLogo logoUrl={company.logoUrl} name={company.name} />
            </div>
          ) : null}
          <h2 style={{ margin: "0 0 6px", color: "#0f172a" }}>{title || "Checkout"}</h2>
          {description ? (
            <p className="muted" style={{ marginTop: 0, whiteSpace: "pre-line" }}>
              {description}
            </p>
          ) : null}
          <div style={{ display: "grid", gap: 6, fontSize: 14, marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span>Price</span>
              <span>{money(price, currency)}</span>
            </div>
            {taxRate > 0 ? (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>
                  {taxName || "Tax"} ({taxRate}%)
                </span>
                <span>{money(taxAmount, currency)}</span>
              </div>
            ) : null}
            {tipValue > 0 && tipOk ? (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Tip</span>
                <span>{money(tipValue, currency)}</span>
              </div>
            ) : null}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontWeight: 700,
                borderTop: "1px solid #e2e8f0",
                paddingTop: 6,
              }}
            >
              <span>Total</span>
              <span>{money(total, currency)}</span>
            </div>
          </div>
        </div>

        {state === "unavailable" ? (
          <div className="card pad" style={{ padding: 20, fontSize: 14 }}>
            <strong>Online payment isn't available for this link.</strong>
            <div style={{ marginTop: 6 }}>{contactLine(company, documentTranslator("en"))}</div>
          </div>
        ) : (
          <form className="card pad" style={{ padding: 24 }} onSubmit={submit}>
            <div className="field">
              <label className="req" htmlFor="co-name">
                Full name
              </label>
              <input
                id="co-name"
                className="input"
                autoComplete="name"
                placeholder="Jane Doe"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="req" htmlFor="co-email">
                Email
              </label>
              <input
                id="co-email"
                className="input"
                type="email"
                autoComplete="email"
                placeholder="jane@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            {link.allowTips ? (
              <div className="field">
                <label htmlFor="co-tip">Add a tip (optional)</label>
                <input
                  id="co-tip"
                  className="input"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={tip}
                  onChange={(e) => setTip(e.target.value)}
                />
                {!tipOk ? (
                  <div style={{ color: "#b91c1c", fontSize: 12.5 }}>Enter a tip of 0 or more.</div>
                ) : null}
              </div>
            ) : null}
            {state === "error" ? (
              <div role="alert" style={{ color: "#b91c1c", fontSize: 13, marginBottom: 10 }}>
                {error}
              </div>
            ) : null}
            <button
              type="submit"
              className="btn primary"
              disabled={state === "redirecting"}
              style={{ width: "100%" }}
            >
              {state === "redirecting"
                ? "Opening secure checkout…"
                : `Continue to payment · ${money(total, currency)}`}
            </button>
            <p className="muted" style={{ fontSize: 12, marginBottom: 0, textAlign: "center" }}>
              You'll enter your payment details on a secure page hosted by our payment provider.
            </p>
          </form>
        )}
      </div>
    </PortalShell>
  );
}
