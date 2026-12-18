import { useMemo, useState } from "react";
import { paymentHistoryEntries } from "../lib/payment-history";
import type { PaymentForHistory } from "../lib/payment-history";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import {
  Archive,
  ArrowLeft,
  Bell,
  Calendar,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  CreditCard,
  DollarSign,
  FileDown,
  FileEdit,
  FolderPlus,
  Info,
  Link2,
  Mail,
  MessageSquare,
  Play,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Send,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  ApiError,
  apiSend,
  clientNameMap,
  emailGreetingName,
  useCreateResource,
  useDeleteResource,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, GenericRow, InvoiceRow, PaymentRow, Raw } from "../lib/api";
import { Dropdown, Loading, StatusBadge } from "../components/ui";
import {
  DocumentStatusBanner,
  ListTable as DataTable,
  OnboardingBanner,
  PaperDocumentSheet,
  useDocumentTaxNumbers,
  RecentCardsSection,
  RecentDocumentCard,
  SendEmailModal as FbSendEmailModal,
  assertEmailDelivered,
  emailErrorMessage,
} from "../components/kit";
import type { BulkAction, ListColumn } from "../components/kit";
import { duplicatedScheduleFields, invoiceScheduleRows } from "./documents/schedule";
import { buildZip } from "../../shared/zip";
import {
  AssignProjectModal,
  CURRENCIES,
  PaymentModal,
  amt,
  mapClientRowToPaperClient,
  mapRawLinesToPaperLines,
} from "./forms";
import { useToast } from "../components/toast";
import {
  isStripePayment,
  refundedLabel,
  RefundPaymentModal,
  useCanRefundPayments,
} from "../components/refund-payment-modal";
import { AutoPayBar } from "./saved-card";
import { ChargeCardModal, useCanChargeCard } from "../components/charge-card-modal";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import { fetchShareLink } from "./documents/share-link";
import { canSendReminder, sendInvoiceReminder } from "./documents/reminders";
import { useArchivedDocuments, useDocumentLifecycle } from "./documents/lifecycle";
import {
  copiedDocumentFields,
  copyLineTaxes,
  invoiceDeposit,
  documentStyle,
} from "./documents/line-taxes";
import { storedDocumentTotals } from "./documents/totals";
import { NotFoundState, errorMessage, useRunAction } from "./documents/states";
import {
  documentAuditEvents,
  recordChangeEvents,
  sortHistory,
  useCurrentUserName,
  useRecordChanges,
} from "./documents/history";
import { useBusinessProfile, useToday } from "../lib/business";
import {
  addDaysISO,
  currencyOptions,
  daysBetween,
  daysPastDue,
  formatMoneyWhole,
  sumByCurrency,
} from "./documents/locale";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { defaultCurrency, formatDate, money } from "../lib/format";
import { availableCredits, creditLabel, overpaymentCreditFor } from "../lib/credits";
import { AGING_RANGES, agingRangeFor } from "../lib/invoice-search";
import type { InvoiceBucket, InvoiceListSearch } from "../lib/invoice-search";

// Only statuses displayStatus() can actually return.
const INVOICE_STATUSES = [
  "Outstanding",
  "Paid",
  "Partially Paid",
  "Sent",
  "Viewed",
  "Draft",
  "Overdue",
];

function moneyCode(val: unknown, currency = defaultCurrency()): string {
  return `${money(amt(val), currency)} ${currency}`;
}

/** Downloads the invoices' PDFs: one PDF for one invoice, else a ZIP of them. */
async function downloadInvoicePdfs(rows: InvoiceRow[]) {
  const files = [];
  for (const inv of rows) {
    const res = await fetch(`/api/invoices/${encodeURIComponent(inv.sourceId)}/pdf?download=1`, {
      credentials: "same-origin",
    });
    if (!res.ok)
      throw new Error(`Invoice ${inv.invoiceNumber ?? inv.sourceId}: HTTP ${res.status}`);
    files.push({
      name: `Invoice-${inv.invoiceNumber ?? inv.sourceId}.pdf`,
      bytes: new Uint8Array(await res.arrayBuffer()),
    });
  }
  if (!files.length) return;
  const blob =
    files.length === 1
      ? new Blob([files[0].bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" })
      : new Blob([buildZip(files)], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = files.length === 1 ? files[0].name : `Invoices-${files.length}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function postResourceAction<T = unknown>(
  resource: string,
  sourceId: string,
  action: string,
  body?: unknown,
): Promise<T> {
  return apiSend<T>(`/api/resources/${resource}/${sourceId}/actions/${action}`, "POST", body);
}

/** Due date for a duplicate: keeps the original payment term (issue-to-due days) counted from today. */
function duplicateDueDate(inv: InvoiceRow, today: string): string {
  const term = daysBetween(inv.createDate, inv.dueDate);
  return addDaysISO(today, term != null && term >= 0 ? term : 0);
}

/** Status shown for an invoice. `today` is the business-timezone date (YYYY-MM-DD) from useToday(). */
export function displayStatus(inv: InvoiceRow, today: string): string {
  const ps = (inv.paymentStatus ?? "").toLowerCase();
  if (ps === "paid" || ps === "auto-paid") return "Paid";
  // A partly paid invoice past its due date is overdue (as on the Clients page and the dashboard).
  if (ps === "partial" || ps === "partially paid") {
    const due = Number(inv.outstanding ?? 0);
    return due > 0 && inv.dueDate && daysPastDue(inv.dueDate, today) > 0
      ? "Overdue"
      : "Partially Paid";
  }
  const s = (inv.status ?? "").toLowerCase();
  if (s === "paid") return "Paid";
  if (s === "draft") return "Draft";
  const out = Number(inv.outstanding ?? inv.amount ?? 0);
  if (out <= 0 && Number(inv.amount ?? 0) > 0) return "Paid";
  if (out > 0 && inv.dueDate && daysPastDue(inv.dueDate, today) > 0) {
    return "Overdue";
  }
  if (s === "viewed") return "Viewed";
  if (s === "sent") return "Sent";
  return out > 0 ? "Outstanding" : "Paid";
}

function invoiceDescription(inv: InvoiceRow): string {
  const raw = (inv.rawJson ?? {}) as Raw;
  if (typeof raw.description === "string" && raw.description.trim()) {
    return raw.description.trim();
  }
  const lines = (raw.lines as Raw[] | undefined) ?? [];
  for (const l of lines) {
    const desc = String(l.description ?? "").trim();
    const name = String(l.name ?? "").trim();
    if (desc) return desc;
    if (name) return name;
  }
  return "";
}

export function InvoicesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const invoices = useResourceList<InvoiceRow>("invoices");
  const clients = useResourceList<ClientRow>("clients");
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const updateInvoice = useUpdateResource("invoices");
  const toast = useToast();
  const today = useToday();
  const business = useBusinessProfile();
  const lifecycle = useDocumentLifecycle("invoices");
  const run = useRunAction();
  const [showArchived, setShowArchived] = useState(false);
  const archived = useArchivedDocuments<InvoiceRow>("invoices", showArchived);

  // Filters live in the URL (validated by the route's validateSearch), so they can be linked to.
  const search = useSearch({ from: "/invoices" });
  const setSearch = (patch: Partial<InvoiceListSearch>) =>
    navigate({
      to: "/invoices",
      search: (prev: InvoiceListSearch) => {
        const next: Record<string, unknown> = { ...prev, ...patch };
        for (const key of Object.keys(next))
          if (next[key] === undefined || next[key] === "") delete next[key];
        return next as InvoiceListSearch;
      },
      replace: true,
    });

  // Empty until the user picks one, so the business currency applies once the profile has loaded.
  const kpiCurrency = (search.currency || business.currency || defaultCurrency()).toUpperCase();
  const setKpiCurrency = (currency: string) => setSearch({ currency: currency || undefined });
  const kpiBucketFilter: InvoiceBucket | "" = search.bucket ?? "";
  const setKpiBucketFilter = (bucket: InvoiceBucket | "") =>
    setSearch({ bucket: bucket || undefined, aging: undefined });
  const agingFilter = search.aging ?? "";
  const agingLabel = AGING_RANGES.find((r) => r.key === agingFilter)?.label ?? "";

  // Advanced Filters
  const statusFilter = INVOICE_STATUSES.find((st) => st.toLowerCase() === search.status) ?? "";
  const setStatusFilter = (status: string) =>
    setSearch({ status: status ? status.toLowerCase() : undefined });
  const clientFilter = search.client ?? "";
  const setClientFilter = (client: string) => setSearch({ client: client || undefined });
  const [currencyFilter, setCurrencyFilter] = useState("");
  const dateFrom = search.from ?? "";
  const setDateFrom = (from: string) => setSearch({ from: from || undefined });
  const dateTo = search.to ?? "";
  const setDateTo = (to: string) => setSearch({ to: to || undefined });

  // Modals
  const [paymentModalInv, setPaymentModalInv] = useState<InvoiceRow | null>(null);
  const [emailModalInv, setEmailModalInv] = useState<InvoiceRow | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);

  const names = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const clientMap = useMemo(() => {
    const m = new Map<string, ClientRow>();
    for (const c of clients.data ?? []) m.set(c.sourceId, c);
    return m;
  }, [clients.data]);

  const allRows = invoices.data ?? [];
  const activeRows = useMemo(
    () => allRows.filter((i) => (i.visibilityState ?? 0) === 0),
    [allRows],
  );
  // Currencies offered in the KPI/filters: the business currency plus every currency actually used.
  const usedCurrencies = useMemo(() => {
    const set = new Set<string>([business.currency.toUpperCase()]);
    for (const i of allRows) if (i.currencyCode) set.add(i.currencyCode.toUpperCase());
    return [...set].sort();
  }, [allRows, business.currency]);

  // Currency-scoped KPI calculations (strictly scoped to kpiCurrency!)
  const kpiTotals = useMemo(() => {
    let overdue = 0;
    let outstanding = 0;
    let draft = 0;
    for (const inv of activeRows) {
      const cur = (inv.currencyCode ?? defaultCurrency()).toUpperCase();
      if (cur !== kpiCurrency.toUpperCase()) continue;
      const st = displayStatus(inv, today);
      const out = Number(inv.outstanding ?? inv.amount ?? 0);
      const totalAmt = Number(inv.amount ?? 0);
      if (st === "Draft") {
        draft += totalAmt;
      } else if (st === "Overdue") {
        overdue += out;
        outstanding += out;
      } else if (st !== "Paid" && out > 0) {
        outstanding += out;
      }
    }
    return { overdue, outstanding, draft };
  }, [activeRows, kpiCurrency, today]);

  const filtered = useMemo(() => {
    return allRows.filter((inv) => {
      const cur = (inv.currencyCode ?? defaultCurrency()).toUpperCase();
      const st = displayStatus(inv, today);
      const out = Number(inv.outstanding ?? inv.amount ?? 0);

      // KPI bucket click filter
      if (kpiBucketFilter) {
        if (cur !== kpiCurrency.toUpperCase()) return false;
        if (kpiBucketFilter === "overdue" && st !== "Overdue") return false;
        if (kpiBucketFilter === "outstanding" && (st === "Paid" || st === "Draft" || out <= 0))
          return false;
        if (kpiBucketFilter === "draft" && st !== "Draft") return false;
      }

      // Aging filter (dashboard aging widget): outstanding invoices this many days past due.
      if (agingFilter) {
        if (cur !== kpiCurrency.toUpperCase()) return false;
        if (st === "Paid" || st === "Draft" || out <= 0) return false;
        if (
          agingRangeFor(
            daysPastDue((inv.dueDate || inv.createDate || today).slice(0, 10), today),
          ) !== agingFilter
        )
          return false;
      }

      if (statusFilter) {
        const rawSt = (inv.status ?? "").toLowerCase();
        if (
          st.toLowerCase() !== statusFilter.toLowerCase() &&
          rawSt !== statusFilter.toLowerCase()
        ) {
          return false;
        }
      }
      if (clientFilter && inv.clientSourceId !== clientFilter) return false;
      if (currencyFilter && cur !== currencyFilter.toUpperCase()) return false;
      if (dateFrom && (inv.createDate ?? "") < dateFrom) return false;
      if (dateTo && (inv.createDate ?? "") > dateTo) return false;

      return true;
    });
  }, [
    allRows,
    kpiBucketFilter,
    agingFilter,
    kpiCurrency,
    statusFilter,
    clientFilter,
    currencyFilter,
    dateFrom,
    dateTo,
    today,
  ]);

  const archivedFiltered = archived.data ?? [];

  const recent = useMemo(
    () =>
      [...activeRows]
        .sort((a, b) =>
          (b.createDate ?? b.updatedAt ?? "").localeCompare(a.createDate ?? a.updatedAt ?? ""),
        )
        .slice(0, 4),
    [activeRows],
  );

  const duplicate = (i: InvoiceRow) =>
    run(async () => {
      const raw = (i.rawJson ?? {}) as Raw;
      const lines = ((raw.lines as Raw[] | undefined) ?? []).map((l) => ({
        name: l.name,
        description: l.description,
        qty: amt(l.qty ?? l.quantity ?? 1),
        unitCost: amt(l.unit_cost ?? l.unitCost ?? 0),
        ...copyLineTaxes(l),
      }));
      const created = await createInvoice.mutateAsync({
        clientSourceId: i.clientSourceId,
        currencyCode: i.currencyCode ?? defaultCurrency(),
        createDate: today,
        dueDate: duplicateDueDate(i, today),
        status: "draft",
        lines,
        description: invoiceDescription(i),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(i, raw),
        ...duplicatedScheduleFields(raw, i.createDate, today),
      });
      toast(`Duplicated invoice ${i.invoiceNumber ?? i.sourceId}`, "success");
      if (created.data?.sourceId) {
        navigate({
          to: "/invoices/$invoiceId",
          params: (p) => ({ ...p, invoiceId: created.data.sourceId }),
        });
      }
    }, "Couldn't duplicate the invoice");

  const bulkActions: BulkAction<InvoiceRow>[] = [
    {
      // FreshBooks: Bulk Actions → Send by Email, each invoice to its client with the default email.
      label: "Send by Email",
      icon: <Mail size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const sendable = selectedRows.filter((inv) => (inv.visibilityState ?? 0) === 0);
        if (sendable.length === 0) {
          toast("Archived and deleted invoices can't be sent", "default");
          return;
        }
        if (
          !window.confirm(
            `Email ${sendable.length} invoice(s) to their clients with your default invoice email?`,
          )
        )
          return;
        const failed: string[] = [];
        let done = 0;
        for (const inv of sendable) {
          try {
            const res = await postResourceAction("invoices", inv.sourceId, "send_by_email", {
              clientSourceId: inv.clientSourceId,
            });
            assertEmailDelivered(res);
            done++;
          } catch (err) {
            failed.push(`${inv.invoiceNumber ?? inv.sourceId}: ${emailErrorMessage(err)}`);
          }
        }
        if (failed.length)
          toast(`Sent ${done} of ${sendable.length}. Not sent: ${failed.join("; ")}`, "error");
        else toast(`Sent ${done} invoice(s)`, "success");
        if (done) clearSelection();
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      },
    },
    {
      // FreshBooks: Bulk Actions → Download PDF. Several invoices come as one ZIP of PDFs.
      label: "Download PDFs",
      icon: <FileDown size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        try {
          await downloadInvoicePdfs(selectedRows);
          clearSelection();
        } catch (err) {
          toast(`Couldn't download the PDFs: ${errorMessage(err)}`, "error");
        }
      },
    },
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        try {
          for (const inv of selectedRows) {
            await updateInvoice.mutateAsync({
              sourceId: inv.sourceId,
              body: { status: "sent", displayStatus: "sent" },
            });
            done++;
          }
          toast(`Marked ${selectedRows.length} invoice(s) as sent`, "success");
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${selectedRows.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      },
    },
    {
      // FreshBooks: Bulk Actions → Send Reminder, to each invoice's client.
      label: "Send Reminder",
      icon: <Bell size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        const due = selectedRows.filter(canSendReminder);
        if (due.length === 0) {
          toast("Reminders only go out for sent invoices with something outstanding", "default");
          return;
        }
        if (!window.confirm(`Email a payment reminder for ${due.length} invoice(s)?`)) return;
        let done = 0;
        try {
          for (const inv of due) {
            await sendInvoiceReminder(inv.sourceId);
            done++;
          }
          const skipped = selectedRows.length - due.length;
          toast(
            `Sent ${done} reminder(s)${skipped ? `; skipped ${skipped} draft or paid invoice(s)` : ""}`,
            "success",
          );
          clearSelection();
        } catch (err) {
          toast(
            `Sent ${done} of ${due.length} reminder(s), then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      },
    },
    {
      label: "Mark as Paid",
      icon: <CheckCircle size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        // Marking as paid records a payment for the outstanding balance; the server recomputes the
        // invoice's paid/outstanding/status from its payments.
        const unpaid = selectedRows.filter((inv) => Number(inv.outstanding ?? inv.amount ?? 0) > 0);
        if (unpaid.length === 0) {
          toast("The selected invoices have nothing outstanding", "default");
          return;
        }
        if (
          !window.confirm(
            `Record a payment for the outstanding balance of ${unpaid.length} invoice(s), dated today?`,
          )
        )
          return;
        let done = 0;
        try {
          for (const inv of unpaid) {
            await apiSend("/api/resources/payments", "POST", {
              invoiceSourceId: inv.sourceId,
              clientSourceId: inv.clientSourceId,
              amount: Number(inv.outstanding ?? inv.amount ?? 0).toFixed(2),
              currencyCode: inv.currencyCode || undefined,
              date: today,
              type: "Other",
              note: "Marked as paid",
            });
            done++;
          }
          toast(`Recorded payments for ${done} invoice(s)`, "success");
        } catch (err) {
          toast(
            `Recorded ${done} of ${unpaid.length} payment(s), then failed: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
        clearSelection();
        qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
        qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      },
    },
    ...(showArchived
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            onClick: async (selectedRows: InvoiceRow[], clearSelection: () => void) => {
              if (await lifecycle.restore(selectedRows)) clearSelection();
            },
          },
        ]
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            onClick: async (selectedRows: InvoiceRow[], clearSelection: () => void) => {
              if (await lifecycle.archive(selectedRows)) clearSelection();
            },
          },
        ]),
    {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (selectedRows, clearSelection) => {
        if (await lifecycle.remove(selectedRows)) clearSelection();
      },
    },
  ];

  const columns: ListColumn<InvoiceRow>[] = [
    {
      key: "client",
      header: "Client / Invoice Number",
      width: "25%",
      sortable: true,
      sortValue: (i: InvoiceRow) => names.get(i.clientSourceId ?? "") ?? "",
      render: (i: InvoiceRow) => {
        const raw = (i.rawJson ?? {}) as Raw;
        const cName =
          names.get(i.clientSourceId ?? "") ||
          (raw.current_organization as string) ||
          (raw.organization as string) ||
          "—";
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 600, color: "#0d1b2a" }}>
              {cName}
            </div>
            <div className="cell-sub">{i.invoiceNumber ?? i.sourceId}</div>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "33%",
      render: (i: InvoiceRow) => {
        const d = invoiceDescription(i);
        return (
          <div
            className="cell-sub"
            style={{
              color: "#213343",
              fontSize: 13,
              display: "block",
              maxWidth: 340,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {d || "—"}
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Issued Date / Due Date",
      width: "20%",
      sortable: true,
      sortValue: (i: InvoiceRow) => i.createDate ?? "",
      render: (i: InvoiceRow) => {
        const st = displayStatus(i, today);
        const daysOverdue = st === "Overdue" ? daysPastDue(i.dueDate || i.createDate, today) : 0;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 400 }}>
              {formatDate(i.createDate)}
            </div>
            {daysOverdue > 0 ? (
              <div className="cell-sub" style={{ color: "#d92b2b", fontSize: 12, fontWeight: 500 }}>
                Due {daysOverdue} {daysOverdue === 1 ? "day" : "days"} ago
              </div>
            ) : i.dueDate ? (
              <div className="cell-sub">Due {formatDate(i.dueDate)}</div>
            ) : (
              <div className="cell-sub">Due on receipt</div>
            )}
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (i: InvoiceRow) => Number(i.amount ?? 0),
      render: (i: InvoiceRow) => {
        const st = displayStatus(i, today);
        const raw = (i.rawJson ?? {}) as Raw;
        const rawSt = String(raw.display_status ?? i.status ?? "").toLowerCase();
        const badgeLabel =
          st === "Paid"
            ? "Paid"
            : st === "Partially Paid"
              ? "Partially Paid"
              : st === "Draft"
                ? "Draft"
                : rawSt === "viewed"
                  ? "Viewed"
                  : st === "Overdue"
                    ? "Overdue"
                    : "Sent";
        return (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 700, color: "#0d1b2a" }}>
              {moneyCode(i.amount, i.currencyCode ?? defaultCurrency())}
            </div>
            <div className="cell-sub" style={{ marginTop: 2 }}>
              <StatusBadge status={badgeLabel} />
            </div>
          </div>
        );
      },
    },
  ];

  const toggleKpiBucket = (bucket: "overdue" | "outstanding" | "draft") => {
    setKpiBucketFilter(kpiBucketFilter === bucket ? "" : bucket);
  };

  return (
    <>
      {/* Page header */}
      <div
        className="page-head"
        style={{
          display: "grid",
          gridTemplateColumns: "1fr auto 1fr",
          alignItems: "center",
          marginBottom: 20,
        }}
      >
        <h1 style={{ margin: 0 }}>Invoices</h1>
        <div />
        <div className="actions" style={{ justifySelf: "end" }}>
          <Dropdown label="More Actions">
            <button onClick={() => setShowImportModal(true)}>
              <Upload size={15} /> Import Invoices
            </button>
            <button
              onClick={() => {
                exportCsv(
                  "invoices",
                  activeRows.map((i) => ({
                    number: i.invoiceNumber,
                    client: names.get(i.clientSourceId ?? "") ?? "",
                    description: invoiceDescription(i),
                    issued: i.createDate,
                    due: i.dueDate,
                    amount: i.amount,
                    outstanding: i.outstanding,
                    currency: i.currencyCode ?? defaultCurrency(),
                    status: displayStatus(i, today),
                  })),
                );
                toast("Invoices exported to CSV", "success");
              }}
            >
              <FileDown size={15} /> Export Invoices
            </button>
            <button onClick={() => navigate({ to: "/recurring-templates" })}>
              <RefreshCw size={15} /> Recurring Templates
            </button>
            <button onClick={() => navigate({ to: "/retainers" })}>
              <Calendar size={15} /> Retainers
            </button>
          </Dropdown>
          <Link
            to="/invoices/new"
            className="btn primary"
            style={{ fontWeight: 600, padding: "9px 18px" }}
          >
            New Invoice
          </Link>
        </div>
      </div>

      {
        <>
          {/* 3-Column Currency-Scoped KPI Strip */}
          <div style={{ marginBottom: 24 }}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  fontSize: 13,
                  fontWeight: 600,
                  color: "var(--accent)",
                  cursor: "pointer",
                }}
              >
                <span>in</span>
                <select
                  value={kpiCurrency}
                  onChange={(e) => setKpiCurrency(e.target.value)}
                  aria-label="KPI Currency"
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--accent)",
                    fontWeight: 700,
                    fontSize: 13,
                    cursor: "pointer",
                    outline: "none",
                  }}
                >
                  {usedCurrencies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                textAlign: "center",
                padding: "8px 0 14px",
              }}
            >
              <button
                type="button"
                onClick={() => toggleKpiBucket("overdue")}
                style={{
                  background: kpiBucketFilter === "overdue" ? "#eef6fc" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {formatMoneyWhole(kpiTotals.overdue, kpiCurrency, business.locale)}
                </div>
                <div style={{ fontSize: 13, color: "#5a6b7c", marginTop: 4 }}>overdue</div>
              </button>

              <button
                type="button"
                onClick={() => toggleKpiBucket("outstanding")}
                style={{
                  background: kpiBucketFilter === "outstanding" ? "#eef6fc" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {formatMoneyWhole(kpiTotals.outstanding, kpiCurrency, business.locale)}
                </div>
                <div style={{ fontSize: 13, color: "#5a6b7c", marginTop: 4 }}>
                  total outstanding
                </div>
              </button>

              <button
                type="button"
                onClick={() => toggleKpiBucket("draft")}
                style={{
                  background: kpiBucketFilter === "draft" ? "#eef6fc" : "transparent",
                  border: "none",
                  borderRadius: 8,
                  padding: "10px 12px",
                  cursor: "pointer",
                }}
              >
                <div
                  style={{
                    fontSize: "clamp(20px, 6vw, 30px)",
                    fontWeight: 700,
                    color: "var(--accent)",
                    lineHeight: 1.15,
                    overflowWrap: "anywhere",
                  }}
                >
                  {formatMoneyWhole(kpiTotals.draft, kpiCurrency, business.locale)}
                </div>
                <div style={{ fontSize: 13, color: "#5a6b7c", marginTop: 4 }}>in draft</div>
              </button>
            </div>
          </div>

          {/* Recently Updated 4-Card Strip */}
          {recent.length > 0 && (
            <RecentCardsSection title="Recently Updated">
              {recent.map((inv) => {
                const raw = (inv.rawJson ?? {}) as Raw;
                const clientObj = clientMap.get(inv.clientSourceId ?? "");
                const orgName =
                  clientObj?.organization ||
                  names.get(inv.clientSourceId ?? "") ||
                  (raw.current_organization as string) ||
                  "—";
                const contactFull = [
                  clientObj?.firstName ?? (raw.fname as string),
                  clientObj?.lastName ?? (raw.lname as string),
                ]
                  .filter(Boolean)
                  .join(" ");
                const st = displayStatus(inv, today);
                const rawSt = String(raw.display_status ?? inv.status ?? "").toLowerCase();
                const cardStatusLabel =
                  st === "Paid"
                    ? "Paid"
                    : st === "Draft"
                      ? "Draft"
                      : rawSt === "viewed"
                        ? "Viewed"
                        : st === "Overdue"
                          ? "Overdue"
                          : "Sent";

                return (
                  <RecentDocumentCard
                    key={inv.sourceId}
                    documentNumber={inv.invoiceNumber ?? inv.sourceId}
                    clientName={orgName}
                    contactName={contactFull && contactFull !== orgName ? contactFull : undefined}
                    issueDate={formatDate(inv.createDate)}
                    amountFormatted={moneyCode(inv.amount, inv.currencyCode ?? defaultCurrency())}
                    status={cardStatusLabel}
                    onClick={() =>
                      navigate({
                        to: "/invoices/$invoiceId",
                        params: (p) => ({ ...p, invoiceId: inv.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}

          {/* Active KPI Filter Pill if toggled */}
          {(kpiBucketFilter || agingFilter) && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
              <span className="badge blue">
                Filtered by: {agingFilter ? `${agingLabel} overdue` : kpiBucketFilter.toUpperCase()}{" "}
                ({kpiCurrency})
              </span>
              <button type="button" className="btn ghost sm" onClick={() => setKpiBucketFilter("")}>
                Clear filter
              </button>
            </div>
          )}

          {/* All Invoices Table */}
          <DataTable<InvoiceRow>
            title="All Invoices"
            onQuickAdd={() => navigate({ to: "/invoices/new" })}
            rows={showArchived ? archivedFiltered : filtered}
            columns={columns}
            rowKey={(i) => i.sourceId}
            loading={showArchived ? archived.isLoading : invoices.isLoading}
            emptyMessage={showArchived ? "No archived invoices." : undefined}
            onRowClick={(i) =>
              navigate({
                to: "/invoices/$invoiceId",
                params: (p) => ({ ...p, invoiceId: i.sourceId }),
              })
            }
            selectable={true}
            bulkActions={bulkActions}
            searchPlaceholder="Search"
            filterPredicate={(inv, q) => {
              const clientName = names.get(inv.clientSourceId ?? "") ?? "";
              const num = inv.invoiceNumber ?? inv.sourceId ?? "";
              const desc = invoiceDescription(inv);
              const st = displayStatus(inv, today);
              const cur = inv.currencyCode ?? defaultCurrency();
              return [clientName, num, desc, st, cur, String(inv.amount ?? "")].some((v) =>
                v.toLowerCase().includes(q.toLowerCase()),
              );
            }}
            advancedSearchContent={
              <div>
                <div
                  className="adv-grid"
                  style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 12 }}
                >
                  <div className="field">
                    <label>Status</label>
                    <select
                      className="select"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                    >
                      <option value="">All Statuses</option>
                      {INVOICE_STATUSES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Client</label>
                    <select
                      className="select"
                      value={clientFilter}
                      onChange={(e) => setClientFilter(e.target.value)}
                    >
                      <option value="">All Clients</option>
                      {(clients.data ?? []).map((c) => (
                        <option key={c.sourceId} value={c.sourceId}>
                          {c.organization ||
                            [c.firstName, c.lastName].filter(Boolean).join(" ") ||
                            c.sourceId}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Currency</label>
                    <select
                      className="select"
                      value={currencyFilter}
                      onChange={(e) => setCurrencyFilter(e.target.value)}
                    >
                      <option value="">All Currencies</option>
                      {usedCurrencies.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Issued Date From</label>
                    <input
                      type="date"
                      className="input"
                      value={dateFrom}
                      onChange={(e) => setDateFrom(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Issued Date To</label>
                    <input
                      type="date"
                      className="input"
                      value={dateTo}
                      onChange={(e) => setDateTo(e.target.value)}
                    />
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 12, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setCurrencyFilter("");
                      setSearch({
                        status: undefined,
                        client: undefined,
                        from: undefined,
                        to: undefined,
                        bucket: undefined,
                        aging: undefined,
                      });
                    }}
                  >
                    Reset all
                  </button>
                </div>
              </div>
            }
            onEditRow={(i) =>
              navigate({
                to: "/invoices/$invoiceId/edit",
                params: (p) => ({ ...p, invoiceId: i.sourceId }),
              })
            }
            onDuplicateRow={(i) => duplicate(i)}
            onAddPaymentRow={(i) => setPaymentModalInv(i)}
            onSendEmailRow={(i) => setEmailModalInv(i)}
            onArchiveRow={showArchived ? undefined : (i) => void lifecycle.archive([i])}
            onDeleteRow={(i) => void lifecycle.remove([i])}
            moreRowActions={
              showArchived
                ? [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (i) => void lifecycle.restore([i]),
                    },
                  ]
                : undefined
            }
            resourceLabel="Invoices"
            // Rows are already split into active / archived lists here.
            getVisibilityState={() => 0}
            showArchivedToggle={false}
          />
          <div style={{ textAlign: "center", margin: "14px 0 8px" }}>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setShowArchived((v) => !v)}
            >
              {showArchived ? "Back to active invoices" : "View archived invoices"}
            </button>
          </div>
        </>
      }

      {/* Row-level Add Payment Modal */}
      {paymentModalInv && (
        <PaymentModal
          invoiceSourceId={paymentModalInv.sourceId}
          clientSourceId={paymentModalInv.clientSourceId}
          currency={paymentModalInv.currencyCode ?? defaultCurrency()}
          outstanding={Number(paymentModalInv.outstanding ?? paymentModalInv.amount ?? 0)}
          onClose={() => {
            setPaymentModalInv(null);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            qc.invalidateQueries({ queryKey: ["resources", "payments"] });
          }}
        />
      )}

      {/* Row-level Send Email Modal */}
      {emailModalInv && (
        <FbSendEmailModal
          open={true}
          onClose={() => setEmailModalInv(null)}
          documentType="Invoice"
          documentNumber={emailModalInv.invoiceNumber ?? emailModalInv.sourceId}
          recipientEmail={clientMap.get(emailModalInv.clientSourceId ?? "")?.email ?? ""}
          clientSourceId={emailModalInv.clientSourceId}
          recipientName={emailGreetingName(clientMap.get(emailModalInv.clientSourceId ?? ""))}
          language={clientMap.get(emailModalInv.clientSourceId ?? "")?.language}
          amountFormatted={moneyCode(
            emailModalInv.amount,
            emailModalInv.currencyCode ?? defaultCurrency(),
          )}
          amount={emailModalInv.amount}
          currencyCode={emailModalInv.currencyCode ?? defaultCurrency()}
          onSent={async ({ to, cc, subject, message, attachPdf }) => {
            const sendRes = await postResourceAction(
              "invoices",
              emailModalInv.sourceId,
              "send_by_email",
              {
                to,
                cc,
                subject,
                message,
                attachPdf,
              },
            );
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
            return sendRes;
          }}
        />
      )}

      {/* CSV Import Modal */}
      {showImportModal && (
        <ImportInvoicesCsvModal
          clients={clients.data ?? []}
          onClose={() => setShowImportModal(false)}
          onImported={() => {
            setShowImportModal(false);
            qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
          }}
        />
      )}
    </>
  );
}

type CsvImportRow = {
  line: number;
  clientName: string;
  client?: ClientRow;
  description: string;
  amount: number;
  currency: string;
  dueDate: string;
  problem?: string;
};

const CSV_COLUMNS: Array<{
  key: "client" | "description" | "amount" | "currency" | "dueDate";
  label: string;
  aliases: string[];
}> = [
  {
    key: "client",
    label: "Client",
    aliases: ["client", "client name", "organization", "company", "customer"],
  },
  {
    key: "description",
    label: "Description",
    aliases: ["description", "item", "line", "details", "memo"],
  },
  { key: "amount", label: "Amount", aliases: ["amount", "total", "price", "unit cost"] },
  { key: "currency", label: "Currency", aliases: ["currency", "currency code", "cur"] },
  { key: "dueDate", label: "Due date", aliases: ["duedate", "due date", "due", "due_date"] },
];

function guessColumn(headers: string[], aliases: string[]): string {
  const norm = (v: string) => v.trim().toLowerCase().replaceAll(/[_-]+/g, " ");
  return headers.find((h) => aliases.includes(norm(h))) ?? "";
}

function ImportInvoicesCsvModal({
  clients,
  onClose,
  onImported,
}: {
  clients: ClientRow[];
  onClose: () => void;
  onImported: () => void;
}) {
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const toast = useToast();
  const [csvText, setCsvText] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ imported: number; failed: string[] } | null>(null);

  const parsed = useMemo(() => parseCsv(csvText), [csvText]);
  const headers = useMemo(() => (parsed[0] ? Object.keys(parsed[0]) : []), [parsed]);
  const columnFor = (key: string) =>
    mapping[key] ?? guessColumn(headers, CSV_COLUMNS.find((c) => c.key === key)?.aliases ?? []);

  const rows: CsvImportRow[] = useMemo(() => {
    const lc = (v: string) => v.trim().toLowerCase();
    return parsed.map((r, i) => {
      const get = (key: string) => {
        const col = columnFor(key);
        return col ? (r[col] ?? "").trim() : "";
      };
      const clientName = get("client");
      const rawAmount = get("amount")
        .replaceAll(/[^\d.,-]/g, "")
        .replaceAll(/,(?=\d{3}(\D|$))/g, "");
      const amount = Number(rawAmount.replace(",", "."));
      const currency = (get("currency") || defaultCurrency()).toUpperCase();
      const dueDate = get("dueDate");
      const matches = clientName
        ? clients.filter(
            (c) =>
              lc(c.organization ?? "") === lc(clientName) ||
              lc(`${c.firstName ?? ""} ${c.lastName ?? ""}`) === lc(clientName) ||
              (c.email ? lc(c.email) === lc(clientName) : false),
          )
        : [];
      let problem: string | undefined;
      if (!clientName) problem = "Missing client";
      else if (matches.length === 0)
        problem = `No client named "${clientName}". Create the client first.`;
      else if (matches.length > 1) problem = `More than one client matches "${clientName}"`;
      else if (!rawAmount || !Number.isFinite(amount) || amount <= 0)
        problem = `Invalid amount "${get("amount")}"`;
      else if (!/^[A-Z]{3}$/.test(currency)) problem = `Invalid currency "${currency}"`;
      else if (
        dueDate &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate)))
      )
        problem = `Due date "${dueDate}" must be YYYY-MM-DD`;
      return {
        line: i + 2,
        clientName,
        client: matches.length === 1 ? matches[0] : undefined,
        description: get("description"),
        amount,
        currency,
        dueDate,
        problem,
      };
    });
  }, [parsed, clients, mapping, headers]);

  const validRows = rows.filter((r) => !r.problem);
  const invalidRows = rows.filter((r) => r.problem);
  const missingRequired = CSV_COLUMNS.filter(
    (c) => c.key === "client" || c.key === "amount",
  ).filter((c) => !columnFor(c.key));

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (validRows.length === 0 || missingRequired.length > 0) return;
    if (
      invalidRows.length > 0 &&
      !window.confirm(
        `${invalidRows.length} row(s) have problems and will be skipped. Import the other ${validRows.length}?`,
      )
    )
      return;
    setProgress({ done: 0, total: validRows.length });
    const failed: string[] = [];
    let imported = 0;
    for (const row of validRows) {
      try {
        await createInvoice.mutateAsync({
          clientSourceId: row.client!.sourceId,
          currencyCode: row.currency,
          ...(row.dueDate ? { dueDate: row.dueDate } : {}),
          status: "draft",
          description: row.description,
          lines: [
            { name: row.description || "Services", description: "", qty: 1, unitCost: row.amount },
          ],
        });
        imported++;
      } catch (err) {
        failed.push(`Line ${row.line}: ${err instanceof Error ? err.message : String(err)}`);
      }
      setProgress({ done: imported + failed.length, total: validRows.length });
    }
    setProgress(null);
    setResult({
      imported,
      failed: [...failed, ...invalidRows.map((r) => `Line ${r.line}: skipped (${r.problem})`)],
    });
    if (imported > 0) {
      toast(`Imported ${imported} invoice(s) as drafts`, "success");
      onImported();
    }
  };

  const importing = progress !== null;

  return (
    <div className="modal-backdrop" onClick={importing ? undefined : onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 760 }}>
        <div className="modal-head">
          <h3>Import Invoices from CSV</h3>
          <button
            type="button"
            className="icon-x"
            onClick={onClose}
            disabled={importing}
            aria-label="Close modal"
          >
            <X size={18} />
          </button>
        </div>
        {result ? (
          <>
            <div className="modal-body">
              <p>
                Imported <strong>{result.imported}</strong> invoice(s) as drafts.
                {result.failed.length > 0
                  ? ` ${result.failed.length} row(s) were not imported:`
                  : ""}
              </p>
              {result.failed.length > 0 ? (
                <ul
                  role="alert"
                  style={{
                    color: "#b91c1c",
                    fontSize: 12.5,
                    margin: "8px 0 0",
                    paddingLeft: 18,
                    maxHeight: 200,
                    overflow: "auto",
                  }}
                >
                  {result.failed.map((r, i) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleImport}>
            <div className="modal-body">
              <p className="muted" style={{ margin: 0 }}>
                Upload a <code>.csv</code> file or paste rows. The first line must be a header row.
                Each row becomes a draft invoice for an existing client.
              </p>
              <div className="field" style={{ marginBottom: 12 }}>
                <label>Upload CSV File</label>
                <input
                  type="file"
                  accept=".csv,text/csv"
                  className="input"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    readFileText(file)
                      .then((text) => {
                        setMapping({});
                        setCsvText(text);
                      })
                      .catch(() => toast("Couldn't read that file", "error"));
                  }}
                />
              </div>
              <div className="field">
                <label>CSV Content</label>
                <textarea
                  className="textarea"
                  rows={4}
                  value={csvText}
                  placeholder={
                    "client,description,amount,currency,dueDate\nAcme Inc.,Consulting services,1200.00,USD,2026-01-31"
                  }
                  onChange={(e) => setCsvText(e.target.value)}
                  style={{ fontFamily: "var(--mono)", fontSize: 12 }}
                />
              </div>

              {headers.length > 0 ? (
                <>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(5, 1fr)",
                      gap: 8,
                      margin: "12px 0",
                    }}
                  >
                    {CSV_COLUMNS.map((c) => (
                      <div className="field" key={c.key}>
                        <label>
                          {c.label}
                          {c.key === "client" || c.key === "amount" ? " *" : ""}
                        </label>
                        <select
                          className="select"
                          value={columnFor(c.key)}
                          onChange={(e) => setMapping((m) => ({ ...m, [c.key]: e.target.value }))}
                        >
                          <option value="">— None —</option>
                          {headers.map((h) => (
                            <option key={h} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                  {missingRequired.length > 0 ? (
                    <p role="alert" style={{ color: "#b91c1c", fontSize: 12.5 }}>
                      Choose which column holds the{" "}
                      {missingRequired.map((c) => c.label.toLowerCase()).join(" and ")}.
                    </p>
                  ) : (
                    <div className="table-wrap" style={{ maxHeight: 240, overflow: "auto" }}>
                      <table className="tbl">
                        <thead>
                          <tr>
                            <th>Line</th>
                            <th>Client</th>
                            <th>Description</th>
                            <th className="num">Amount</th>
                            <th>Due</th>
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((r) => (
                            <tr key={r.line} style={{ cursor: "default" }}>
                              <td>{r.line}</td>
                              <td>{r.clientName || "—"}</td>
                              <td>{r.description || "—"}</td>
                              <td className="num">
                                {Number.isFinite(r.amount) && r.amount > 0
                                  ? money(
                                      r.amount,
                                      /^[A-Z]{3}$/.test(r.currency) ? r.currency : undefined,
                                    )
                                  : "—"}
                              </td>
                              <td>{r.dueDate || "—"}</td>
                              <td
                                style={{ color: r.problem ? "#b91c1c" : "#15803d", fontSize: 12 }}
                              >
                                {r.problem ?? "Ready"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : csvText.trim() ? (
                <p role="alert" style={{ color: "#b91c1c", fontSize: 12.5 }}>
                  No rows found. The first line must be a header row followed by at least one data
                  row.
                </p>
              ) : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose} disabled={importing}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn primary"
                disabled={importing || validRows.length === 0 || missingRequired.length > 0}
              >
                {progress
                  ? `Importing ${progress.done} of ${progress.total}…`
                  : `Import ${validRows.length} invoice${validRows.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * INVOICE DETAIL PAGE (/invoices/$invoiceId)
 * ========================================================================== */

export function InvoiceDetailPage() {
  const { invoiceId } = useParams({ from: "/invoices/$invoiceId" });
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  const { data, isLoading, error } = useResource<InvoiceRow>("invoices", invoiceId);
  const allInvoices = useResourceList<InvoiceRow>("invoices");
  const payments = useResourceList<PaymentRow>("payments");
  const deletePayment = useDeleteResource("payments");
  const canRefund = useCanRefundPayments();
  const [refunding, setRefunding] = useState<PaymentRow | null>(null);
  const clients = useResourceList<ClientRow>("clients");
  const creditNotes = useResourceList<GenericRow>("creditNotes");
  const auditLogs = useResourceList<GenericRow>("auditLogs");
  // Audited edits, deletions and restores, with the values before and after (#171).
  const recordChanges = useRecordChanges("invoices", invoiceId, data ?? null);
  const sentEmails = useResourceList<GenericRow>("sentEmails");
  const createAuditLog = useCreateResource<GenericRow>("auditLogs");
  const currentUserName = useCurrentUserName();
  const today = useToday();
  const lifecycle = useDocumentLifecycle("invoices");
  const run = useRunAction();
  const updateInvoice = useUpdateResource("invoices");
  const dupInvoice = useCreateResource<InvoiceRow>("invoices");
  const attachments = useDocumentAttachments("invoice", invoiceId);

  const [showPayment, setShowPayment] = useState(false);
  const [showChargeCard, setShowChargeCard] = useState(false);
  const canChargeCard = useCanChargeCard(invoiceId);
  const [showApplyCredit, setShowApplyCredit] = useState(false);
  const [showEmail, setShowEmail] = useState(false);
  const [showAssign, setShowAssign] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [commentText, setCommentText] = useState("");

  const taxNumbers = useDocumentTaxNumbers();
  if (isLoading) return <Loading />;
  if (!data?.data) {
    return (
      <NotFoundState
        title="Invoice not found"
        error={error}
        onBack={() => navigate({ to: "/invoices" })}
        backLabel="Back to invoices"
      />
    );
  }

  const inv = data.data;
  const raw = (inv.rawJson ?? {}) as Raw;
  const currency = inv.currencyCode ?? defaultCurrency();
  const rawLines = (raw.lines as Raw[] | undefined) ?? [];
  const paperLines = mapRawLinesToPaperLines(raw);

  const clientRow = (clients.data ?? []).find((c) => c.sourceId === inv.clientSourceId);
  const paperClient = mapClientRowToPaperClient(clientRow, raw);
  const clientName =
    paperClient?.organization ||
    paperClient?.contactName ||
    clientNameMap(clients.data).get(inv.clientSourceId ?? "") ||
    "—";

  const invPayments = (payments.data ?? []).filter((p) => p.invoiceSourceId === invoiceId);

  // Show the totals the server stored (same figures as the PDF and the client portal), never a recomputation.
  const stored = storedDocumentTotals(inv.lines ?? rawLines, inv, taxNumbers);
  const totalAmount = stored.total;
  // The server keeps paid/outstanding in sync with recorded payments; display what it says.
  const amountDue = inv.outstanding != null ? Number(inv.outstanding) : totalAmount;
  const amountPaid =
    inv.paidAmount != null
      ? Number(inv.paidAmount)
      : Math.max(0, Math.round((totalAmount - amountDue) * 100) / 100);
  // Payments above the total become the client's Overpayment credit (FreshBooks behaviour).
  const overpaidBy = Math.max(0, Math.round((amountPaid - totalAmount) * 100) / 100);
  const overpaymentCredit = overpaymentCreditFor(creditNotes.data ?? [], inv.sourceId);

  // Client outstanding invoices summary banner
  const clientOutstandingInvoices = (allInvoices.data ?? []).filter((other) => {
    if (other.clientSourceId !== inv.clientSourceId) return false;
    const out = Number(other.outstanding ?? 0);
    return (
      out > 0 && displayStatus(other, today) !== "Draft" && displayStatus(other, today) !== "Paid"
    );
  });
  const clientTotalOutstanding = clientOutstandingInvoices.reduce(
    (sum, other) => sum + Number(other.outstanding ?? 0),
    0,
  );

  // Status banner text & tone
  const st = displayStatus(inv, today);
  const rawDisp = String(raw.display_status ?? inv.status ?? "").toLowerCase();
  const daysOverdue = st === "Overdue" ? daysPastDue(inv.dueDate || inv.createDate, today) : 0;
  const bannerLabel =
    st === "Paid"
      ? "Paid"
      : st === "Partially Paid"
        ? "Partially Paid"
        : st === "Draft"
          ? "Draft"
          : rawDisp === "viewed"
            ? "Viewed"
            : st === "Overdue"
              ? "Overdue"
              : "Sent";
  const bannerMessage =
    st === "Overdue" && daysOverdue > 0
      ? `This invoice is overdue by ${daysOverdue} ${daysOverdue === 1 ? "day" : "days"}.`
      : rawDisp === "viewed"
        ? raw.last_viewed_at || raw.viewedAt || raw.viewed_at
          ? `Viewed by client on ${formatDate(String(raw.last_viewed_at ?? raw.viewedAt ?? raw.viewed_at).slice(0, 10))}.`
          : "Viewed by client."
        : st === "Paid"
          ? "This invoice has been paid in full."
          : st === "Partially Paid"
            ? "This invoice has been partially paid."
            : st === "Draft"
              ? "This invoice is currently in draft."
              : "This invoice has been sent.";

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceId] });
    qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
    qc.invalidateQueries({ queryKey: ["resources", "payments"] });
    qc.invalidateQueries({ queryKey: ["resources", "auditLogs"] });
    // Payments can create, resize or use the client's credit.
    qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
    qc.invalidateQueries({ queryKey: ["resources", "clients"] });
  };

  const setStatus = async (status: string, label: string) => {
    try {
      await updateInvoice.mutateAsync({
        sourceId: inv.sourceId,
        body: { status, displayStatus: status },
      });
      refresh();
      toast(label, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't update the invoice", "error");
    }
  };

  // A one-off late-payment reminder (FreshBooks: More Actions → Send Reminder).
  const canRemind = st !== "Draft" && amountDue > 0 && canSendReminder(inv);
  const sendReminder = () =>
    run(async () => {
      await sendInvoiceReminder(inv.sourceId);
      refresh();
      qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      toast("Payment reminder sent", "success");
    }, "Couldn't send the reminder");

  const duplicate = () =>
    run(async () => {
      const r = await dupInvoice.mutateAsync({
        clientSourceId: inv.clientSourceId,
        currencyCode: currency,
        createDate: today,
        dueDate: duplicateDueDate(inv, today),
        status: "draft",
        description: invoiceDescription(inv),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(inv, raw),
        ...duplicatedScheduleFields(raw, inv.createDate, today),
        lines: rawLines.map((l) => ({
          name: l.name,
          description: l.description,
          qty: amt(l.qty ?? l.quantity ?? 1),
          unitCost: amt(l.unit_cost ?? l.unitCost),
          ...copyLineTaxes(l),
        })),
      });
      toast("Invoice duplicated", "success");
      const id = r.data?.sourceId;
      if (id) navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
    }, "Couldn't duplicate the invoice");

  const shareLink = async () => {
    let link: string;
    try {
      link = await fetchShareLink("invoices", inv.sourceId);
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't create a share link: ${err.message}`
          : "Couldn't create a share link",
        "error",
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast("Client portal link copied to clipboard", "success");
    } catch {
      window.prompt("Copy this client portal link:", link);
    }
  };

  const openClientPortal = async () => {
    try {
      window.open(await fetchShareLink("invoices", inv.sourceId), "_blank", "noopener");
    } catch (err) {
      toast(
        err instanceof Error
          ? `Couldn't open the client portal: ${err.message}`
          : "Couldn't open the client portal",
        "error",
      );
    }
  };

  const downloadPdf = () => {
    const a = document.createElement("a");
    a.href = `/api/invoices/${encodeURIComponent(inv.sourceId)}/pdf?download=1`;
    a.download = `Invoice-${inv.invoiceNumber ?? inv.sourceId}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const assign = (projectId: string) =>
    run(async () => {
      await updateInvoice.mutateAsync({
        sourceId: inv.sourceId,
        body: { projectSourceId: projectId },
      });
      setShowAssign(false);
      refresh();
      toast(projectId ? "Assigned to project" : "Removed from project", "success");
    }, "Couldn't update the project");

  const isArchived = Number(inv.visibilityState ?? 0) === 2;
  const archive = async () => {
    if (await lifecycle.archive([inv])) navigate({ to: "/invoices" });
  };
  const restore = async () => {
    if (await lifecycle.restore([inv])) refresh();
  };
  const remove = async () => {
    if (await lifecycle.remove([inv])) navigate({ to: "/invoices" });
  };

  // History: only real events for this invoice (creation, recorded payments, its own audit logs).
  const historyItems = sortHistory([
    ...(inv.createDate
      ? [
          {
            sortKey: inv.createDate,
            date: formatDate(inv.createDate),
            actor: "",
            text: `Invoice ${inv.invoiceNumber ?? inv.sourceId} created for ${moneyCode(totalAmount, currency)}`,
          },
        ]
      : []),
    // Each payment at what was charged, and each refund of it as its own entry.
    ...invPayments.flatMap((p) =>
      paymentHistoryEntries(p as PaymentForHistory).map((h) => ({
        sortKey: h.date,
        date: formatDate(h.date),
        actor: "",
        text:
          h.kind === "payment"
            ? `Payment of ${moneyCode(h.amount, p.currencyCode ?? currency)} recorded (${h.detail ?? "Payment"})`
            : `Refund of ${moneyCode(h.amount, p.currencyCode ?? currency)}${h.detail ? ` (${h.detail})` : ""}`,
      })),
    ),
    ...recordChangeEvents(recordChanges),
    ...documentAuditEvents(auditLogs.data, "invoice", inv.sourceId),
    // Emails sent for this invoice (Send by Email), and a manual "Mark as Sent".
    ...(sentEmails.data ?? [])
      .map((e) => e as unknown as Raw)
      .filter((e) => e.entityType === "invoice" && String(e.entitySourceId ?? "") === inv.sourceId)
      .map((e) => ({
        sortKey: String(e.sentAt ?? ""),
        date: formatDate(String(e.sentAt ?? "").slice(0, 10)),
        actor: "",
        text:
          String(e.status ?? "sent") === "sent"
            ? `${(e.rawJson as Raw | undefined)?.type === "reminder" ? "Payment reminder" : "Invoice"} sent by email to ${String(e.toEmail ?? "the client")}`
            : `Email to ${String(e.toEmail ?? "the client")} not delivered (${String(e.status)})`,
      })),
    // A late fee added by the reminders scheduler (src/server/reminders).
    ...(raw.late_fee_applied && typeof raw.late_fee_applied === "object"
      ? [
          {
            sortKey: String((raw.late_fee_applied as Raw).at ?? ""),
            date: formatDate(String((raw.late_fee_applied as Raw).date ?? "")),
            actor: "",
            text: `Late fee of ${moneyCode(Number((raw.late_fee_applied as Raw).amount ?? 0), currency)} added`,
          },
        ]
      : []),
    ...(raw.marked_sent_at
      ? [
          {
            sortKey: String(raw.marked_sent_at),
            date: formatDate(String(raw.marked_sent_at).slice(0, 10)),
            actor: "",
            text: "Marked as sent",
          },
        ]
      : []),
  ]);

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim()) return;
    const ok = await run(
      () =>
        createAuditLog.mutateAsync({
          category: "comment",
          title: commentText.trim(),
          description: commentText.trim(),
          createdAt: new Date().toISOString(),
          actorName: currentUserName || undefined,
          entityType: "invoice",
          entitySourceId: inv.sourceId,
          invoiceSourceId: inv.sourceId,
          invoiceId: inv.sourceId,
        }),
      "Couldn't add the comment",
    );
    if (!ok) return;
    setCommentText("");
    refresh();
    toast("Comment added to invoice history", "success");
  };

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Back Link */}
      <div style={{ marginBottom: 8 }}>
        <button
          type="button"
          className="back-link"
          onClick={() => navigate({ to: "/invoices" })}
          style={{ fontSize: 14, fontWeight: 600, color: "var(--accent)" }}
        >
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      {/* Top Action Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 18,
          flexWrap: "wrap",
          gap: 12,
        }}
      >
        <h1 style={{ margin: 0, fontSize: 28, fontWeight: 700, color: "#0d1b2a" }}>
          Invoice {inv.invoiceNumber ?? inv.sourceId}
        </h1>

        <div className="actions" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Dropdown label="More Actions">
            <button onClick={duplicate}>
              <Copy size={15} /> Duplicate
            </button>
            <button onClick={() => setShowPayment(true)}>
              <CreditCard size={15} /> Add a Payment
            </button>
            {canChargeCard && Number(inv.outstanding ?? 0) > 0 && st !== "Draft" ? (
              <button onClick={() => setShowChargeCard(true)}>
                <CreditCard size={15} /> Charge Card
              </button>
            ) : null}
            <button onClick={() => setShowApplyCredit(true)}>
              <DollarSign size={15} /> Apply Credit
            </button>
            {st === "Draft" && (
              <button onClick={() => setStatus("sent", "Marked as sent")}>
                <CheckCircle size={15} /> Mark as Sent
              </button>
            )}
            {canRemind && (
              <button onClick={sendReminder}>
                <Bell size={15} /> Send Reminder
              </button>
            )}
            <button onClick={() => setShowPayment(true)}>
              <CheckCircle size={15} /> Mark as Paid
            </button>
            <button onClick={() => setShowAssign(true)}>
              <FolderPlus size={15} /> Assign to Project
            </button>
            <button onClick={shareLink}>
              <Link2 size={15} /> Get Share Link
            </button>
            <button onClick={openClientPortal}>
              <Link2 size={15} /> Open Client Portal View ↗
            </button>
            <button onClick={() => window.print()}>
              <Printer size={15} /> Print
            </button>
            <button onClick={downloadPdf}>
              <FileDown size={15} /> Download PDF
            </button>
            <div className="sep" />
            {isArchived ? (
              <button onClick={restore}>
                <RotateCcw size={15} /> Restore
              </button>
            ) : (
              <button onClick={archive}>
                <Archive size={15} /> Archive
              </button>
            )}
            <button style={{ color: "var(--red)" }} onClick={remove}>
              <Trash2 size={15} /> Delete
            </button>
          </Dropdown>

          <button
            type="button"
            className="btn primary"
            style={{ padding: "8px 20px", fontWeight: 600 }}
            onClick={() =>
              navigate({ to: "/invoices/$invoiceId/edit", params: (p) => ({ ...p, invoiceId }) })
            }
          >
            Edit
          </button>

          <button
            type="button"
            className="btn"
            style={{ padding: "8px 18px", fontWeight: 600 }}
            onClick={() => setShowEmail(true)}
          >
            Send...
          </button>
        </div>
      </div>

      {/* Status Pill + Comment Button Row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 14,
        }}
      >
        <div className="ui-detail-banner-wrap" style={{ flex: 1, minWidth: 0 }}>
          <DocumentStatusBanner status={bannerLabel} message={bannerMessage} />
        </div>
        <button
          type="button"
          className="btn"
          title="Jump to History & Comments"
          onClick={() => {
            setHistoryOpen(true);
            document
              .getElementById("invoice-history-section")
              ?.scrollIntoView({ behavior: "smooth" });
          }}
          style={{ padding: "7px 11px", flexShrink: 0 }}
        >
          <MessageSquare size={16} />
        </button>
      </div>

      <AutoPayBar invoiceSourceId={inv.sourceId} />

      {/* Client Outstanding Invoices Info Alert Banner */}
      {clientOutstandingInvoices.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            background: "var(--accent-soft)",
            border: "1px solid #99caff",
            borderLeft: "4px solid var(--accent)",
            borderRadius: 6,
            padding: "12px 16px",
            marginBottom: 20,
            color: "#0d1b2a",
            fontSize: 13.5,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Info size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
            <span>
              <strong>{clientName}</strong> has {clientOutstandingInvoices.length} outstanding{" "}
              {clientOutstandingInvoices.length === 1 ? "invoice" : "invoices"} totalling{" "}
              <strong style={{ color: "var(--accent)", textDecoration: "underline" }}>
                {moneyCode(clientTotalOutstanding, currency)}
              </strong>
            </span>
          </div>
          {inv.clientSourceId && (
            <Link
              to="/clients/$clientId"
              params={{ clientId: inv.clientSourceId }}
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "var(--accent)",
                whiteSpace: "nowrap",
              }}
            >
              View Client →
            </Link>
          )}
        </div>
      )}

      {/* Skeuomorphic White Paper Document Sheet */}
      <div style={{ marginBottom: 28 }}>
        <PaperDocumentSheet
          data={{
            type: "invoice",
            documentNumber: inv.invoiceNumber ?? inv.sourceId,
            status: bannerLabel,
            issueDate: inv.createDate ?? "",
            dueDate: inv.dueDate ?? undefined,
            poNumber: (raw.po_number as string) || (raw.poNumber as string) || undefined,
            currencyCode: currency,
            client: paperClient,
            lines: paperLines,
            subtotal: stored.subtotal,
            discountPercent: Number(inv.discountValue ?? raw.discount_value ?? 0) || undefined,
            discountAmount: stored.discountAmount,
            taxes: stored.taxes,
            total: totalAmount,
            ...invoiceDeposit(raw, totalAmount, amountPaid),
            paymentSchedule: invoiceScheduleRows({
              rawJson: raw,
              lines: paperLines,
              amount: inv.amount,
              outstanding: inv.outstanding,
              today,
            }),
            amountPaid,
            amountDue,
            terms: (raw.terms as string) || undefined,
            notes: (raw.notes as string) || undefined,
            ...documentStyle(raw),
          }}
        />
      </div>

      <DocumentAttachments kind="invoice" sourceId={inv.sourceId} />
      <DocumentComments kind="invoice" sourceId={inv.sourceId} />

      {overpaidBy > 0 ? (
        <div className="credit-notice" role="status">
          <span>
            <strong>Overpaid {moneyCode(overpaidBy, currency)}</strong>
            {overpaymentCredit ? (
              <>
                {" "}
                — added to {clientName}'s credit ({creditLabel(overpaymentCredit)})
              </>
            ) : null}
          </span>
          {overpaymentCredit && inv.clientSourceId ? (
            <Link
              to="/clients/$clientId"
              params={{ clientId: inv.clientSourceId }}
              className="btn sm"
            >
              View client credit
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* All Payments For Invoice Table */}
      <section className="card" style={{ marginBottom: 24 }}>
        <div
          className="card-head"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 18 }}>
              All Payments For Invoice {inv.invoiceNumber ?? inv.sourceId}
            </h2>
            <button
              type="button"
              className="ui-table-add-btn"
              title="Add a Payment"
              onClick={() => setShowPayment(true)}
            >
              <Plus size={16} />
            </button>
          </div>
          <div className="actions" style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn sm" onClick={() => setShowApplyCredit(true)}>
              Apply Credit
            </button>
            <button type="button" className="btn sm primary" onClick={() => setShowPayment(true)}>
              <Plus size={14} /> Add a Payment
            </button>
          </div>
        </div>
        {invPayments.length > 0 ? (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Payment Date</th>
                  <th>Type / Method</th>
                  <th>Notes</th>
                  <th className="num">Amount</th>
                  <th style={{ width: 60 }} />
                </tr>
              </thead>
              <tbody>
                {invPayments.map((p) => {
                  const pRaw = (p.rawJson ?? {}) as Raw;
                  return (
                    <tr key={p.sourceId} style={{ cursor: "default" }}>
                      <td>{formatDate(p.date)}</td>
                      {/* cell-main/cell-sub are block styles: keep them inside the cells, not on the td. */}
                      <td>
                        <span className="cell-main">{p.type ?? "Payment"}</span>
                      </td>
                      <td>
                        <span className="cell-sub">
                          {String((p as unknown as Raw).note ?? pRaw.note ?? "") || "—"}
                        </span>
                        {refundedLabel(p, p.currencyCode ?? currency) ? (
                          <span className="cell-sub">
                            {refundedLabel(p, p.currencyCode ?? currency)}
                          </span>
                        ) : null}
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {moneyCode(p.amount, p.currencyCode ?? currency)}
                      </td>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {canRefund && isStripePayment(p) && Number(p.amount) > 0 ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            title="Refund through Stripe"
                            onClick={() => setRefunding(p)}
                          >
                            Refund
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn ghost sm"
                          title="Remove Payment"
                          onClick={async () => {
                            if (
                              !window.confirm(
                                `Remove this ${moneyCode(p.amount, p.currencyCode ?? currency)} payment?`,
                              )
                            )
                              return;
                            try {
                              // The server recomputes the invoice balance and status.
                              await deletePayment.mutateAsync(p.sourceId);
                              refresh();
                              toast("Payment removed", "default");
                            } catch (err) {
                              toast(
                                err instanceof Error ? err.message : "Couldn't remove the payment",
                                "error",
                              );
                            }
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div style={{ padding: "20px 24px", color: "#5a6b7c", fontSize: 13.5 }}>
            No payments recorded for this invoice yet. Click <strong>Add a Payment</strong> to
            record one.
          </div>
        )}
      </section>

      {refunding ? (
        <RefundPaymentModal
          payment={refunding}
          onClose={() => setRefunding(null)}
          onDone={() => {
            setRefunding(null);
            refresh();
          }}
        />
      ) : null}

      {/* Collapsible History and Comments Section */}
      <section id="invoice-history-section" className="card" style={{ marginBottom: 40 }}>
        <div
          className="card-head"
          onClick={() => setHistoryOpen((v) => !v)}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            cursor: "pointer",
            userSelect: "none",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, display: "flex", alignItems: "center", gap: 8 }}>
            {historyOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
            History and Comments ({historyItems.length})
          </h2>
          <span className="muted" style={{ fontSize: 12 }}>
            {historyOpen ? "Hide" : "Show"}
          </span>
        </div>

        {historyOpen && (
          <div style={{ padding: "16px 24px 24px" }}>
            <form
              onSubmit={handleAddComment}
              style={{ display: "flex", gap: 10, marginBottom: 20 }}
            >
              <input
                className="input"
                placeholder="Write a comment or note on this invoice..."
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                style={{ flex: 1 }}
              />
              <button type="submit" className="btn primary">
                Add Comment
              </button>
            </form>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {historyItems.map((ev, idx) => (
                <div
                  key={idx}
                  style={{
                    display: "grid",
                    // Shrinks on a phone instead of pushing the text past the card.
                    gridTemplateColumns:
                      "minmax(min-content, 120px) minmax(0, max-content) minmax(0, 1fr)",
                    overflowWrap: "anywhere",
                    gap: 12,
                    fontSize: 13,
                    paddingBottom: 10,
                    borderBottom: idx < historyItems.length - 1 ? "1px solid #eef2f6" : "none",
                  }}
                >
                  <span style={{ color: "#5a6b7c" }}>{ev.date}</span>
                  <span style={{ fontWeight: 600, color: "#0d1b2a" }}>{ev.actor}</span>
                  <span style={{ color: "#213343" }}>{ev.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Modals */}
      {showChargeCard ? (
        <ChargeCardModal invoiceSourceId={inv.sourceId} onClose={() => setShowChargeCard(false)} />
      ) : null}
      {showPayment && (
        <PaymentModal
          invoiceSourceId={inv.sourceId}
          clientSourceId={inv.clientSourceId}
          currency={currency}
          outstanding={amountDue}
          onClose={() => {
            setShowPayment(false);
            refresh();
          }}
        />
      )}

      {showApplyCredit && (
        <ApplyCreditModal
          invoice={inv}
          amountDue={amountDue}
          amountPaid={amountPaid}
          totalAmount={totalAmount}
          creditNotes={creditNotes.data ?? []}
          onClose={() => setShowApplyCredit(false)}
          onApplied={() => {
            setShowApplyCredit(false);
            refresh();
          }}
        />
      )}

      <FbSendEmailModal
        open={showEmail}
        onClose={() => setShowEmail(false)}
        documentType="Invoice"
        documentNumber={inv.invoiceNumber ?? inv.sourceId}
        recipientEmail={paperClient?.email || ""}
        clientSourceId={inv.clientSourceId}
        recipientName={emailGreetingName(paperClient)}
        language={paperClient?.language}
        amountFormatted={moneyCode(amountDue, currency)}
        amount={amountDue}
        currencyCode={currency}
        attachmentCount={attachments.data?.length ?? 0}
        onSent={async ({ to, cc, subject, message, attachPdf, includeAttachments }) => {
          const sendRes = await postResourceAction("invoices", inv.sourceId, "send_by_email", {
            to,
            cc,
            subject,
            message,
            attachPdf,
            includeAttachments,
          });
          refresh();
          return sendRes;
        }}
      />

      {showAssign && (
        <AssignProjectModal
          current={(raw.projectSourceId as string) ?? undefined}
          onAssign={assign}
          onClose={() => setShowAssign(false)}
        />
      )}
    </div>
  );
}

function ApplyCreditModal({
  invoice,
  amountDue,
  amountPaid,
  totalAmount,
  creditNotes,
  onClose,
  onApplied,
}: {
  invoice: InvoiceRow;
  amountDue: number;
  amountPaid: number;
  totalAmount: number;
  creditNotes: GenericRow[];
  onClose: () => void;
  onApplied: () => void;
}) {
  const toast = useToast();
  const [applying, setApplying] = useState(false);

  const remainingOf = (c: GenericRow) => {
    const r = (c.rawJson ?? {}) as Raw;
    return amt((c as Raw).remainingAmount ?? r.remainingAmount ?? r.remaining_amount ?? c.amount);
  };
  // Credit notes and overpayment credits alike, in the invoice's currency.
  const clientCredits = availableCredits(
    creditNotes,
    invoice.clientSourceId,
    invoice.currencyCode || defaultCurrency(),
  );
  const [selectedCreditId, setSelectedCreditId] = useState(clientCredits[0]?.sourceId ?? "");
  const selected = clientCredits.find((c) => c.sourceId === selectedCreditId);
  const maxApplicable = Math.min(amountDue, selected ? remainingOf(selected) : 0);
  const [creditAmount, setCreditAmount] = useState(
    maxApplicable > 0 ? maxApplicable.toFixed(2) : "",
  );

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    const applied = Number(creditAmount);
    if (!selected) return;
    if (!Number.isFinite(applied) || applied <= 0) {
      toast("Enter an amount greater than zero", "error");
      return;
    }
    if (applied > maxApplicable + 0.0001) {
      toast(
        `You can apply at most ${moneyCode(maxApplicable, invoice.currencyCode ?? undefined)}`,
        "error",
      );
      return;
    }
    setApplying(true);
    try {
      // The server records the credit application, reduces the credit note's remaining balance and
      // recomputes the invoice.
      await postResourceAction("invoices", invoice.sourceId, "apply_credit", {
        creditNoteSourceId: selected.sourceId,
        amount: applied.toFixed(2),
      });
      toast(
        `Applied ${moneyCode(applied, invoice.currencyCode ?? undefined)} credit to invoice`,
        "success",
      );
      onApplied();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't apply the credit", "error");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460 }}>
        <div className="modal-head">
          <h3>Apply Credit to Invoice {invoice.invoiceNumber ?? invoice.sourceId}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        {clientCredits.length === 0 ? (
          <>
            <div className="modal-body">
              <p className="muted" style={{ margin: 0 }}>
                This client has no credit with a remaining balance in {invoice.currencyCode}.
              </p>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleApply}>
            <div className="modal-body">
              <div className="form-grid">
                <div className="field full">
                  <label>Credit</label>
                  <select
                    className="select"
                    value={selectedCreditId}
                    onChange={(e) => {
                      setSelectedCreditId(e.target.value);
                      const next = clientCredits.find((c) => c.sourceId === e.target.value);
                      const max = Math.min(amountDue, next ? remainingOf(next) : 0);
                      setCreditAmount(max > 0 ? max.toFixed(2) : "");
                    }}
                  >
                    {clientCredits.map((c) => (
                      <option key={c.sourceId} value={c.sourceId}>
                        {creditLabel(c)} ({money(remainingOf(c), c.currencyCode || undefined)}{" "}
                        remaining)
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field full">
                  <label>Amount to apply ({invoice.currencyCode})</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max={maxApplicable}
                    className="input"
                    value={creditAmount}
                    onChange={(e) => setCreditAmount(e.target.value)}
                  />
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={applying}>
                {applying ? "Applying…" : "Apply Credit"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * RECURRING TEMPLATES PAGE (/recurring-templates)
 * ========================================================================== */

interface RecurringProfileRow {
  sourceId: string;
  sourceNumber?: string | null;
  clientSourceId?: string | null;
  status?: string | null;
  frequency?: string | null;
  amount?: string | null;
  currencyCode?: string | null;
  createDate?: string | null;
  /** Next issue date (stored in next_date). */
  nextDate?: string | null;
  updatedAt?: string | null;
  /** Email each invoice to the client automatically (else drafts are created). */
  sendEmail?: boolean | null;
  includePdf?: boolean | null;
  /** Charge the client's saved card when each invoice is issued. */
  autoBill?: boolean | null;
  /** Invoices issued so far, and how many in total (0 = until stopped). */
  occurrences?: number | null;
  totalOccurrences?: number | null;
  rawJson?: Raw | null;
}

/** FreshBooks frequency codes, as stored; older templates may hold the label instead. */
const RECURRING_FREQUENCIES: Array<{ code: string; label: string }> = [
  { code: "w", label: "Weekly" },
  { code: "2w", label: "Every 2 weeks" },
  { code: "4w", label: "Every 4 weeks" },
  { code: "m", label: "Monthly" },
  { code: "2m", label: "Every 2 months" },
  { code: "3m", label: "Quarterly" },
  { code: "6m", label: "Every 6 months" },
  { code: "y", label: "Yearly" },
  { code: "2y", label: "Every 2 years" },
];
const FREQUENCY_ALIASES: Record<string, string> = {
  "every 2 weeks": "2w",
  "every 4 weeks": "4w",
  quarterly: "3m",
  "every 6 months": "6m",
  annually: "y",
};

function frequencyCode(value: string | null | undefined): string {
  const v = (value ?? "").trim();
  const byCode = RECURRING_FREQUENCIES.find((f) => f.code === v.toLowerCase());
  if (byCode) return byCode.code;
  const byLabel = RECURRING_FREQUENCIES.find((f) => f.label.toLowerCase() === v.toLowerCase());
  return byLabel?.code ?? FREQUENCY_ALIASES[v.toLowerCase()] ?? (v || "m");
}

function frequencyLabelOf(value: string | null | undefined): string {
  const code = frequencyCode(value);
  return RECURRING_FREQUENCIES.find((f) => f.code === code)?.label ?? code;
}

/** A template's next issue date: the stored column, or what older records kept in rawJson. */
function templateNextDate(r: RecurringProfileRow): string | null {
  const raw = (r.rawJson ?? {}) as Raw;
  return r.nextDate || (raw.next_date as string) || (raw.nextIssueDate as string) || null;
}

export function RecurringTemplatesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const templates = useResourceList<RecurringProfileRow>("recurringProfiles");
  const clients = useResourceList<ClientRow>("clients");
  const createTemplate = useCreateResource<RecurringProfileRow>("recurringProfiles");
  const updateTemplate = useUpdateResource("recurringProfiles");
  const deleteTemplate = useDeleteResource("recurringProfiles");

  const [showModal, setShowModal] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<RecurringProfileRow | null>(null);
  const business = useBusinessProfile();
  const today = useToday();
  const run = useRunAction();

  const names = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const rows = templates.data ?? [];

  // Recurring revenue per currency; currencies are never merged or converted.
  const totalsByCurrency = useMemo(
    () =>
      [
        ...sumByCurrency(
          rows.filter((r) => String(r.status ?? "Active").toLowerCase() === "active"),
          (r) =>
            r.currencyCode ?? ((r.rawJson as Raw)?.currency_code as string) ?? business.currency,
          (r) => Number(r.amount ?? 0),
        ),
      ].sort((a, b) =>
        a[0] === business.currency ? -1 : b[0] === business.currency ? 1 : a[0].localeCompare(b[0]),
      ),
    [rows, business.currency],
  );

  // Same path as the scheduled run (src/server/recurring): template lines, placeholders and payment terms.
  const generateInvoiceNow = (tpl: RecurringProfileRow) =>
    run(async () => {
      const res = await postResourceAction<{ invoiceSourceId?: string | null }>(
        "recurringProfiles",
        tpl.sourceId,
        "generate_now",
      );
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
      toast("Generated a draft invoice from the template", "success");
      if (res.invoiceSourceId) {
        navigate({
          to: "/invoices/$invoiceId",
          params: (p) => ({ ...p, invoiceId: String(res.invoiceSourceId) }),
        });
      }
    }, "Couldn't generate the invoice");

  const columns: ListColumn<RecurringProfileRow>[] = [
    {
      key: "client",
      header: "Client / Template Number",
      width: "26%",
      sortable: true,
      sortValue: (r: RecurringProfileRow) => names.get(r.clientSourceId ?? "") ?? "",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        const cName = names.get(r.clientSourceId ?? "") || (raw.organization as string) || "—";
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{cName}</div>
            <div className="cell-sub">{r.sourceNumber ?? r.sourceId}</div>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "26%",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div className="cell-sub">
            {(raw.description as string) || "Recurring billing template"}
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Last Issued / Next Issue Date",
      width: "20%",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{formatDate(r.createDate)}</div>
            <div className="cell-sub">Next: {formatDate(templateNextDate(r) || r.createDate)}</div>
          </div>
        );
      },
    },
    {
      key: "freq",
      header: "Frequency / Duration",
      width: "14%",
      render: (r: RecurringProfileRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        const freq = frequencyLabelOf(r.frequency || (raw.frequency as string));
        const total = Number(r.totalOccurrences ?? 0);
        const done = Number(r.occurrences ?? 0);
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{freq}</div>
            <div className="cell-sub">
              {total > 0 ? `${done} of ${total} sent` : "Until stopped"}
            </div>
            <div className="cell-sub">{r.sendEmail ? "Emails the client" : "Creates drafts"}</div>
            {r.autoBill ? <div className="cell-sub">Charges saved card</div> : null}
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "14%",
      num: true,
      render: (r: RecurringProfileRow) => (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 700 }}>
            {moneyCode(r.amount ?? 0, r.currencyCode ?? defaultCurrency())}
          </div>
          <div className="cell-sub">
            <StatusBadge status={r.status || "Active"} />
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/invoices" })}>
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      <div className="page-head">
        <h1>Recurring Templates</h1>
        <div className="actions">
          <Dropdown label="More Actions">
            <button onClick={() => navigate({ to: "/invoices" })}>View All Invoices</button>
            <button onClick={() => navigate({ to: "/retainers" })}>View Retainers</button>
          </Dropdown>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              setEditingTemplate(null);
              setShowModal(true);
            }}
          >
            New Recurring Template
          </button>
        </div>
      </div>

      {/* Recurring revenue per currency */}
      {totalsByCurrency.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: 40,
            textAlign: "center",
            padding: "8px 0 12px",
            marginBottom: 24,
          }}
        >
          {totalsByCurrency.map(([cur, total]) => (
            <div key={cur}>
              <div style={{ fontSize: 28, fontWeight: 700, color: "var(--accent)" }}>
                {formatMoneyWhole(total, cur, business.locale)} {cur}
              </div>
              <div style={{ fontSize: 13, color: "#5a6b7c", marginTop: 4 }}>
                active recurring revenue per cycle
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-recurring"
        headline="Reuse Invoices You Send Regularly"
        columns={[
          {
            title: "Save a Template",
            description:
              "Store the client, amount, description and how often you bill. Use ::month:: and ::year:: to name the period.",
            ctaLabel: "Create Template",
            illustration: "timer-clock",
            onCtaClick: () => {
              setEditingTemplate(null);
              setShowModal(true);
            },
          },
          {
            title: "Billed Automatically",
            description:
              "On each issue date the invoice is created and emailed to your client, or saved as a draft for you to review. Generate Invoice Now issues one right away.",
            illustration: "estimate-check",
          },
        ]}
      />
      <p className="muted" style={{ fontSize: 12.5, margin: "0 0 12px" }}>
        Invoices are issued early on each next issue date (business time zone). Templates imported
        from FreshBooks arrive Paused: set one to Active after you turn it off in FreshBooks, so a
        client is never billed twice.
      </p>

      {/* All Recurring Templates Table */}
      <DataTable<RecurringProfileRow>
        title="All Recurring Templates"
        onQuickAdd={() => {
          setEditingTemplate(null);
          setShowModal(true);
        }}
        rows={rows}
        columns={columns}
        rowKey={(r) => r.sourceId}
        loading={templates.isLoading}
        onRowClick={(r) => {
          setEditingTemplate(r);
          setShowModal(true);
        }}
        searchPlaceholder="Search recurring templates"
        filterPredicate={(r, q) => {
          const raw = (r.rawJson ?? {}) as Raw;
          const cName = names.get(r.clientSourceId ?? "") ?? (raw.organization as string) ?? "";
          return [cName, r.sourceNumber, r.frequency, r.status, String(r.amount ?? "")].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(q.toLowerCase()),
          );
        }}
        emptyMessage="No recurring templates yet. Click + to create one."
        onEditRow={(r) => {
          setEditingTemplate(r);
          setShowModal(true);
        }}
        onDeleteRow={(r) => {
          if (!window.confirm(`Delete recurring template ${r.sourceNumber ?? r.sourceId}?`)) return;
          deleteTemplate.mutate(r.sourceId, {
            onSuccess: () => toast("Recurring template deleted", "success"),
            onError: (err) =>
              toast(err instanceof Error ? err.message : "Couldn't delete the template", "error"),
          });
        }}
        moreRowActions={[
          {
            label: "Generate Invoice Now",
            icon: <Play size={14} />,
            onClick: (r) => generateInvoiceNow(r),
          },
        ]}
      />

      {showModal && (
        <RecurringTemplateModal
          clients={clients.data ?? []}
          initial={editingTemplate}
          onClose={() => setShowModal(false)}
          onSave={(payload) =>
            run(async () => {
              if (editingTemplate) {
                await updateTemplate.mutateAsync({
                  sourceId: editingTemplate.sourceId,
                  body: payload,
                });
                toast("Recurring template updated", "success");
              } else {
                await createTemplate.mutateAsync(payload);
                toast("Recurring template created", "success");
              }
              setShowModal(false);
              qc.invalidateQueries({ queryKey: ["resources", "recurringProfiles"] });
            }, "Couldn't save the template").then(() => undefined)
          }
        />
      )}
    </>
  );
}

function RecurringTemplateModal({
  clients,
  initial,
  onClose,
  onSave,
}: {
  clients: ClientRow[];
  initial: RecurringProfileRow | null;
  onClose: () => void;
  onSave: (payload: Raw) => Promise<void>;
}) {
  const raw = (initial?.rawJson ?? {}) as Raw;
  const today = useToday();
  const [clientSourceId, setClientSourceId] = useState(initial?.clientSourceId ?? "");
  const [frequency, setFrequency] = useState(
    frequencyCode(initial?.frequency ?? (raw.frequency as string) ?? "m"),
  );
  const [sendEmail, setSendEmail] = useState(initial ? Boolean(initial.sendEmail) : true);
  const [includePdf, setIncludePdf] = useState(initial ? initial.includePdf !== false : true);
  const [autoBill, setAutoBill] = useState(Boolean(initial?.autoBill));
  const [totalOccurrences, setTotalOccurrences] = useState(
    initial?.totalOccurrences ? String(initial.totalOccurrences) : "",
  );
  const [dueOffsetDays, setDueOffsetDays] = useState(
    raw.due_offset_days != null ? String(raw.due_offset_days) : "30",
  );
  const [amount, setAmount] = useState(initial?.amount != null ? String(initial.amount) : "");
  const [currencyCode, setCurrencyCode] = useState(initial?.currencyCode ?? defaultCurrency());
  const [nextIssueDate, setNextIssueDate] = useState(
    (initial ? templateNextDate(initial) : null) ?? today,
  );
  const [description, setDescription] = useState((raw.description as string) ?? "");
  const [status, setStatus] = useState(initial?.status ?? "Active");

  const selectedClient = clients.find((c) => c.sourceId === clientSourceId);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 540 }}>
        <div className="modal-head">
          <h3>{initial ? "Edit Recurring Template" : "New Recurring Template"}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await onSave({
              clientSourceId,
              organization:
                selectedClient?.organization ||
                [selectedClient?.firstName, selectedClient?.lastName].filter(Boolean).join(" ") ||
                "—",
              frequency,
              amount: String(Number(amount || 0).toFixed(2)),
              currencyCode,
              createDate: initial?.createDate ?? today,
              nextDate: nextIssueDate,
              description,
              status,
              sendEmail,
              includePdf,
              autoBill,
              totalOccurrences: Number(totalOccurrences || 0),
              dueOffsetDays: Number(dueOffsetDays || 0),
              // New templates are numbered by the server.
              ...(initial?.sourceNumber ? { sourceNumber: initial.sourceNumber } : {}),
            });
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field full">
                <label>Client *</label>
                <select
                  className="select"
                  value={clientSourceId}
                  onChange={(e) => setClientSourceId(e.target.value)}
                  required
                >
                  <option value="">— Select Client —</option>
                  {clients.map((c) => (
                    <option key={c.sourceId} value={c.sourceId}>
                      {c.organization ||
                        [c.firstName, c.lastName].filter(Boolean).join(" ") ||
                        c.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Frequency</label>
                <select
                  className="select"
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value)}
                >
                  {RECURRING_FREQUENCIES.map((f) => (
                    <option key={f.code} value={f.code}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Next Issue Date</label>
                <input
                  type="date"
                  className="input"
                  value={nextIssueDate}
                  onChange={(e) => setNextIssueDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Amount</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.value}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field full">
                <label>Line Item Description</label>
                <input
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
              <div className="field full">
                <label>When an invoice is created</label>
                <div style={{ display: "grid", gap: 6, fontSize: 13.5 }}>
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="radio"
                      name="recurring-send"
                      checked={sendEmail}
                      onChange={() => setSendEmail(true)}
                    />
                    Email it to the client automatically
                  </label>
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="radio"
                      name="recurring-send"
                      checked={!sendEmail}
                      onChange={() => setSendEmail(false)}
                    />
                    Save it as a draft for me to review and send
                  </label>
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
                    <input
                      type="checkbox"
                      checked={includePdf}
                      onChange={(e) => setIncludePdf(e.target.checked)}
                      disabled={!sendEmail}
                    />
                    Attach the invoice PDF to the email
                  </label>
                </div>
              </div>
              <div className="field full">
                <label
                  style={{
                    display: "flex",
                    gap: 8,
                    alignItems: "center",
                    fontWeight: 400,
                    fontSize: 13.5,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={autoBill}
                    onChange={(e) => setAutoBill(e.target.checked)}
                  />
                  Charge the client's saved card automatically
                </label>
                <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
                  Each invoice is charged to the card as soon as it's created, then marked sent. If
                  the client has no saved card yet, or the charge doesn't go through, the invoice
                  keeps its pay link, and paying it online saves the card for next time.
                </div>
              </div>
              <div className="field">
                <label>Number of invoices</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="input"
                  placeholder="Until I stop it"
                  value={totalOccurrences}
                  onChange={(e) => setTotalOccurrences(e.target.value.replaceAll(/[^0-9]/g, ""))}
                />
              </div>
              <div className="field">
                <label>Payment due (days after issue)</label>
                <input
                  type="number"
                  min={0}
                  max={365}
                  step={1}
                  className="input"
                  value={dueOffsetDays}
                  onChange={(e) => setDueOffsetDays(e.target.value.replaceAll(/[^0-9]/g, ""))}
                />
              </div>
              <div className="field full">
                <label>Status</label>
                <select
                  className="select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                >
                  <option value="Active">Active</option>
                  <option value="Paused">Paused</option>
                  {/^completed$/i.test(status) ? <option value={status}>Completed</option> : null}
                </select>
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary">
              Save Recurring Template
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ============================================================================
 * RETAINERS PAGE (/retainers)
 * ========================================================================== */

interface RetainerRow {
  sourceId: string;
  clientSourceId?: string | null;
  status?: string | null;
  amount?: string | null;
  currencyCode?: string | null;
  startDate?: string | null;
  frequency?: string | null;
  nextIssueDate?: string | null;
  hoursBudget?: string | null;
  rateAmount?: string | null;
  description?: string | null;
  rawJson?: Raw | null;
  /** The period today falls in (else the latest), with the time drawn down in it. */
  currentPeriod?: RetainerPeriod | null;
  periods?: RetainerPeriod[];
}

/** One retainer period and its drawdown (src/server/repositories/retainer-usage.ts). */
interface RetainerPeriod {
  periodStart: string;
  periodEnd: string;
  lastDay: string;
  fee: string | null;
  hoursBudget: string | null;
  excessRate: string | null;
  currencyCode: string | null;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  excessInvoiceSourceId: string | null;
  excessInvoiceNumber: string | null;
  current: boolean;
  ended: boolean;
  canInvoiceExcess: boolean;
  timeEntryCount: number;
  usage: {
    includedHours: number | null;
    usedHours: number;
    remainingHours: number;
    excessHours: number;
    excessAmount: number;
  };
}

/** "6.5 of 10 hrs used" and what's left or over, for a period. */
function RetainerUsageCell({ period, currency }: { period: RetainerPeriod; currency: string }) {
  const u = period.usage;
  const included = u.includedHours;
  const pct = included && included > 0 ? Math.min(100, (u.usedHours / included) * 100) : 0;
  const over = u.excessHours > 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div className="cell-main">
        {included != null ? `${u.usedHours} of ${included} hrs used` : `${u.usedHours} hrs logged`}
      </div>
      {included != null && included > 0 && (
        <div
          aria-hidden
          style={{ height: 4, borderRadius: 2, background: "var(--line, #e5e7eb)", maxWidth: 160 }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              borderRadius: 2,
              background: over || pct >= 90 ? "var(--danger, #dc2626)" : "var(--accent, #2563eb)",
            }}
          />
        </div>
      )}
      <div className="cell-sub">
        {over
          ? `${u.excessHours} hrs excess${u.excessAmount > 0 ? ` (${moneyCode(u.excessAmount, currency)})` : ""}`
          : included != null
            ? `${u.remainingHours} hrs remaining`
            : ""}
      </div>
    </div>
  );
}

export function RetainersPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const retainers = useResourceList<RetainerRow>("retainers");
  const clients = useResourceList<ClientRow>("clients");
  const createRetainer = useCreateResource<RetainerRow>("retainers");
  const deleteRetainer = useDeleteResource("retainers");
  const run = useRunAction();

  const [showModal, setShowModal] = useState(false);
  const [usageFor, setUsageFor] = useState<string | null>(null);

  const names = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const rows = retainers.data ?? [];

  const columns: ListColumn<RetainerRow>[] = [
    {
      key: "client",
      header: "Client",
      width: "28%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">
              {names.get(r.clientSourceId ?? "") || (raw.organization as string) || "—"}
            </div>
            <div className="cell-sub">{r.description || (raw.description as string) || "—"}</div>
          </div>
        );
      },
    },
    {
      key: "schedule",
      header: "Schedule / Start Date",
      width: "24%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">{r.frequency || (raw.frequency as string) || "Monthly"}</div>
            <div className="cell-sub">
              Started {formatDate(r.startDate || (raw.startDate as string))}
              {r.nextIssueDate ? ` · Next invoice ${formatDate(r.nextIssueDate)}` : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "hours",
      header: "This Period / Excess Rate",
      width: "24%",
      render: (r: RetainerRow) => {
        const raw = (r.rawJson ?? {}) as Raw;
        if (r.currentPeriod)
          return (
            <RetainerUsageCell
              period={r.currentPeriod}
              currency={r.currencyCode ?? defaultCurrency()}
            />
          );
        const hrsIn = r.hoursBudget ?? raw.monthlyHours;
        const rateIn = r.rateAmount ?? raw.excessRate;
        const hrs = hrsIn != null && hrsIn !== "" ? Number(hrsIn) : null;
        const excessRate = rateIn != null && rateIn !== "" ? Number(rateIn) : null;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main">
              {hrs != null && Number.isFinite(hrs) ? `${hrs} hrs / period` : "—"}
            </div>
            <div className="cell-sub">
              {excessRate != null && Number.isFinite(excessRate)
                ? `Excess @ ${money(excessRate, r.currencyCode || undefined)}/hr`
                : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Retainer Fee / Status",
      width: "24%",
      num: true,
      render: (r: RetainerRow) => (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 700 }}>
            {moneyCode(
              r.amount ?? (r.rawJson as Raw)?.amount ?? 0,
              r.currencyCode ?? defaultCurrency(),
            )}
          </div>
          <div className="cell-sub">
            <StatusBadge status={r.status || "Active"} />
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/invoices" })}>
          <ArrowLeft size={15} /> Invoices
        </button>
      </div>

      <div className="page-head">
        <h1>Retainers</h1>
        <div className="actions">
          <button type="button" className="btn primary" onClick={() => setShowModal(true)}>
            New Retainer
          </button>
        </div>
      </div>

      {/* Guaranteed Income, Happier Clients Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-retainers"
        headline="Guaranteed Income, Happier Clients"
        columns={[
          {
            title: "Set Terms and Send Invoice",
            description: "Set retainer terms and a billing schedule to create a recurring invoice.",
            ctaLabel: "Let's Do It",
            illustration: "estimate-check",
            onCtaClick: () => setShowModal(true),
          },
          {
            title: "Track Time Against It",
            description:
              "Each period's invoice is created on schedule. Time logged for the client draws down the period's hours.",
            illustration: "timer-clock",
          },
        ]}
      />

      {/* Promo Comparison Cards */}
      <div className="grid cols-2 mb" style={{ gap: 16 }}>
        <div
          className="card pad"
          style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}
        >
          <div>
            <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>Record a Retainer</h3>
            <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
              Set the fee, billing schedule and included hours you agreed with your client. Each
              period is invoiced automatically, time logged for the client draws down its hours, and
              hours past them can be billed at the excess rate once the period ends. Unused hours
              don't roll over.
            </p>
          </div>
          <div>
            <button type="button" className="btn primary sm" onClick={() => setShowModal(true)}>
              Create a Retainer
            </button>
          </div>
        </div>
        <div
          className="card pad"
          style={{ display: "flex", flexDirection: "column", justifyContent: "space-between" }}
        >
          <div>
            <h3 style={{ margin: "0 0 6px", fontSize: 16 }}>Explore Recurring Invoices</h3>
            <p className="muted" style={{ margin: "0 0 14px", fontSize: 13 }}>
              Need to bill the same flat amount every month without tracking retainer hours? Set up
              a recurring invoice template instead.
            </p>
          </div>
          <div>
            <button
              type="button"
              className="btn sm"
              onClick={() => navigate({ to: "/recurring-templates" })}
            >
              Explore Recurring Invoices
            </button>
          </div>
        </div>
      </div>

      {/* All Retainers Table */}
      <DataTable<RetainerRow>
        title="All Retainers"
        onQuickAdd={() => setShowModal(true)}
        rows={rows}
        columns={columns}
        rowKey={(r) => r.sourceId}
        loading={retainers.isLoading}
        searchPlaceholder="Search retainers"
        filterPredicate={(r, q) => {
          const raw = (r.rawJson ?? {}) as Raw;
          const cName = names.get(r.clientSourceId ?? "") ?? (raw.organization as string) ?? "";
          return [cName, r.frequency, r.status, String(r.amount ?? "")].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(q.toLowerCase()),
          );
        }}
        emptyMessage="No retainers yet. Click + to create a retainer."
        onRowClick={(r) => setUsageFor(r.sourceId)}
        onDeleteRow={(r) => {
          if (!window.confirm("Delete this retainer?")) return;
          deleteRetainer.mutate(r.sourceId, {
            onSuccess: () => toast("Retainer deleted", "success"),
            onError: (err) =>
              toast(err instanceof Error ? err.message : "Couldn't delete the retainer", "error"),
          });
        }}
        moreRowActions={[
          {
            label: "View Usage",
            icon: <Calendar size={14} />,
            onClick: (r) => setUsageFor(r.sourceId),
          },
          {
            label: "Generate Retainer Invoice",
            icon: <Play size={14} />,
            onClick: (r) =>
              run(async () => {
                // The server bills the next period (fee, included hours, excess rate) and moves the
                // retainer on to the period after it.
                const call = (body: Record<string, unknown>) =>
                  postResourceAction<{
                    ok: boolean;
                    error?: string;
                    code?: string;
                    invoiceSourceId?: string;
                    nextIssueDate?: string;
                  }>("retainers", r.sourceId, "generate_invoice", body).catch((err) => {
                    if (err instanceof ApiError && err.body && typeof err.body === "object")
                      return err.body as {
                        ok: boolean;
                        error?: string;
                        code?: string;
                        invoiceSourceId?: string;
                        nextIssueDate?: string;
                      };
                    throw err;
                  });
                let res = await call({});
                if (!res.ok && res.code === "not_due") {
                  if (
                    !window.confirm(
                      `${res.error?.replace(/ Send early: true to invoice it now\.$/, "") ?? "This period was already invoiced."} Invoice the next period now?`,
                    )
                  )
                    return;
                  res = await call({ early: true });
                }
                if (!res.ok) throw new Error(res.error || "Couldn't generate the retainer invoice");
                qc.invalidateQueries({ queryKey: ["resources"] });
                toast(
                  `Retainer invoice generated${res.nextIssueDate ? `; next period starts ${formatDate(res.nextIssueDate)}` : ""}`,
                  "success",
                );
                const invId = res.invoiceSourceId;
                if (invId) {
                  navigate({
                    to: "/invoices/$invoiceId",
                    params: (p) => ({ ...p, invoiceId: invId }),
                  });
                }
              }, "Couldn't generate the retainer invoice"),
          },
        ]}
      />

      {usageFor && (
        <RetainerUsageModal
          sourceId={usageFor}
          clientName={(id) => names.get(id ?? "") ?? ""}
          onClose={() => setUsageFor(null)}
        />
      )}

      {showModal && (
        <NewRetainerModal
          clients={clients.data ?? []}
          onClose={() => setShowModal(false)}
          onSave={(payload) =>
            run(async () => {
              await createRetainer.mutateAsync(payload);
              setShowModal(false);
              qc.invalidateQueries({ queryKey: ["resources", "retainers"] });
              toast("Retainer created", "success");
            }, "Couldn't create the retainer").then(() => undefined)
          }
        />
      )}
    </>
  );
}

/** A retainer's periods: hours used, remaining and excess in each, and billing the excess. */
function RetainerUsageModal({
  sourceId,
  clientName,
  onClose,
}: {
  sourceId: string;
  clientName: (id: string | null | undefined) => string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useRunAction();
  const { data: detail, isLoading } = useResource<RetainerRow & { title?: string | null }>(
    "retainers",
    sourceId,
  );
  const data = detail?.data;
  const periods = data?.periods ?? [];
  const currency = data?.currencyCode ?? defaultCurrency();

  const invoiceExcess = (p: RetainerPeriod) =>
    run(async () => {
      const res = await postResourceAction<{
        ok: boolean;
        error?: string;
        invoiceSourceId?: string;
      }>("retainers", sourceId, "invoice_excess", { periodStart: p.periodStart });
      if (!res.ok) throw new Error(res.error || "Couldn't invoice the excess hours");
      qc.invalidateQueries({ queryKey: ["resources"] });
      qc.invalidateQueries({ queryKey: ["resource", "retainers", sourceId] });
      toast("Excess hours invoice created", "success");
      const invId = res.invoiceSourceId;
      if (invId)
        navigate({ to: "/invoices/$invoiceId", params: (q) => ({ ...q, invoiceId: invId }) });
    }, "Couldn't invoice the excess hours");

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 860 }}>
        <div className="modal-head">
          <h3>
            {data?.title || "Retainer"}
            {data?.clientSourceId ? ` for ${clientName(data.clientSourceId)}` : ""}
          </h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
            Time logged for this client draws down each period's included hours. Unused hours don't
            roll over. Hours past them are billed at the excess rate on a separate invoice once the
            period has ended.
          </p>
          {isLoading ? (
            <Loading />
          ) : periods.length === 0 ? (
            <p className="muted">
              No periods yet. The first one starts
              {data?.nextIssueDate
                ? ` on ${formatDate(data.nextIssueDate)}`
                : " when it's invoiced"}
              .
            </p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th>Invoice</th>
                  <th>Hours</th>
                  <th className="num">Excess</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {periods.map((p) => (
                  <tr key={p.periodStart}>
                    <td>
                      <div className="cell-main">
                        {formatDate(p.periodStart)} to {formatDate(p.lastDay)}
                      </div>
                      <div className="cell-sub">
                        {p.current ? "Current period" : p.ended ? "Ended" : "Upcoming"} ·{" "}
                        {p.timeEntryCount} time {p.timeEntryCount === 1 ? "entry" : "entries"}
                      </div>
                    </td>
                    <td>
                      {p.invoiceSourceId ? (
                        <Link
                          to="/invoices/$invoiceId"
                          params={{ invoiceId: p.invoiceSourceId }}
                          onClick={onClose}
                        >
                          {p.invoiceNumber || p.invoiceSourceId}
                        </Link>
                      ) : (
                        "—"
                      )}
                      <div className="cell-sub">
                        {moneyCode(p.fee ?? 0, p.currencyCode ?? currency)}
                      </div>
                    </td>
                    <td>
                      <RetainerUsageCell period={p} currency={p.currencyCode ?? currency} />
                    </td>
                    <td className="num">
                      {p.usage.excessAmount > 0
                        ? moneyCode(p.usage.excessAmount, p.currencyCode ?? currency)
                        : "—"}
                      {p.excessInvoiceSourceId && (
                        <div className="cell-sub">
                          <Link
                            to="/invoices/$invoiceId"
                            params={{ invoiceId: p.excessInvoiceSourceId }}
                            onClick={onClose}
                          >
                            Invoiced {p.excessInvoiceNumber || ""}
                          </Link>
                        </div>
                      )}
                    </td>
                    <td className="num">
                      {p.canInvoiceExcess && (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void invoiceExcess(p)}
                        >
                          Invoice Excess
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function NewRetainerModal({
  clients,
  onClose,
  onSave,
}: {
  clients: ClientRow[];
  onClose: () => void;
  onSave: (payload: Raw) => Promise<void>;
}) {
  const today = useToday();
  const [clientSourceId, setClientSourceId] = useState("");
  const [startDate, setStartDate] = useState(today);
  const [frequency, setFrequency] = useState("Monthly");
  const [monthlyHours, setMonthlyHours] = useState("");
  const [excessRate, setExcessRate] = useState("");
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency());
  const [description, setDescription] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [numberOfInvoices, setNumberOfInvoices] = useState("");

  const selectedClient = clients.find((c) => c.sourceId === clientSourceId);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520 }}>
        <div className="modal-head">
          <h3>New Retainer</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            await onSave({
              clientSourceId,
              organization:
                selectedClient?.organization ||
                [selectedClient?.firstName, selectedClient?.lastName].filter(Boolean).join(" ") ||
                "—",
              startDate,
              frequency,
              monthlyHours: monthlyHours ? Number(monthlyHours) : null,
              excessRate: excessRate ? Number(excessRate) : null,
              amount: String(Number(amount || 0).toFixed(2)),
              currencyCode,
              description,
              status: "Active",
              sendEmail,
              numberOfInvoices: numberOfInvoices ? Number(numberOfInvoices) : 0,
            });
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field full">
                <label>Client *</label>
                <select
                  className="select"
                  value={clientSourceId}
                  onChange={(e) => setClientSourceId(e.target.value)}
                  required
                >
                  <option value="">— Select Client —</option>
                  {clients.map((c) => (
                    <option key={c.sourceId} value={c.sourceId}>
                      {c.organization ||
                        [c.firstName, c.lastName].filter(Boolean).join(" ") ||
                        c.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Start Date</label>
                <input
                  type="date"
                  className="input"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Billing Frequency</label>
                <select
                  className="select"
                  value={frequency}
                  onChange={(e) => setFrequency(e.target.value)}
                >
                  <option value="Weekly">Weekly</option>
                  <option value="Monthly">Monthly</option>
                  <option value="Quarterly">Quarterly</option>
                  <option value="Yearly">Yearly</option>
                </select>
              </div>
              <div className="field">
                <label>Invoice Delivery</label>
                <select
                  className="select"
                  value={sendEmail ? "send" : "draft"}
                  onChange={(e) => setSendEmail(e.target.value === "send")}
                >
                  <option value="draft">Create drafts and send manually</option>
                  <option value="send">Send invoices automatically</option>
                </select>
              </div>
              <div className="field">
                <label>Number of Invoices</label>
                <input
                  type="number"
                  min={0}
                  className="input"
                  placeholder="Infinite"
                  value={numberOfInvoices}
                  onChange={(e) => setNumberOfInvoices(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Included Hours per Period</label>
                <input
                  type="number"
                  className="input"
                  value={monthlyHours}
                  onChange={(e) => setMonthlyHours(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Excess Hourly Rate</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={excessRate}
                  onChange={(e) => setExcessRate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Retainer Fee Amount</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.value}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field full">
                <label>Description / Terms</label>
                <input
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary">
              Save Retainer
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
