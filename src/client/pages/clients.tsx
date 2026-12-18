import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Archive,
  ChevronLeft,
  Clock,
  DollarSign,
  Download,
  Edit2,
  Eye,
  Feather,
  FileSpreadsheet,
  KeyRound,
  FileText,
  Mail,
  MapPin,
  Phone,
  PieChart,
  Plus,
  Printer,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  apiGet,
  apiSend,
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { Dropdown, Loading, PageHeader, StatusBadge } from "../components/ui";
import {
  AmountStatusCell,
  FolderSubTabs,
  ListTable as DataTable,
  OnboardingBanner,
  PaperDocumentSheet,
  RecentCardsSection,
  RecentClientCard,
  SegmentedPillSwitch,
  SendEmailModal,
  StackedCell,
} from "../components/kit";
import type { ListColumn, PaperDocumentData } from "../components/kit";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { ClientCreditBar, ClientCreditsPanel } from "./client-credits";
import { SavedCardBar } from "./saved-card";
import { MergeClientsModal, PortalTeamPanel, useCanMergeClients } from "./client-merge";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { emailGreetingName, errorMessage } from "../lib/api";
import {
  defaultCurrency,
  defaultCurrency as defaultCurrencyFn,
  defaultLocale,
  formatDate,
  formatDateShort,
  formatDuration,
  fullName,
  money,
  moneyCompact,
} from "../lib/format";
import { useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import {
  currencyOptions,
  memberDisplayName,
  safeExternalUrl,
  useBaseCurrency,
  useCurrentUser,
  useUserNameMap,
} from "./ops/shared";
import {
  computeClientBalances,
  invoiceIsDraft,
  invoiceIsOverdue,
  invoiceIsPaid,
  invoiceOutstandingCents,
  sumCents,
} from "./ops/clients";
import type { ClientBalances } from "./ops/clients";

type CurrencyCode = string;

/** All clients including archived (server vis_state 2) and deleted (1). Shares the resources cache key. */
function useAllClients() {
  return useQuery({
    queryKey: ["resources", "clients", "__all"],
    queryFn: () =>
      apiGet<{ data: ClientRow[] }>("/api/resources/clients?visibilityState=all").then(
        (r) => r.data,
      ),
  });
}

/** Server uses FreshBooks vis_state (0 active, 1 deleted, 2 archived); the table uses 1 archived, 2 deleted. */
function tableVisibility(c: ClientRow): number {
  const v = Number(c.visibilityState ?? 0);
  if (v === 2) return 1;
  if (v === 1) return 2;
  return 0;
}

/** Format a per-currency cents map, e.g. "$1,200.00 + €40.00". */
function formatCurrencyCents(m: Map<string, number> | undefined, fallbackCurrency: string): string {
  const entries = Array.from(m?.entries() ?? []).filter(([, c]) => c !== 0);
  if (entries.length === 0) return money(0, fallbackCurrency);
  return entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cur, cents]) => money(fromMinor(cents), cur))
    .join(" + ");
}

function clientDisplayName(c: ClientRow): string {
  const org = (c.organization ?? "").trim();
  const person = fullName(c.firstName, c.lastName);
  return org || person || c.email || c.sourceId;
}

function clientContactDisplay(c: ClientRow): string {
  const person = fullName(c.firstName, c.lastName);
  const org = (c.organization ?? "").trim();
  if (person) return person;
  if (org) return org;
  return c.email ?? "";
}

function clientCurrency(c: ClientRow): string {
  const raw = (c.rawJson ?? {}) as Raw;
  return (c.currencyCode || (raw.currency_code as string) || defaultCurrency()).toUpperCase();
}

function clientNote(c: ClientRow): string {
  const raw = (c.rawJson ?? {}) as Raw;
  return String((c as unknown as { note?: string }).note ?? raw.note ?? "").trim();
}

function moneyWhole(value: number, currency?: string): string {
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency: currency || defaultCurrency(),
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return `${Math.round(value).toLocaleString(defaultLocale() || undefined)} ${currency ?? ""}`.trim();
  }
}

/* ============================================================================
   1. CLIENTS LIST PAGE (/clients)
   ============================================================================ */

type SentEmailItem = {
  id: string;
  clientSourceId: string | null;
  clientName: string;
  toEmail: string;
  subject: string;
  type: "Invoice" | "Estimate" | "Reminder" | "Statement";
  sentDate: string;
  status: "Sent" | "Viewed";
  body: string;
  documentId?: string;
  previewUrl?: string | null;
  attachmentFilename?: string | null;
};

export function ClientsPage() {
  const navigate = useNavigate();
  const toast = useToast();

  const { data: clientsData, isLoading } = useAllClients();
  const invoicesQuery = useResourceList<InvoiceRow>("invoices");
  const sentEmailsQuery = useResourceList<GenericRow>("sentEmails");
  const creditNotesQuery = useResourceList<GenericRow>("creditNotes");
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  const createClient = useCreateResource("clients");
  const updateClient = useUpdateResource("clients");
  const deleteClient = useDeleteResource("clients");
  // Employees see the clients they work with, read-only.
  const canAddClient = useCanRequest()("POST", "/api/resources/clients");
  const canMerge = useCanMergeClients();
  const [mergePair, setMergePair] = useState<[string, string] | null>(null);

  const [tab, setTab] = useState<"clients" | "emails">("clients");
  const [kpiCurrencyChoice, setKpiCurrency] = useState<CurrencyCode>("");
  const kpiCurrency = kpiCurrencyChoice || baseCurrency;

  // Independent Advanced Search Filter States
  const [advCompany, setAdvCompany] = useState("");
  const [advContact, setAdvContact] = useState("");
  const [advEmail, setAdvEmail] = useState("");
  const [advCurrency, setAdvCurrency] = useState("");
  const [advBalanceStatus, setAdvBalanceStatus] = useState("");

  // Applied Advanced Search Filter States
  const [appliedAdv, setAppliedAdv] = useState<{
    company: string;
    contact: string;
    email: string;
    currency: string;
    balanceStatus: string;
  }>({
    company: "",
    contact: "",
    email: "",
    currency: "",
    balanceStatus: "",
  });

  // Modals
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [statementClient, setStatementClient] = useState<ClientRow | null>(null);
  const [previewEmail, setPreviewEmail] = useState<SentEmailItem | null>(null);

  const allClients = useMemo(() => clientsData ?? [], [clientsData]);
  const activeClients = useMemo(
    () => allClients.filter((c) => tableVisibility(c) === 0),
    [allClients],
  );
  const clientMap = useMemo(() => clientNameMap(allClients), [allClients]);

  // Balances computed from this app's own invoices and credit notes, per currency.
  const balances = useMemo(() => {
    const byId = new Map(allClients.map((c) => [c.sourceId, c]));
    return computeClientBalances(
      invoicesQuery.data ?? [],
      creditNotesQuery.data ?? [],
      today,
      (cid) => {
        const c = byId.get(cid);
        return c ? clientCurrency(c) : baseCurrency;
      },
    );
  }, [allClients, invoicesQuery.data, creditNotesQuery.data, today, baseCurrency]);
  const bal = (c: ClientRow): ClientBalances | undefined => balances.get(c.sourceId);
  const hasAny = (m: Map<string, number> | undefined) => sumCents(m) > 0;

  const kpiCurrencies = useMemo(() => {
    const present: string[] = [];
    for (const b of balances.values()) {
      for (const m of [b.outstanding, b.overdue, b.draft])
        for (const k of m.keys()) present.push(k);
    }
    return currencyOptions(baseCurrency, ...present).filter(
      (c) => c === baseCurrency || present.includes(c),
    );
  }, [balances, baseCurrency]);

  // Currency-scoped KPI totals (never mixing currencies)
  const kpiTotals = useMemo(() => {
    let overdue = 0;
    let outstanding = 0;
    let draft = 0;
    for (const b of balances.values()) {
      overdue += sumCents(b.overdue, kpiCurrency);
      outstanding += sumCents(b.outstanding, kpiCurrency);
      draft += sumCents(b.draft, kpiCurrency);
    }
    return {
      overdue: fromMinor(overdue),
      outstanding: fromMinor(outstanding),
      draft: fromMinor(draft),
    };
  }, [balances, kpiCurrency]);

  // Recently active clients
  const recentClients = useMemo(() => {
    const sorted = [...activeClients].sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    );
    return sorted.slice(0, 4);
  }, [activeClients]);

  // Pre-filter rows by our independent Advanced Search fields
  const advFilteredClients = useMemo(() => {
    return allClients.filter((c) => {
      if (appliedAdv.company) {
        const q = appliedAdv.company.toLowerCase();
        const org = (c.organization || clientDisplayName(c)).toLowerCase();
        if (!org.includes(q)) return false;
      }
      if (appliedAdv.contact) {
        const q = appliedAdv.contact.toLowerCase();
        const contact = fullName(c.firstName, c.lastName).toLowerCase();
        if (!contact.includes(q) && !clientDisplayName(c).toLowerCase().includes(q)) return false;
      }
      if (appliedAdv.email) {
        const q = appliedAdv.email.toLowerCase();
        if (!(c.email ?? "").toLowerCase().includes(q)) return false;
      }
      if (appliedAdv.currency) {
        if (clientCurrency(c) !== appliedAdv.currency.toUpperCase()) return false;
      }
      if (appliedAdv.balanceStatus) {
        const status = appliedAdv.balanceStatus;
        const b = bal(c);
        if (status === "overdue" && !hasAny(b?.overdue)) return false;
        if (status === "outstanding" && !hasAny(b?.outstanding)) return false;
        if (status === "draft" && !hasAny(b?.draft)) return false;
        if (status === "credit" && !hasAny(b?.credit)) return false;
        if (status === "zero" && hasAny(b?.outstanding)) return false;
      }
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allClients, appliedAdv, balances]);

  // Sent Emails: only emails that were actually recorded as sent.
  const sentEmails = useMemo<SentEmailItem[]>(() => {
    const list: SentEmailItem[] = [];
    for (const row of sentEmailsQuery.data ?? []) {
      const raw = (row.rawJson ?? {}) as Raw;
      const rec = row as unknown as Record<string, unknown>;
      const cid = row.clientSourceId ?? (raw.clientSourceId as string | null) ?? null;
      const cName = (cid && clientMap.get(cid)) || (raw.clientName as string) || "—";
      const previewUrl = safeExternalUrl(rec.previewUrl ?? raw.preview_url);
      const rawType = String(rec.type ?? raw.type ?? "").toLowerCase();
      const type: SentEmailItem["type"] = rawType.includes("estimate")
        ? "Estimate"
        : rawType.includes("remind")
          ? "Reminder"
          : rawType.includes("statement")
            ? "Statement"
            : "Invoice";
      list.push({
        id: row.sourceId,
        clientSourceId: cid,
        clientName: cName,
        toEmail: String(rec.toEmail ?? raw.to_email ?? raw.toEmail ?? raw.to ?? "") || "—",
        subject: String(rec.subject ?? raw.subject ?? row.title ?? "") || "(no subject)",
        type,
        sentDate: String(
          row.issueDate ??
            (rec.sentAt as string) ??
            (raw.sent_at as string) ??
            (raw.sentAt as string) ??
            row.updatedAt ??
            "",
        ),
        status: row.status?.toLowerCase() === "viewed" ? "Viewed" : "Sent",
        body: String(rec.body ?? raw.body ?? raw.message ?? ""),
        previewUrl,
        attachmentFilename: (raw.attachment_filename as string | undefined) ?? null,
      });
    }
    return list.sort((a, b) => b.sentDate.localeCompare(a.sentDate));
  }, [sentEmailsQuery.data, clientMap]);

  const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const handleArchiveRow = async (c: ClientRow) => {
    try {
      await updateClient.mutateAsync({ sourceId: c.sourceId, body: { visibilityState: 2 } });
      toast(`Archived ${clientDisplayName(c)}`, "success");
    } catch (err) {
      toast(`Could not archive ${clientDisplayName(c)}: ${errMsg(err)}`, "error");
    }
  };

  const handleRestoreRow = async (c: ClientRow) => {
    if (tableVisibility(c) === 0) return;
    try {
      await updateClient.mutateAsync({ sourceId: c.sourceId, body: { visibilityState: 0 } });
      toast(`Restored ${clientDisplayName(c)}`, "success");
    } catch (err) {
      toast(`Could not restore ${clientDisplayName(c)}: ${errMsg(err)}`, "error");
    }
  };

  const invoiceCountFor = (c: ClientRow) =>
    (invoicesQuery.data ?? []).filter(
      (i) => i.clientSourceId === c.sourceId && (i.visibilityState ?? 0) === 0,
    ).length;

  const deleteClients = async (rows: ClientRow[]) => {
    if (rows.length === 0) return;
    const withInvoices = rows.filter((c) => invoiceCountFor(c) > 0);
    const label = rows.length === 1 ? clientDisplayName(rows[0]) : `${rows.length} clients`;
    const warning =
      withInvoices.length > 0
        ? `\n\n${withInvoices.length === 1 && rows.length === 1 ? "This client has" : `${withInvoices.length} of these clients have`} invoices. The invoices are kept, but the client will be hidden. Consider archiving instead.`
        : "";
    if (!window.confirm(`Delete ${label}?${warning}`)) return;
    let failed = 0;
    for (const c of rows) {
      try {
        await deleteClient.mutateAsync(c.sourceId);
      } catch {
        failed++;
      }
    }
    if (failed) toast(`${failed} of ${rows.length} clients could not be deleted`, "error");
    else toast(`Deleted ${label}`, "success");
  };

  const columns: ListColumn<ClientRow>[] = [
    {
      key: "name",
      header: "Client Name",
      subHeader: "Primary Contact",
      sortable: true,
      sortValue: (c) => clientDisplayName(c).toLowerCase(),
      render: (c) => (
        <StackedCell primary={clientDisplayName(c)} secondary={clientContactDisplay(c)} />
      ),
    },
    {
      key: "note",
      header: "Internal Note",
      sortable: true,
      sortValue: (c) => clientNote(c).toLowerCase(),
      render: (c) => {
        const note = clientNote(c);
        return note ? (
          <span style={{ color: "var(--text-muted)", fontSize: 13 }}>{note}</span>
        ) : null;
      },
    },
    {
      key: "credit",
      header: "Credit",
      num: true,
      sortable: true,
      sortValue: (c) => sumCents(bal(c)?.credit),
      render: (c) => {
        const credit = bal(c)?.credit;
        if (!hasAny(credit)) return null;
        return (
          <span style={{ fontWeight: 500, color: "var(--ui-navy)" }}>
            {formatCurrencyCents(credit, clientCurrency(c))}
          </span>
        );
      },
    },
    {
      key: "outstanding",
      header: "Total Outstanding",
      num: true,
      sortable: true,
      sortValue: (c) => sumCents(bal(c)?.outstanding),
      render: (c) => {
        const out = bal(c)?.outstanding;
        return (
          <span
            style={{
              fontWeight: hasAny(out) ? 600 : 400,
              color: "var(--ui-navy)",
            }}
          >
            {formatCurrencyCents(out, clientCurrency(c))}
          </span>
        );
      },
    },
  ];

  const emailColumns: ListColumn<SentEmailItem>[] = [
    {
      key: "to",
      header: "To / Client",
      sortable: true,
      sortValue: (e) => e.clientName.toLowerCase(),
      render: (e) => <StackedCell primary={e.clientName} secondary={e.toEmail} />,
    },
    {
      key: "subject",
      header: "Subject",
      sortable: true,
      sortValue: (e) => e.subject.toLowerCase(),
      render: (e) => <span style={{ fontWeight: 500, color: "var(--ui-navy)" }}>{e.subject}</span>,
    },
    {
      key: "type",
      header: "Type",
      sortable: true,
      sortValue: (e) => e.type,
      render: (e) => (
        <span className="badge blue" style={{ minWidth: 72 }}>
          {e.type}
        </span>
      ),
    },
    {
      key: "date",
      header: "Sent Date",
      sortable: true,
      sortValue: (e) => e.sentDate,
      render: (e) => formatDateShort(e.sentDate),
    },
    {
      key: "status",
      header: "Status",
      num: true,
      sortable: true,
      sortValue: (e) => e.status,
      render: (e) => (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <StatusBadge status={e.status} />
          {e.previewUrl && (
            <a
              href={e.previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(ev) => ev.stopPropagation()}
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                color: "var(--accent)",
                textDecoration: "none",
                background: "var(--accent-soft)",
                padding: "2px 8px",
                borderRadius: 999,
              }}
              title="Open the delivered message preview"
            >
              Preview ↗
            </a>
          )}
        </div>
      ),
    },
  ];

  const activeAdvCount = Object.values(appliedAdv).filter(Boolean).length;

  return (
    <>
      <PageHeader
        title="Clients"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => setImportModalOpen(true)}>
                <Upload size={16} /> Import Clients
              </button>
              <button
                type="button"
                onClick={() => {
                  exportCsv(
                    "clients",
                    activeClients.map((c) => ({
                      organization: c.organization ?? "",
                      firstName: c.firstName ?? "",
                      lastName: c.lastName ?? "",
                      email: c.email ?? "",
                      phone: c.phone ?? "",
                      currency: clientCurrency(c),
                      credit: fromMinor(sumCents(bal(c)?.credit, clientCurrency(c))),
                      outstanding: fromMinor(sumCents(bal(c)?.outstanding, clientCurrency(c))),
                    })),
                  );
                  toast("Exported clients to CSV", "success");
                }}
              >
                <Download size={16} /> Export Clients
              </button>
            </Dropdown>
            {canAddClient && (
              <Link to="/clients/new" className="btn primary">
                New Client
              </Link>
            )}
          </>
        }
      />

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="clients-page-v2"
        headline="Make Billing a Breeze with Client Info at Your Fingertips"
        columns={[
          {
            illustration: "client-magic",
            title: "Send Invoices and Estimates",
            description:
              "It All Starts with Clients — Get yourself up and running with organized clients.",
            ctaLabel: "New Client",
            onCtaClick: () => navigate({ to: "/clients/new" }),
          },
          {
            illustration: "client-revenue",
            title: "Track Client Advances and Credits",
            description:
              "Outstanding Client Revenue — Know exactly where your client stands with any outstanding invoices.",
            ctaLabel: "Show Outstanding",
            onCtaClick: () => {
              setAppliedAdv((prev) => ({ ...prev, balanceStatus: "outstanding" }));
            },
          },
          {
            illustration: "client-import",
            title: "Import Your Clients",
            description:
              "Have Lots of Clients? Automatically import your clients from a .csv file.",
            ctaLabel: "Import now",
            onCtaClick: () => setImportModalOpen(true),
          },
        ]}
      />

      {tab === "clients" && (
        <>
          {/* 3-Column Clickable KPI Strip with Working Currency Selector */}
          <div style={{ marginBottom: 22 }}>
            <div className="summary-links" style={{ paddingBottom: 10 }}>
              <button
                type="button"
                className="sl link"
                style={{ border: 0, background: "transparent" }}
                onClick={() =>
                  setAppliedAdv((prev) => ({
                    ...prev,
                    currency: kpiCurrency,
                    balanceStatus: prev.balanceStatus === "overdue" ? "" : "overdue",
                  }))
                }
                title={`Filter overdue clients in ${kpiCurrency} (${money(kpiTotals.overdue, kpiCurrency)})`}
              >
                <span className="amt">
                  {moneyWhole(kpiTotals.overdue, kpiCurrency)}
                  <span className="cur-sub">{kpiCurrency}</span>
                </span>
                <span className="cap">overdue</span>
              </button>

              <button
                type="button"
                className="sl link"
                style={{ border: 0, background: "transparent" }}
                onClick={() =>
                  setAppliedAdv((prev) => ({
                    ...prev,
                    currency: kpiCurrency,
                    balanceStatus: prev.balanceStatus === "outstanding" ? "" : "outstanding",
                  }))
                }
                title={`Filter total outstanding clients in ${kpiCurrency} (${money(kpiTotals.outstanding, kpiCurrency)})`}
              >
                <span className="amt">
                  {moneyWhole(kpiTotals.outstanding, kpiCurrency)}
                  <span className="cur-sub">{kpiCurrency}</span>
                </span>
                <span className="cap">total outstanding</span>
              </button>

              <button
                type="button"
                className="sl link"
                style={{ border: 0, background: "transparent" }}
                onClick={() =>
                  setAppliedAdv((prev) => ({
                    ...prev,
                    currency: kpiCurrency,
                    balanceStatus: prev.balanceStatus === "draft" ? "" : "draft",
                  }))
                }
                title={`Filter draft balances in ${kpiCurrency}`}
              >
                <span className="amt">
                  {moneyWhole(kpiTotals.draft, kpiCurrency)}
                  <span className="cur-sub">{kpiCurrency}</span>
                </span>
                <span className="cap">in draft</span>
              </button>
            </div>

            {/* Currency Selector Pill ("in USD ▾") */}
            <div
              style={{ display: "flex", justifyContent: "center", alignItems: "center", gap: 6 }}
            >
              <span style={{ fontSize: 12.5, color: "var(--text-muted)" }}>Totals shown</span>
              <select
                aria-label="KPI Totals Currency"
                value={kpiCurrency}
                onChange={(e) => setKpiCurrency(e.target.value as CurrencyCode)}
                style={{
                  border: "1px solid var(--border-strong)",
                  borderRadius: 6,
                  background: "#fff",
                  color: "var(--accent)",
                  fontWeight: 700,
                  fontSize: 12.5,
                  padding: "3px 8px",
                  cursor: "pointer",
                }}
              >
                {kpiCurrencies.map((cur) => (
                  <option key={cur} value={cur}>
                    in {cur}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 4 Recently Active Portrait Cards */}
          {recentClients.length > 0 && (
            <RecentCardsSection title="Recently Active" storageKey="clients" allowHide>
              {recentClients.map((c, idx) => {
                const raw = (c.rawJson ?? {}) as Raw;
                const person = fullName(c.firstName, c.lastName);
                const org = (c.organization ?? "").trim();
                const topTitle = person || org || c.email || c.sourceId;
                const subOrg = person && org ? org : undefined;
                return (
                  <RecentClientCard
                    key={c.sourceId}
                    index={idx}
                    organization={topTitle}
                    contactName={subOrg}
                    email={c.email}
                    phone={c.phone}
                    country={(raw.p_country as string) || undefined}
                    onClick={() =>
                      navigate({
                        to: "/clients/$clientId",
                        params: (p) => ({ ...p, clientId: c.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}
        </>
      )}

      {/* FolderSubTabs: Clients | Sent Emails */}
      <FolderSubTabs
        tabs={[
          { value: "clients", label: "Clients" },
          { value: "emails", label: "Sent Emails", count: sentEmails.length },
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === "emails" ? (
        <DataTable<SentEmailItem>
          title="Sent Emails"
          rows={sentEmails}
          columns={emailColumns}
          rowKey={(e) => e.id}
          searchPlaceholder="Search sent emails..."
          selectable={false}
          showArchivedToggle={false}
          onRowClick={(e) => setPreviewEmail(e)}
          moreRowActions={[
            {
              label: "Preview Email",
              icon: <Eye size={14} />,
              onClick: (e) => setPreviewEmail(e),
            },
          ]}
          emptyMessage="No sent emails found."
        />
      ) : (
        <>
          {/* Active Advanced Search Filter Pills */}
          {activeAdvCount > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                marginBottom: 10,
              }}
            >
              <span style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
                Active Filters:
              </span>
              {Object.entries(appliedAdv).map(([k, v]) => {
                if (!v) return null;
                return (
                  <span
                    key={k}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "var(--accent-soft)",
                      color: "var(--accent)",
                      border: "1px solid #9ec5fe",
                      borderRadius: 999,
                      padding: "3px 10px",
                      fontSize: 12.5,
                      fontWeight: 600,
                    }}
                  >
                    {k}: {v}
                    <button
                      type="button"
                      style={{
                        border: 0,
                        background: "transparent",
                        cursor: "pointer",
                        padding: 0,
                        color: "inherit",
                        display: "grid",
                      }}
                      onClick={() => {
                        setAppliedAdv((prev) => ({ ...prev, [k]: "" }));
                        if (k === "company") setAdvCompany("");
                        if (k === "contact") setAdvContact("");
                        if (k === "email") setAdvEmail("");
                        if (k === "currency") setAdvCurrency("");
                        if (k === "balanceStatus") setAdvBalanceStatus("");
                      }}
                    >
                      <X size={13} />
                    </button>
                  </span>
                );
              })}
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => {
                  setAdvCompany("");
                  setAdvContact("");
                  setAdvEmail("");
                  setAdvCurrency("");
                  setAdvBalanceStatus("");
                  setAppliedAdv({
                    company: "",
                    contact: "",
                    email: "",
                    currency: "",
                    balanceStatus: "",
                  });
                }}
              >
                Clear All
              </button>
            </div>
          )}

          <DataTable<ClientRow>
            title="All Clients"
            rows={advFilteredClients}
            columns={columns}
            rowKey={(c) => c.sourceId}
            loading={isLoading}
            onQuickAdd={canAddClient ? () => navigate({ to: "/clients/new" }) : undefined}
            quickAddTitle="New Client"
            searchPlaceholder="Search"
            resourceLabel="Clients"
            getVisibilityState={tableVisibility}
            onRowClick={(c) =>
              navigate({
                to: "/clients/$clientId",
                params: (p) => ({ ...p, clientId: c.sourceId }),
              })
            }
            onEditRow={(c) =>
              navigate({
                to: "/clients/$clientId/edit",
                params: (p) => ({ ...p, clientId: c.sourceId }),
              })
            }
            onArchiveRow={handleArchiveRow}
            onBulkArchive={(rows) => {
              void (async () => {
                for (const c of rows) await handleArchiveRow(c);
              })();
            }}
            onDeleteRow={(c) => void deleteClients([c])}
            onBulkDelete={(rows) => void deleteClients(rows)}
            moreRowActions={[
              {
                label: "Invoice",
                icon: <FileText size={14} />,
                onClick: (c) =>
                  navigate({
                    to: "/invoices/new",
                    search: { clientId: c.sourceId } as never,
                  }),
              },
              {
                label: "Generate Statement",
                icon: <FileSpreadsheet size={14} />,
                onClick: (c) => setStatementClient(c),
              },
              {
                label: "Restore",
                icon: <RotateCcw size={14} />,
                isVisible: (c) => tableVisibility(c) !== 0,
                onClick: (c) => void handleRestoreRow(c),
              },
            ]}
            bulkActions={[
              {
                label: "Restore",
                icon: <RotateCcw size={13} />,
                onClick: async (rows, clear) => {
                  const toRestore = rows.filter((c) => tableVisibility(c) !== 0);
                  if (toRestore.length === 0) {
                    toast("Only archived or deleted clients can be restored");
                  }
                  for (const c of toRestore) await handleRestoreRow(c);
                  clear();
                },
              },
              {
                label: "Generate Statement",
                icon: <FileSpreadsheet size={13} />,
                onClick: (rows, clear) => {
                  if (rows[0]) setStatementClient(rows[0]);
                  clear();
                },
              },
              ...(canMerge
                ? [
                    {
                      label: "Merge",
                      icon: <Users size={13} />,
                      onClick: (rows: ClientRow[], clear: () => void) => {
                        if (rows.length !== 2) {
                          toast("Select the two clients to merge");
                          return;
                        }
                        setMergePair([rows[0].sourceId, rows[1].sourceId]);
                        clear();
                      },
                    },
                  ]
                : []),
            ]}
            advancedSearchContent={
              <div>
                <div className="adv-grid">
                  <div className="field">
                    <label>Company name</label>
                    <input
                      className="input"
                      placeholder="e.g. Acme Inc."
                      value={advCompany}
                      onChange={(e) => setAdvCompany(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Contact name</label>
                    <input
                      className="input"
                      placeholder="e.g. Jane Doe"
                      value={advContact}
                      onChange={(e) => setAdvContact(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Contact email</label>
                    <input
                      className="input"
                      placeholder="e.g. ap@example.com"
                      value={advEmail}
                      onChange={(e) => setAdvEmail(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>Currency</label>
                    <select
                      className="select"
                      value={advCurrency}
                      onChange={(e) => setAdvCurrency(e.target.value)}
                    >
                      <option value="">All Currencies</option>
                      {currencyOptions(baseCurrency, ...allClients.map(clientCurrency)).map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Balance Status</label>
                    <select
                      className="select"
                      value={advBalanceStatus}
                      onChange={(e) => setAdvBalanceStatus(e.target.value)}
                    >
                      <option value="">All Balances</option>
                      <option value="overdue">Overdue</option>
                      <option value="outstanding">Total Outstanding</option>
                      <option value="draft">In Draft</option>
                      <option value="credit">Has Available Credit</option>
                      <option value="zero">Zero Balance</option>
                    </select>
                  </div>
                </div>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: 8,
                    marginTop: 14,
                  }}
                >
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setAdvCompany("");
                      setAdvContact("");
                      setAdvEmail("");
                      setAdvCurrency("");
                      setAdvBalanceStatus("");
                      setAppliedAdv({
                        company: "",
                        contact: "",
                        email: "",
                        currency: "",
                        balanceStatus: "",
                      });
                    }}
                  >
                    Reset all
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    onClick={() => {
                      setAppliedAdv({
                        company: advCompany.trim(),
                        contact: advContact.trim(),
                        email: advEmail.trim(),
                        currency: advCurrency,
                        balanceStatus: advBalanceStatus,
                      });
                    }}
                  >
                    Apply
                  </button>
                </div>
              </div>
            }
          />
        </>
      )}

      {/* Import Clients CSV Modal */}
      {importModalOpen && (
        <ImportClientsModal
          existingClients={allClients}
          onClose={() => setImportModalOpen(false)}
          onImportClient={async (payload) => {
            await createClient.mutateAsync(payload);
          }}
        />
      )}

      {mergePair && (
        <MergeClientsModal
          clients={allClients}
          keepId={mergePair[0]}
          duplicateId={mergePair[1]}
          onClose={() => setMergePair(null)}
          onMerged={(kept) => {
            setMergePair(null);
            navigate({ to: "/clients/$clientId", params: { clientId: kept } });
          }}
        />
      )}

      {/* Client Statement Modal */}
      {statementClient && (
        <ClientStatementModal
          client={statementClient}
          invoices={(invoicesQuery.data ?? []).filter(
            (i) => i.clientSourceId === statementClient.sourceId,
          )}
          onClose={() => setStatementClient(null)}
        />
      )}

      {/* Sent Email Preview Modal */}
      {previewEmail && (
        <div
          className="modal-overlay"
          onMouseDown={(e) => e.target === e.currentTarget && setPreviewEmail(null)}
        >
          <div className="modal" style={{ width: 580 }}>
            <div className="modal-head">
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                <Mail size={18} style={{ color: "var(--accent)" }} />
                <h3>Email Preview</h3>
              </div>
              <button
                type="button"
                className="icon-x"
                onClick={() => setPreviewEmail(null)}
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: "12px 16px",
                  fontSize: 13,
                  display: "grid",
                  gridTemplateColumns: "90px 1fr",
                  rowGap: 6,
                }}
              >
                <strong style={{ color: "var(--text-muted)" }}>Client:</strong>
                <span>{previewEmail.clientName}</span>
                <strong style={{ color: "var(--text-muted)" }}>To:</strong>
                <span>{previewEmail.toEmail}</span>
                <strong style={{ color: "var(--text-muted)" }}>Subject:</strong>
                <span style={{ fontWeight: 600 }}>{previewEmail.subject}</span>
                <strong style={{ color: "var(--text-muted)" }}>Sent Date:</strong>
                <span>{formatDate(previewEmail.sentDate)}</span>
                <strong style={{ color: "var(--text-muted)" }}>Status:</strong>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <StatusBadge status={previewEmail.status} />
                  {previewEmail.attachmentFilename && (
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      📎 {previewEmail.attachmentFilename}
                    </span>
                  )}
                </span>
              </div>

              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: 18,
                  background: "#fff",
                  whiteSpace: "pre-line",
                  fontSize: 13.5,
                  lineHeight: 1.6,
                  color: "var(--text)",
                }}
              >
                {previewEmail.body || <span className="muted">No message body was recorded.</span>}
              </div>
            </div>
            <div className="modal-foot">
              {previewEmail.previewUrl && (
                <a
                  href={previewEmail.previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                  style={{
                    color: "var(--accent)",
                    borderColor: "#93c5fd",
                    background: "#eff6ff",
                    fontWeight: 700,
                    textDecoration: "none",
                  }}
                >
                  Open preview ↗
                </a>
              )}
              {previewEmail.clientSourceId && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const cid = previewEmail.clientSourceId!;
                    setPreviewEmail(null);
                    navigate({
                      to: "/clients/$clientId",
                      params: (p) => ({ ...p, clientId: cid }),
                    });
                  }}
                >
                  View Client
                </button>
              )}
              <button type="button" className="btn primary" onClick={() => setPreviewEmail(null)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/* ============================================================================
   2. CLIENT DETAIL PAGE (/clients/$clientId)
   ============================================================================ */

/** A recurring template row (recurring_profiles columns the client's tab shows). */
type TemplateRow = GenericRow & {
  description?: string | null;
  nextDate?: string | null;
  autoBill?: boolean | null;
};

type DetailFolderTab =
  | "invoices"
  | "recurring"
  | "contacts"
  | "retainer"
  | "credits"
  | "checkout"
  | "estimates"
  | "expenses"
  | "projects"
  | "time";

export function ClientDetailPage() {
  const { clientId } = useParams({ from: "/clients/$clientId" });
  const navigate = useNavigate();
  const toast = useToast();
  const can = useCanRequest();
  // Employees see the clients they work with, read-only: no edits to the client or its contacts.
  const canEditContacts = can("PUT", "/api/resources/clientContacts/x");
  const [invitingToPortal, setInvitingToPortal] = useState(false);
  const canMerge = useCanMergeClients();
  const [mergeOpen, setMergeOpen] = useState(false);

  const { data, isLoading } = useResource<ClientRow>("clients", clientId);
  const allClientsQuery = useResourceList<ClientRow>("clients");
  const invoicesQuery = useResourceList<InvoiceRow>("invoices");
  const estimatesQuery = useResourceList<EstimateRow>("estimates");
  const expensesQuery = useExpenses();
  const projectsQuery = useResourceList<GenericRow>("projects");
  const timeEntriesQuery = useResourceList<GenericRow>("timeEntries");
  const contactsQuery = useResourceList<GenericRow>("clientContacts");
  const creditsQuery = useResourceList<GenericRow>("creditNotes");
  const recurringQuery = useResourceList<GenericRow>("recurringProfiles");
  const retainersQuery = useResourceList<GenericRow>("retainers");
  const checkoutLinksQuery = useResourceList<GenericRow>("checkoutLinks");

  const updateClient = useUpdateResource("clients");
  const deleteClient = useDeleteResource("clients");
  const createContact = useCreateResource("clientContacts");
  const updateContact = useUpdateResource("clientContacts");
  const deleteContact = useDeleteResource("clientContacts");
  const createCredit = useCreateResource("creditNotes");
  const createRetainer = useCreateResource("retainers");

  const [topMode, setTopMode] = useState<"overview" | "relationship">("overview");
  const [subTab, setSubTab] = useState<DetailFolderTab>("invoices");
  const [revenueCurrency, setRevenueCurrency] = useState<string>("");

  // Modals
  const [statementOpen, setStatementOpen] = useState(false);
  const [addContactOpen, setAddContactOpen] = useState(false);
  const [editingContact, setEditingContact] = useState<ContactFields & { id: string }>();
  const [newCreditOpen, setNewCreditOpen] = useState(false);
  const [newRetainerOpen, setNewRetainerOpen] = useState(false);

  const client = data?.data;
  const raw = ((client?.rawJson ?? data?.raw ?? {}) as Raw) || {};

  // Relationship form state
  const [relNote, setRelNote] = useState<string | null>(null);
  const [relVatName, setRelVatName] = useState<string | null>(null);
  const [relVatNumber, setRelVatNumber] = useState<string | null>(null);
  const [relStreet, setRelStreet] = useState<string | null>(null);
  const [relCity, setRelCity] = useState<string | null>(null);
  const [relProvince, setRelProvince] = useState<string | null>(null);
  const [relPostal, setRelPostal] = useState<string | null>(null);
  const [relCountry, setRelCountry] = useState<string | null>(null);
  const [relShipStreet, setRelShipStreet] = useState<string | null>(null);
  const [relShipCity, setRelShipCity] = useState<string | null>(null);
  const [relShipProvince, setRelShipProvince] = useState<string | null>(null);
  const [relShipPostal, setRelShipPostal] = useState<string | null>(null);
  const [relShipCountry, setRelShipCountry] = useState<string | null>(null);
  const today = useToday();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();

  if (isLoading) return <Loading />;
  if (!client) return <PageHeader title="Client not found" />;

  const effectiveClientId = client.sourceId || clientId;
  const name = clientDisplayName(client);
  const defaultCur = clientCurrency(client);
  const activeCurrency = revenueCurrency || defaultCur;

  const clientInvoices = (invoicesQuery.data ?? []).filter(
    (i) =>
      i.clientSourceId === effectiveClientId &&
      (i.visibilityState ?? 0) === 0 &&
      (i.status ?? "") !== "deleted",
  );
  const clientEstimates = (estimatesQuery.data ?? []).filter(
    (e) => e.clientSourceId === effectiveClientId,
  );
  const clientExpenses = (expensesQuery.data ?? []).filter(
    (e) => (e.client_source_id || (e.rawJson?.clientid as string)) === effectiveClientId,
  );
  const clientProjects = (projectsQuery.data ?? []).filter(
    (p) =>
      p.clientSourceId === effectiveClientId ||
      String(p.rawJson?.client_id ?? "") === effectiveClientId,
  );
  const clientTimeEntries = (timeEntriesQuery.data ?? []).filter(
    (t) =>
      t.clientSourceId === effectiveClientId ||
      String(t.rawJson?.client_id ?? "") === effectiveClientId,
  );
  const clientRecurring = (recurringQuery.data ?? []).filter(
    (r) => r.clientSourceId === effectiveClientId,
  );
  const clientRetainers = (retainersQuery.data ?? []).filter(
    (r) => r.clientSourceId === effectiveClientId,
  );

  // Contacts for this client (primary contact + contacts in raw.contacts + /api/resources/clientContacts)
  const contactsList = (() => {
    const rows: Array<{
      id: string;
      firstName: string;
      lastName: string;
      email: string;
      phone: string;
      isPrimary: boolean;
    }> = [];

    if (client.firstName || client.lastName || client.email) {
      rows.push({
        id: "primary-contact",
        firstName: client.firstName || name,
        lastName: client.lastName || "",
        email: client.email || "",
        phone: client.phone || (raw.bus_phone as string) || "",
        isPrimary: true,
      });
    }

    for (const c of contactsQuery.data ?? []) {
      if (c.clientSourceId !== effectiveClientId) continue;
      // Read the stored columns (rawJson only keeps the imported shape). The primary contact is the
      // client's own name and email, already listed above.
      const row = c as unknown as Raw;
      const cr = (c.rawJson ?? {}) as Raw;
      if (row.isPrimary) continue;
      rows.push({
        id: c.sourceId,
        firstName: String(row.firstName ?? cr.fname ?? ""),
        lastName: String(row.lastName ?? cr.lname ?? ""),
        email: String(row.email ?? cr.email ?? ""),
        phone: String(row.phone ?? row.mobilePhone ?? ""),
        isPrimary: false,
      });
    }

    return rows;
  })();

  // Credits (both for this client AND account-wide credit notes)
  const allClientNames = clientNameMap(allClientsQuery.data);
  const allCredits = creditsQuery.data ?? [];

  // Outstanding Revenue metrics in activeCurrency, computed from this client's invoices (in cents).
  const invCur = (i: InvoiceRow) => (i.currencyCode || defaultCur).toUpperCase();
  const invoiceCurrencies = Array.from(new Set(clientInvoices.map(invCur)));
  const inActive = clientInvoices.filter((i) => invCur(i) === activeCurrency);
  const outstandingAmount = fromMinor(
    inActive.reduce((acc, i) => acc + invoiceOutstandingCents(i), 0),
  );
  const overdueAmount = fromMinor(
    inActive
      .filter((i) => invoiceIsOverdue(i, today))
      .reduce((acc, i) => acc + invoiceOutstandingCents(i), 0),
  );
  const draftAmount = fromMinor(
    inActive.filter(invoiceIsDraft).reduce((acc, i) => acc + toMinor(i.amount), 0),
  );
  const lifetimeBilled = fromMinor(
    inActive.filter((i) => !invoiceIsDraft(i)).reduce((acc, i) => acc + toMinor(i.amount), 0),
  );

  const unbilledTimeSeconds = clientTimeEntries.reduce((acc, t) => {
    const cols = t as unknown as { duration?: number | null; billed?: boolean | number | null };
    const tr = (t.rawJson ?? {}) as { duration?: number; billed?: boolean };
    if (cols.billed ?? tr.billed) return acc;
    return acc + Number(cols.duration ?? tr.duration ?? 0);
  }, 0);

  const unbilledExpensesAmount = fromMinor(
    clientExpenses.reduce((acc, e) => {
      if (!e.billable) return acc;
      // Already on an invoice: not unbilled.
      if ((e as { invoice_source_id?: string | null }).invoice_source_id) return acc;
      const cur = String(e.currency_code || e.currencyCode || defaultCur).toUpperCase();
      if (cur !== activeCurrency) return acc;
      return acc + toMinor(e.amount);
    }, 0),
  );

  // Invoice columns
  const invoiceColumns: ListColumn<InvoiceRow>[] = [
    {
      key: "number",
      header: "Client",
      subHeader: "Invoice Number",
      sortable: true,
      sortValue: (i) => i.invoiceNumber ?? i.sourceId,
      render: (i) => <StackedCell primary={name} secondary={i.invoiceNumber ?? i.sourceId} />,
    },
    {
      key: "description",
      header: "Description",
      sortable: true,
      sortValue: (i) =>
        String(
          (i as unknown as { description?: string }).description ?? i.rawJson?.description ?? "",
        ),
      render: (i) => {
        const desc =
          (i as unknown as { description?: string }).description ||
          (i.rawJson?.description as string) ||
          "—";
        return <span style={{ color: "var(--text)" }}>{desc}</span>;
      },
    },
    {
      key: "date",
      header: "Issued Date",
      subHeader: "Due Date",
      sortable: true,
      sortValue: (i) => i.createDate ?? "",
      render: (i) => {
        const isPaid = invoiceIsPaid(i);
        let dueSub = "—";
        if (!isPaid && i.dueDate) {
          const dueMs = new Date(`${i.dueDate}T00:00:00Z`).getTime();
          const todayMs = new Date(`${today}T00:00:00Z`).getTime();
          const daysAgo = Math.round((todayMs - dueMs) / 86_400_000);
          dueSub =
            daysAgo > 0 && daysAgo <= 30
              ? `Due ${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`
              : daysAgo === 0
                ? "Due today"
                : formatDateShort(i.dueDate);
        }
        return <StackedCell primary={formatDateShort(i.createDate)} secondary={dueSub} />;
      },
    },
    {
      key: "amount",
      header: "Amount",
      subHeader: "Status",
      num: true,
      sortable: true,
      sortValue: (i) => Number(i.amount ?? 0),
      render: (i) => {
        const isPaid = invoiceIsPaid(i);
        const badgeStatus = isPaid
          ? "Paid"
          : invoiceIsOverdue(i, today)
            ? "Overdue"
            : i.status || "Sent";
        return (
          <AmountStatusCell
            amount={i.amount}
            currency={i.currencyCode ?? defaultCur}
            status={badgeStatus}
          />
        );
      },
    },
  ];

  const countryCityDisplay = [
    (client as unknown as { pCity?: string }).pCity ?? (raw.p_city as string),
    (client as unknown as { pProvince?: string }).pProvince ?? (raw.p_province as string),
    (client as unknown as { pCountry?: string }).pCountry ?? (raw.p_country as string) ?? "",
  ]
    .filter(Boolean)
    .join(", ");

  const effectiveNote = relNote ?? clientNote(client);
  const effectiveVatName = relVatName ?? String(raw.vat_name ?? "VAT / GST");
  const effectiveVatNumber = relVatNumber ?? String(raw.vat_number ?? "");
  const effectiveStreet = relStreet ?? String(raw.p_street ?? "");
  const effectiveCity = relCity ?? String(raw.p_city ?? "");
  const effectiveProvince = relProvince ?? String(raw.p_province ?? "");
  const effectivePostal = relPostal ?? String(raw.p_code ?? "");
  const effectiveCountry = relCountry ?? String(raw.p_country ?? "");
  const effectiveShipStreet = relShipStreet ?? String(raw.s_street ?? "");
  const effectiveShipCity = relShipCity ?? String(raw.s_city ?? "");
  const effectiveShipProvince = relShipProvince ?? String(raw.s_province ?? "");
  const effectiveShipPostal = relShipPostal ?? String(raw.s_code ?? "");
  const effectiveShipCountry = relShipCountry ?? String(raw.s_country ?? "");

  return (
    <>
      {/* Top Bar */}
      <div>
        <button type="button" className="back-link" onClick={() => navigate({ to: "/clients" })}>
          <ChevronLeft size={16} /> Clients
        </button>

        <div className="page-head" style={{ borderBottom: 0, marginBottom: 6, paddingBottom: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h1>{name}</h1>
            <button
              type="button"
              className="icon-btn"
              title="Settings for this client"
              onClick={() => setTopMode(topMode === "overview" ? "relationship" : "overview")}
            >
              <SlidersHorizontal size={18} />
            </button>
          </div>

          <div className="actions">
            <Dropdown label="More Actions">
              <button type="button" onClick={() => setStatementOpen(true)}>
                <FileSpreadsheet size={15} /> Generate Statement
              </button>
              <Link to="/invoices/new" search={{ clientId } as never}>
                <FileText size={15} /> New Invoice
              </Link>
              <Link to="/estimates/new" search={{ clientId } as never}>
                <FileText size={15} /> New Estimate
              </Link>
              <button type="button" onClick={() => setNewCreditOpen(true)}>
                <DollarSign size={15} /> New Credit
              </button>
              <Link to="/time-tracking">
                <Clock size={15} /> Log Time
              </Link>
              {can(
                "POST",
                `/api/clients/${encodeURIComponent(effectiveClientId)}/portal-invite`,
              ) ? (
                <button
                  type="button"
                  disabled={invitingToPortal}
                  title="Email the client a sign-in link to their client account, where they see all their invoices, estimates and payments"
                  onClick={async () => {
                    setInvitingToPortal(true);
                    try {
                      const res = await apiSend<{ email: string }>(
                        `/api/clients/${encodeURIComponent(effectiveClientId)}/portal-invite`,
                        "POST",
                      );
                      toast(`Portal invite sent to ${res.email}`, "success");
                    } catch (err) {
                      toast(errorMessage(err, "Couldn't send the portal invite"), "error");
                    } finally {
                      setInvitingToPortal(false);
                    }
                  }}
                >
                  <KeyRound size={15} />{" "}
                  {invitingToPortal ? "Sending invite…" : "Send Portal Invite"}
                </button>
              ) : null}
              {canMerge ? (
                <button
                  type="button"
                  title="Move everything from a duplicate of this client here, then delete the duplicate"
                  onClick={() => setMergeOpen(true)}
                >
                  <Users size={15} /> Merge Duplicate…
                </button>
              ) : null}
              <div className="sep" />
              <button
                type="button"
                onClick={async () => {
                  try {
                    await updateClient.mutateAsync({
                      sourceId: effectiveClientId,
                      body: { visibilityState: 2 },
                    });
                    toast(`Archived ${name}`, "success");
                    navigate({ to: "/clients" });
                  } catch (err) {
                    toast(
                      `Could not archive ${name}: ${err instanceof Error ? err.message : String(err)}`,
                      "error",
                    );
                  }
                }}
              >
                <Archive size={15} /> Archive
              </button>
              <button
                type="button"
                style={{ color: "var(--red)" }}
                onClick={async () => {
                  const warning =
                    clientInvoices.length > 0
                      ? `\n\nThis client has ${clientInvoices.length} invoice${clientInvoices.length === 1 ? "" : "s"}. The invoices and payments are kept, but the client will be hidden. Consider archiving instead.`
                      : "";
                  if (!window.confirm(`Delete ${name}?${warning}`)) return;
                  try {
                    await deleteClient.mutateAsync(effectiveClientId);
                    toast(`Deleted ${name}`, "success");
                    navigate({ to: "/clients" });
                  } catch (err) {
                    toast(
                      `Could not delete ${name}: ${err instanceof Error ? err.message : String(err)}`,
                      "error",
                    );
                  }
                }}
              >
                <Trash2 size={15} /> Delete
              </button>
            </Dropdown>

            {canEditContacts && (
              <Link to="/clients/$clientId/edit" params={{ clientId }} className="btn primary">
                <Edit2 size={15} /> Edit
              </Link>
            )}

            <Dropdown label="Create New ...">
              <Link to="/invoices/new" search={{ clientId } as never}>
                Invoice
              </Link>
              <Link to="/estimates/new" search={{ clientId } as never}>
                Estimate
              </Link>
              <button type="button" onClick={() => setNewCreditOpen(true)}>
                Credit
              </button>
              <Link to="/expenses/new">Expense</Link>
              <Link to="/projects/new">Project</Link>
              <Link to="/time-tracking">Time Entry</Link>
            </Dropdown>
          </div>
        </div>
      </div>

      {/* Centered Segmented Pill Switch: Overview | Relationship */}
      <SegmentedPillSwitch
        options={[
          { value: "overview", label: "Overview" },
          { value: "relationship", label: "Relationship" },
        ]}
        value={topMode}
        onChange={setTopMode}
      />

      {topMode === "relationship" ? (
        <section className="card pad mb">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 18,
              paddingBottom: 12,
              borderBottom: "1px solid var(--border)",
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--ui-navy)" }}>
                Relationship & Client Settings
              </h2>
              <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
                Manage internal notes, tax identification, addresses, and automated billing rules
                for {name}.
              </div>
            </div>
            <button
              type="button"
              className="btn primary"
              onClick={async () => {
                await updateClient.mutateAsync({
                  sourceId: clientId,
                  body: {
                    note: effectiveNote,
                    vat_name: effectiveVatName,
                    vat_number: effectiveVatNumber,
                    p_street: effectiveStreet,
                    p_city: effectiveCity,
                    p_province: effectiveProvince,
                    p_code: effectivePostal,
                    p_country: effectiveCountry,
                    s_street: effectiveShipStreet,
                    s_city: effectiveShipCity,
                    s_province: effectiveShipProvince,
                    s_code: effectiveShipPostal,
                    s_country: effectiveShipCountry,
                  },
                });
                toast("Saved relationship details", "success");
              }}
            >
              Save Settings
            </button>
          </div>

          <div className="form-grid">
            <div className="field full">
              <label>Internal Notes</label>
              <textarea
                className="input"
                placeholder="Add private notes about this client relationship..."
                value={effectiveNote}
                onChange={(e) => setRelNote(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Tax / VAT Name</label>
              <input
                className="input"
                value={effectiveVatName}
                onChange={(e) => setRelVatName(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Tax / VAT ID Number</label>
              <input
                className="input"
                placeholder="e.g. tax registration number"
                value={effectiveVatNumber}
                onChange={(e) => setRelVatNumber(e.target.value)}
              />
            </div>

            {/* Billing Address */}
            <div className="field full" style={{ marginTop: 8 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Billing Address
              </h3>
              <div className="form-grid">
                <div className="field full">
                  <label>Street Address</label>
                  <input
                    className="input"
                    value={effectiveStreet}
                    onChange={(e) => setRelStreet(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>City</label>
                  <input
                    className="input"
                    value={effectiveCity}
                    onChange={(e) => setRelCity(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Province / State</label>
                  <input
                    className="input"
                    value={effectiveProvince}
                    onChange={(e) => setRelProvince(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Postal / ZIP Code</label>
                  <input
                    className="input"
                    value={effectivePostal}
                    onChange={(e) => setRelPostal(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Country</label>
                  <input
                    className="input"
                    value={effectiveCountry}
                    onChange={(e) => setRelCountry(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {/* Shipping Address */}
            <div className="field full" style={{ marginTop: 8 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Shipping Address
              </h3>
              <div className="form-grid">
                <div className="field full">
                  <label>Street Address</label>
                  <input
                    className="input"
                    value={effectiveShipStreet}
                    onChange={(e) => setRelShipStreet(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>City</label>
                  <input
                    className="input"
                    value={effectiveShipCity}
                    onChange={(e) => setRelShipCity(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Province / State</label>
                  <input
                    className="input"
                    value={effectiveShipProvince}
                    onChange={(e) => setRelShipProvince(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Postal / ZIP Code</label>
                  <input
                    className="input"
                    value={effectiveShipPostal}
                    onChange={(e) => setRelShipPostal(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Country</label>
                  <input
                    className="input"
                    value={effectiveShipCountry}
                    onChange={(e) => setRelShipCountry(e.target.value)}
                  />
                </div>
              </div>
            </div>

            {/* Account Activity Log */}
            <div className="field full" style={{ marginTop: 12 }}>
              <h3 style={{ margin: "0 0 8px", fontSize: 15, color: "var(--ui-navy)" }}>
                Account Activity
              </h3>
              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "#f8fafc",
                  padding: "12px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  fontSize: 13,
                }}
              >
                <div>
                  <strong>Latest status:</strong>{" "}
                  {String(raw.last_activity ?? "Active client account")}
                </div>
                <div>
                  <strong>Total Lifetime Billed:</strong> {money(lifetimeBilled, activeCurrency)}{" "}
                  across {clientInvoices.filter((i) => !invoiceIsDraft(i)).length} invoices
                </div>
                <div>
                  <strong>Last Updated:</strong> {formatDate(client.updatedAt)}
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : (
        /* 2-Column Overview Header */
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "330px minmax(0, 1fr)",
            gap: 24,
            alignItems: "start",
            marginBottom: 28,
          }}
        >
          {/* Left Card: Client VCard with 6px green top border bar */}
          <div className="ui-portrait-frame" style={{ cursor: "default" }}>
            <div className="ui-portrait-inner" style={{ minHeight: 224 }}>
              <div className="ui-portrait-topbar" style={{ height: 6, background: "#8fd19e" }} />
              <div className="ui-client-card-body" style={{ padding: "18px 18px" }}>
                <div className="ui-client-card-top" style={{ alignItems: "flex-start" }}>
                  <div
                    className="ui-client-avatar"
                    style={{
                      width: 44,
                      height: 44,
                      borderColor: "#8fd19e",
                      fontSize: 19,
                    }}
                  >
                    {name.charAt(0).toUpperCase()}
                  </div>
                  <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div className="ui-client-org" style={{ fontSize: 14.5 }}>
                      {name}
                    </div>
                    {fullName(client.firstName, client.lastName) &&
                      fullName(client.firstName, client.lastName) !== name && (
                        <div className="ui-client-contact">
                          {fullName(client.firstName, client.lastName)}
                        </div>
                      )}
                    {client.email && (
                      <a
                        href={`mailto:${client.email}`}
                        className="ui-client-meta"
                        style={{ color: "var(--text-muted)" }}
                      >
                        <Mail size={14} style={{ flex: "none" }} />
                        <span>{client.email}</span>
                      </a>
                    )}
                    {(client.phone || (raw.bus_phone as string)) && (
                      <div className="ui-client-meta">
                        <Phone size={14} style={{ flex: "none" }} />
                        <span>{client.phone || (raw.bus_phone as string)}</span>
                      </div>
                    )}
                    {countryCityDisplay ? (
                      <div className="ui-client-meta">
                        <MapPin size={14} style={{ flex: "none" }} />
                        <span>{countryCityDisplay}</span>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div style={{ marginTop: "auto", paddingTop: 12 }}>
                  <button
                    type="button"
                    onClick={() => setTopMode("relationship")}
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--accent)",
                      fontSize: 12.5,
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                      textDecoration: "underline",
                    }}
                  >
                    {effectiveNote ? `Note: ${effectiveNote}` : "Add relationship details"}
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Right Card: Outstanding Revenue Card */}
          <div className="card" style={{ overflow: "hidden" }}>
            <div style={{ padding: "20px 24px" }}>
              {/* Header row with currency selector & large total */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 14,
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <h2 style={{ margin: 0, fontSize: 19, fontWeight: 700, color: "var(--ui-navy)" }}>
                    Outstanding Revenue
                  </h2>
                  <select
                    aria-label="Client Outstanding Revenue Currency"
                    value={activeCurrency}
                    onChange={(e) => setRevenueCurrency(e.target.value)}
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: 5,
                      background: "#fff",
                      color: "var(--text-muted)",
                      fontSize: 12.5,
                      fontWeight: 600,
                      padding: "2px 6px",
                      cursor: "pointer",
                    }}
                  >
                    {currencyOptions(defaultCur, ...invoiceCurrencies)
                      .filter((c) => c === defaultCur || invoiceCurrencies.includes(c))
                      .map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                  </select>
                </div>

                <div style={{ textAlign: "right" }}>
                  <span
                    style={{
                      fontSize: 22,
                      fontWeight: 700,
                      color: outstandingAmount > 0 ? "var(--red)" : "var(--accent)",
                    }}
                    title={moneyCompact(outstandingAmount, activeCurrency)}
                  >
                    {money(outstandingAmount, activeCurrency)}{" "}
                    <span style={{ fontSize: 13, color: "var(--accent)", fontWeight: 600 }}>
                      ({moneyCompact(outstandingAmount, activeCurrency)})
                    </span>
                  </span>
                </div>
              </div>

              {/* Aging bar: overdue vs. not-yet-due share of the outstanding balance */}
              <div
                style={{
                  height: 26,
                  background: "#edf1f7",
                  borderRadius: 3,
                  overflow: "hidden",
                  marginBottom: 14,
                  display: "flex",
                }}
              >
                {outstandingAmount > 0 && (
                  <>
                    <div
                      style={{
                        width: `${(overdueAmount / outstandingAmount) * 100}%`,
                        height: "100%",
                        background: "#f28b94",
                      }}
                    />
                    <div
                      style={{
                        width: `${((outstandingAmount - overdueAmount) / outstandingAmount) * 100}%`,
                        height: "100%",
                        background: "#9ec5fe",
                      }}
                    />
                  </>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "flex-start", gap: 28 }}>
                {[
                  { label: "Overdue", amount: overdueAmount, color: "#f28b94" },
                  {
                    label: "Not yet due",
                    amount: outstandingAmount - overdueAmount,
                    color: "#9ec5fe",
                  },
                ].map((seg) => (
                  <div
                    key={seg.label}
                    style={{ display: "flex", alignItems: "flex-start", gap: 8 }}
                  >
                    <span
                      style={{
                        width: 11,
                        height: 11,
                        borderRadius: 3,
                        background: seg.color,
                        display: "inline-block",
                        marginTop: 3,
                      }}
                    />
                    <div>
                      <div style={{ fontSize: 13.5, color: "var(--ui-navy)", fontWeight: 500 }}>
                        {seg.label}
                      </div>
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                        {money(seg.amount, activeCurrency)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* 3-Column Bottom Metric Strip with Icons ($0 in draft | 0h 00m unbilled time | $0 unbilled expenses) */}
            <div
              style={{
                borderTop: "1px solid var(--border)",
                display: "grid",
                gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                padding: "16px 12px",
                textAlign: "center",
                background: "#fff",
              }}
            >
              <div
                style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}
              >
                <Feather size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                  {moneyWhole(draftAmount, activeCurrency)}
                </strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>in draft</span>
              </div>

              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 3,
                  borderLeft: "1px solid #eef2f6",
                  borderRight: "1px solid #eef2f6",
                }}
              >
                <Clock size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                  {formatDuration(unbilledTimeSeconds)}
                </strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>unbilled time</span>
              </div>

              <div
                style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 3 }}
              >
                <PieChart size={16} style={{ color: "var(--text-muted)", marginBottom: 2 }} />
                <strong style={{ fontSize: 18, color: "var(--ui-navy)" }}>
                  {moneyWhole(unbilledExpensesAmount, activeCurrency)}
                </strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>unbilled expenses</span>
              </div>
            </div>
          </div>
        </div>
      )}

      <ClientCreditBar
        credits={allCredits}
        clientSourceId={effectiveClientId}
        defaultCurrency={defaultCur}
        onView={() => setSubTab("credits")}
      />
      <SavedCardBar clientSourceId={effectiveClientId} />

      {/* All 10 Boxed FolderSubTabs */}
      <FolderSubTabs<DetailFolderTab>
        tabs={[
          { value: "invoices", label: "Invoices" },
          { value: "recurring", label: "Recurring Templates" },
          { value: "contacts", label: "Contacts" },
          { value: "retainer", label: "Retainer" },
          { value: "credits", label: "Credits" },
          { value: "checkout", label: "Checkout Links" },
          { value: "estimates", label: "Estimates" },
          { value: "expenses", label: "Expenses" },
          { value: "projects", label: "Projects" },
          { value: "time", label: "Time Tracking" },
        ]}
        value={subTab}
        onChange={setSubTab}
      />

      {/* Tab 1: Invoices */}
      {subTab === "invoices" && (
        <DataTable<InvoiceRow>
          title={`Invoices for ${name}`}
          rows={clientInvoices}
          columns={invoiceColumns}
          rowKey={(i) => i.sourceId}
          onQuickAdd={() => navigate({ to: "/invoices/new", search: { clientId } as never })}
          quickAddTitle="New Invoice"
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(i) =>
            navigate({
              to: "/invoices/$invoiceId",
              params: (p) => ({ ...p, invoiceId: i.sourceId }),
            })
          }
          onEditRow={(i) =>
            navigate({
              to: "/invoices/$invoiceId/edit",
              params: (p) => ({ ...p, invoiceId: i.sourceId }),
            })
          }
          emptyMessage={`No invoices for ${name} yet.`}
        />
      )}

      {/* Tab 2: Recurring Templates */}
      {subTab === "recurring" && (
        <DataTable<GenericRow>
          title={`Recurring Templates for ${name}`}
          rows={clientRecurring}
          columns={[
            {
              key: "title",
              header: "Template",
              render: (r) => {
                const t = r as TemplateRow;
                return (
                  <StackedCell
                    primary={
                      t.description ||
                      (r.rawJson?.description as string) ||
                      r.sourceNumber ||
                      r.sourceId
                    }
                    secondary={t.autoBill ? "Charges the saved card" : name}
                  />
                );
              },
            },
            {
              key: "issue",
              header: "Next Issue Date",
              render: (r) =>
                formatDate((r as TemplateRow).nextDate || (r.rawJson?.next_date as string) || null),
            },
            {
              key: "amount",
              header: "Amount / Status",
              num: true,
              render: (r) => (
                <AmountStatusCell
                  amount={r.amount}
                  currency={r.currencyCode ?? defaultCur}
                  status={r.status ?? "Active"}
                />
              ),
            },
          ]}
          rowKey={(r) => r.sourceId}
          onQuickAdd={() => navigate({ to: "/recurring-templates" })}
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No recurring templates for ${name}. Click [+] to create one.`}
        />
      )}

      {/* Tab 3: Contacts */}
      {subTab === "contacts" && (
        <section className="ui-table-section">
          <div className="ui-table-titlebar">
            <div className="ui-table-title-left">
              <h2>Contacts for {name}</h2>
              {canEditContacts && (
                <button
                  type="button"
                  className="ui-quick-add-btn"
                  title="Add Contact"
                  onClick={() => setAddContactOpen(true)}
                >
                  <Plus />
                </button>
              )}
            </div>
            {canEditContacts && (
              <button
                type="button"
                className="btn primary sm"
                onClick={() => setAddContactOpen(true)}
              >
                <UserPlus size={14} /> + Add Contact
              </button>
            )}
          </div>

          <div className="card">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Contact Name</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>Role</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {contactsList.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                      {fullName(c.firstName, c.lastName) || name}
                    </td>
                    <td>{c.email || "—"}</td>
                    <td>{c.phone || "—"}</td>
                    <td>
                      <StatusBadge status={c.isPrimary ? "Primary" : "Secondary"} />
                    </td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      {!canEditContacts ? null : c.isPrimary ? (
                        // The primary contact is the client's own name and email.
                        <Link
                          to="/clients/$clientId/edit"
                          params={{ clientId }}
                          className="btn ghost sm"
                          title="The primary contact is edited with the client"
                        >
                          <Edit2 size={14} /> Edit
                        </Link>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Edit ${fullName(c.firstName, c.lastName) || c.email}`}
                            onClick={() => setEditingContact(c)}
                          >
                            <Edit2 size={14} /> Edit
                          </button>
                          <button
                            type="button"
                            className="btn ghost sm"
                            aria-label={`Delete ${fullName(c.firstName, c.lastName) || c.email}`}
                            disabled={deleteContact.isPending}
                            onClick={async () => {
                              const label = fullName(c.firstName, c.lastName) || c.email;
                              if (!window.confirm(`Delete the contact ${label}?`)) return;
                              try {
                                await deleteContact.mutateAsync(c.id);
                                toast(`Deleted contact ${label}`, "success");
                              } catch (err) {
                                toast(errorMessage(err), "error");
                              }
                            }}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <PortalTeamPanel clientSourceId={effectiveClientId} />
        </section>
      )}

      {/* Tab 4: Retainer */}
      {subTab === "retainer" && (
        <section className="card pad">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 14,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--ui-navy)" }}>
                Retainer for {name}
              </h2>
              <div style={{ fontSize: 13, color: "var(--text-muted)", marginTop: 2 }}>
                Collect recurring advance payments and track hours worked against a monthly
                retainer.
              </div>
            </div>
            <button type="button" className="btn primary" onClick={() => setNewRetainerOpen(true)}>
              <Plus size={15} /> Set Up Retainer
            </button>
          </div>

          {clientRetainers.length === 0 ? (
            <div style={{ padding: "24px 0", textAlign: "center", color: "var(--text-muted)" }}>
              No active retainer configured for {name}.
            </div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Retainer Title</th>
                  <th>Start Date</th>
                  <th className="num">Amount</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {clientRetainers.map((r) => (
                  <tr key={r.sourceId}>
                    <td style={{ fontWeight: 600 }}>{r.title || "Monthly Retainer"}</td>
                    <td>{formatDate(r.issueDate)}</td>
                    <td className="num">{money(r.amount, r.currencyCode ?? defaultCur)}</td>
                    <td>
                      <StatusBadge status={r.status ?? "Active"} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {/* Tab 5: Credits */}
      {subTab === "credits" && (
        <section className="ui-table-section">
          <div className="ui-table-titlebar">
            <div className="ui-table-title-left">
              <h2>Credits for {name}</h2>
              <button
                type="button"
                className="ui-quick-add-btn"
                title="New Credit"
                onClick={() => setNewCreditOpen(true)}
              >
                <Plus />
              </button>
            </div>
            <button type="button" className="btn primary sm" onClick={() => setNewCreditOpen(true)}>
              <Plus size={14} /> + New Credit
            </button>
          </div>

          <ClientCreditsPanel
            clientName={name}
            clientSourceId={effectiveClientId}
            defaultCurrency={defaultCur}
            credits={allCredits}
            invoices={invoicesQuery.data ?? []}
            onNewCredit={() => setNewCreditOpen(true)}
          />
        </section>
      )}

      {/* Tab 6: Checkout Links */}
      {subTab === "checkout" && (
        <DataTable<GenericRow>
          title={`Checkout Links for ${name}`}
          rows={(checkoutLinksQuery.data ?? []).filter(
            (r) => r.clientSourceId === effectiveClientId,
          )}
          columns={[
            {
              key: "name",
              header: "Item Name",
              render: (r) => (
                <StackedCell primary={r.title || "Checkout Link"} secondary={r.sourceId} />
              ),
            },
            {
              key: "amount",
              header: "Amount",
              num: true,
              render: (r) => money(r.amount, r.currencyCode ?? defaultCur),
            },
          ]}
          rowKey={(r) => r.sourceId}
          onQuickAdd={() => navigate({ to: "/checkout-links" })}
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage="No checkout links created yet."
        />
      )}

      {/* Tab 7: Estimates */}
      {subTab === "estimates" && (
        <DataTable<EstimateRow>
          title={`Estimates for ${name}`}
          rows={clientEstimates}
          columns={[
            {
              key: "num",
              header: "Client / Estimate Number",
              render: (e) => (
                <StackedCell primary={name} secondary={e.estimateNumber ?? e.sourceId} />
              ),
            },
            {
              key: "date",
              header: "Issued Date",
              render: (e) => formatDateShort(e.createDate),
            },
            {
              key: "amount",
              header: "Amount / Status",
              num: true,
              render: (e) => (
                <AmountStatusCell
                  amount={e.amount}
                  currency={e.currencyCode ?? defaultCur}
                  status={e.uiStatus ?? e.status ?? "Sent"}
                />
              ),
            },
          ]}
          rowKey={(e) => e.sourceId}
          onQuickAdd={() => navigate({ to: "/estimates/new", search: { clientId } as never })}
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(e) =>
            navigate({
              to: "/estimates/$estimateId",
              params: (p) => ({ ...p, estimateId: e.sourceId }),
            })
          }
          emptyMessage={`No estimates for ${name}.`}
        />
      )}

      {/* Tab 8: Expenses */}
      {subTab === "expenses" && (
        <DataTable<ExpenseRow>
          title={`Expenses for ${name}`}
          rows={clientExpenses}
          columns={[
            {
              key: "vendor",
              header: "Merchant / Category",
              render: (e) => (
                <StackedCell
                  primary={e.vendor || "Expense"}
                  secondary={e.category_name || "Operating Expense"}
                />
              ),
            },
            {
              key: "date",
              header: "Date",
              render: (e) => formatDateShort(e.date),
            },
            {
              key: "amount",
              header: "Amount",
              num: true,
              render: (e) => money(e.amount, e.currency_code || e.currencyCode || defaultCur),
            },
          ]}
          rowKey={(e, idx) => e.source_id || e.sourceId || String(idx)}
          onQuickAdd={() => navigate({ to: "/expenses/new" })}
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No expenses assigned to ${name}.`}
        />
      )}

      {/* Tab 9: Projects */}
      {subTab === "projects" && (
        <DataTable<GenericRow>
          title={`Projects for ${name}`}
          rows={clientProjects}
          columns={[
            {
              key: "title",
              header: "Project Name",
              render: (p) => <StackedCell primary={p.title || p.sourceId} secondary={name} />,
            },
            {
              key: "due",
              header: "Due Date",
              render: (p) => formatDate(p.dueDate),
            },
            {
              key: "status",
              header: "Status",
              num: true,
              render: (p) => <StatusBadge status={p.status ?? "Active"} />,
            },
          ]}
          rowKey={(p) => p.sourceId}
          onQuickAdd={() => navigate({ to: "/projects/new" })}
          showSearch={false}
          showArchivedToggle={false}
          onRowClick={(p) =>
            navigate({
              to: "/projects/$projectId",
              params: (pr) => ({ ...pr, projectId: p.sourceId }),
            })
          }
          emptyMessage={`No projects linked to ${name}.`}
        />
      )}

      {/* Tab 10: Time Tracking */}
      {subTab === "time" && (
        <DataTable<GenericRow>
          title={`Time Tracking for ${name}`}
          rows={clientTimeEntries}
          columns={[
            {
              key: "note",
              header: "Team Member / Note",
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { note?: string; identity_id?: string | number };
                const cols = t as unknown as {
                  identitySourceId?: string | null;
                  note?: string | null;
                };
                const memberId = String(cols.identitySourceId ?? tr.identity_id ?? "");
                const member = memberDisplayName(userNames, currentUser, memberId, t.memberName);
                return (
                  <StackedCell primary={member} secondary={cols.note || tr.note || "Time entry"} />
                );
              },
            },
            {
              key: "date",
              header: "Date",
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { started_at?: string };
                return formatDateShort(tr.started_at || t.issueDate);
              },
            },
            {
              key: "duration",
              header: "Duration / Status",
              num: true,
              render: (t) => {
                const tr = (t.rawJson ?? {}) as { duration?: number; billed?: boolean };
                return (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-end",
                      gap: 4,
                    }}
                  >
                    <strong>{formatDuration(Number(tr.duration ?? 0))}</strong>
                    <StatusBadge status={tr.billed ? "Billed" : "Unbilled"} />
                  </div>
                );
              },
            },
          ]}
          rowKey={(t) => t.sourceId}
          onQuickAdd={() => navigate({ to: "/time-tracking" })}
          showSearch={false}
          showArchivedToggle={false}
          emptyMessage={`No time entries logged for ${name}.`}
        />
      )}

      {mergeOpen && (
        <MergeClientsModal
          clients={allClientsQuery.data ?? []}
          keepId={effectiveClientId}
          lockKeep
          onClose={() => setMergeOpen(false)}
          onMerged={() => setMergeOpen(false)}
        />
      )}

      {/* Generate Statement Modal (<PaperDocumentSheet />) */}
      {statementOpen && (
        <ClientStatementModal
          client={client}
          invoices={clientInvoices}
          onClose={() => setStatementOpen(false)}
        />
      )}

      {/* + Add Contact Modal */}
      {addContactOpen && (
        <AddContactModal
          clientName={name}
          onClose={() => setAddContactOpen(false)}
          onSave={async (contact) => {
            await createContact.mutateAsync({
              clientSourceId: clientId,
              title: fullName(contact.firstName, contact.lastName) || contact.email,
              ...contact,
            });
            toast(`Added contact ${fullName(contact.firstName, contact.lastName)}`, "success");
            setAddContactOpen(false);
          }}
        />
      )}

      {editingContact && (
        <AddContactModal
          clientName={name}
          initial={editingContact}
          onClose={() => setEditingContact(undefined)}
          onSave={async (contact) => {
            await updateContact.mutateAsync({
              sourceId: editingContact.id,
              body: {
                firstName: contact.firstName,
                lastName: contact.lastName,
                email: contact.email,
                phone: contact.phone,
              },
            });
            toast(`Updated contact ${fullName(contact.firstName, contact.lastName)}`, "success");
            setEditingContact(undefined);
          }}
        />
      )}

      {/* + New Credit Modal */}
      {newCreditOpen && (
        <NewCreditModal
          clientName={name}
          defaultCurrency={defaultCur}
          onClose={() => setNewCreditOpen(false)}
          onSave={async (credit) => {
            try {
              await createCredit.mutateAsync({
                clientSourceId: effectiveClientId,
                // Blank = the server assigns the next unused credit note number.
                ...(credit.creditNumber.trim() ? { creditNumber: credit.creditNumber.trim() } : {}),
                title: name,
                amount: credit.amount,
                currencyCode: credit.currencyCode,
                date: credit.date,
                description: credit.description,
                credit_type: "prepayment",
              });
            } catch (err) {
              toast(`Could not create credit: ${(err as Error).message}`, "error");
              return;
            }
            toast(
              `Created credit note for ${money(credit.amount, credit.currencyCode)}`,
              "success",
            );
            setNewCreditOpen(false);
            setSubTab("credits");
          }}
        />
      )}

      {/* + Set Up Retainer Modal */}
      {newRetainerOpen && (
        <NewRetainerModal
          clientName={name}
          defaultCurrency={defaultCur}
          onClose={() => setNewRetainerOpen(false)}
          onSave={async (ret) => {
            await createRetainer.mutateAsync({
              clientSourceId: clientId,
              title: ret.title,
              amount: ret.amount,
              currencyCode: ret.currencyCode,
              issueDate: ret.startDate,
              status: "Active",
            });
            toast(`Created retainer for ${name}`, "success");
            setNewRetainerOpen(false);
          }}
        />
      )}
    </>
  );
}

/* ============================================================================
   Modals: Import Clients CSV, Generate Statement (<PaperDocumentSheet />),
   Add Contact, New Credit, Set Up Retainer
   ============================================================================ */

function ImportClientsModal({
  existingClients,
  onClose,
  onImportClient,
}: {
  existingClients: ClientRow[];
  onClose: () => void;
  onImportClient: (body: Record<string, unknown>) => Promise<void>;
}) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [csvText, setCsvText] = useState("");
  const [importing, setImporting] = useState(false);

  const pick = (o: Record<string, string>, ...keys: string[]) => {
    for (const k of Object.keys(o)) {
      if (keys.includes(k.toLowerCase().trim())) return o[k];
    }
    return "";
  };

  const [errors, setErrors] = useState<string[]>([]);

  const runImport = async (rawText: string) => {
    let rows: Array<Record<string, string>>;
    try {
      rows = parseCsv(rawText);
    } catch (e) {
      toast(`Couldn't read the CSV: ${e instanceof Error ? e.message : String(e)}`, "error");
      return;
    }
    if (rows.length === 0) {
      toast("No rows found in CSV", "error");
      return;
    }
    // Existing clients, keyed by email and by organization/name, so re-importing doesn't duplicate them.
    const norm = (v: string | null | undefined) =>
      String(v ?? "")
        .trim()
        .toLowerCase();
    const knownEmails = new Set(existingClients.map((c) => norm(c.email)).filter(Boolean));
    const knownNames = new Set(
      existingClients
        .map((c) => norm(c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ")))
        .filter(Boolean),
    );

    // Validate every row before creating anything.
    const problems: string[] = [];
    const toCreate: Array<Record<string, unknown>> = [];
    let duplicates = 0;
    rows.forEach((r, idx) => {
      const line = idx + 2; // header is line 1
      const organization = pick(r, "organization", "company", "company name", "business").trim();
      const firstName = pick(r, "first name", "firstname", "first").trim();
      const lastName = pick(r, "last name", "lastname", "last").trim();
      const email = pick(r, "email", "email address", "contact email").trim();
      const currency = (pick(r, "currency", "currency code") || defaultCurrency())
        .trim()
        .toUpperCase();
      if (!organization && !firstName && !lastName && !email) return; // blank line
      if (!organization && !firstName && !lastName)
        problems.push(`Line ${line}: needs an organization or a name`);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        problems.push(`Line ${line}: "${email}" is not a valid email`);
      if (!/^[A-Z]{3}$/.test(currency))
        problems.push(`Line ${line}: "${currency}" is not a 3-letter currency code`);
      const nameKey = norm(organization || [firstName, lastName].filter(Boolean).join(" "));
      if (
        (email && knownEmails.has(norm(email))) ||
        (!email && nameKey && knownNames.has(nameKey))
      ) {
        duplicates++;
        return;
      }
      if (email) knownEmails.add(norm(email));
      if (nameKey) knownNames.add(nameKey);
      toCreate.push({
        organization,
        firstName,
        lastName,
        email,
        phone: pick(r, "phone", "phone number", "telephone").trim(),
        currencyCode: currency,
      });
    });
    setErrors(problems);
    if (problems.length > 0) {
      toast(
        `Fix ${problems.length} problem${problems.length === 1 ? "" : "s"} in the CSV; nothing was imported`,
        "error",
      );
      return;
    }
    if (toCreate.length === 0) {
      toast(
        duplicates ? `All ${duplicates} clients already exist` : "No clients to import",
        "error",
      );
      return;
    }

    setImporting(true);
    let ok = 0;
    try {
      for (const body of toCreate) {
        await onImportClient(body);
        ok++;
      }
      toast(
        `Imported ${ok} client${ok === 1 ? "" : "s"}${duplicates ? `; skipped ${duplicates} already in your list` : ""}`,
        "success",
      );
      onClose();
    } catch (err) {
      // No server batch endpoint yet: report exactly how far the import got.
      toast(
        `Imported ${ok} of ${toCreate.length} clients, then stopped: ${err instanceof Error ? err.message : String(err)}. Re-importing the same file skips the ones already created.`,
        "error",
      );
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: 560 }}>
        <div className="modal-head">
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <Upload size={18} style={{ color: "var(--accent)" }} />
            <h3>Import Clients from CSV</h3>
          </div>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>

        <div className="modal-body">
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            style={{ display: "none" }}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) {
                try {
                  setCsvText(await readFileText(file));
                } catch (err) {
                  toast(
                    `Couldn't read "${file.name}": ${err instanceof Error ? err.message : String(err)}`,
                    "error",
                  );
                }
              }
              e.target.value = "";
            }}
          />

          <div
            style={{
              border: "2px dashed #94a3b8",
              borderRadius: 8,
              padding: "18px 16px",
              textAlign: "center",
              background: "#f8fafc",
            }}
          >
            <div style={{ fontWeight: 600, color: "var(--ui-navy)", marginBottom: 6 }}>
              Upload a .csv file or edit the CSV data below
            </div>
            <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
              <Upload size={14} /> Choose CSV File
            </button>
          </div>

          <div className="field">
            <label>CSV Rows (Organization, First Name, Last Name, Email, Phone, Currency)</label>
            <textarea
              className="input code"
              style={{ minHeight: 110 }}
              placeholder={
                "Organization,First Name,Last Name,Email,Phone,Currency\nAcme Inc.,Jane,Doe,jane@example.com,,USD"
              }
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
            />
          </div>
          {errors.length > 0 && (
            <ul
              style={{
                margin: "8px 0 0",
                paddingLeft: 18,
                color: "var(--danger, #b91c1c)",
                fontSize: 12.5,
              }}
            >
              {errors.slice(0, 20).map((er) => (
                <li key={er}>{er}</li>
              ))}
              {errors.length > 20 && <li>…and {errors.length - 20} more</li>}
            </ul>
          )}
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={importing}
            onClick={() => void runImport(csvText)}
          >
            {importing ? "Importing…" : "Import Clients"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ClientStatementModal({
  client,
  invoices,
  onClose,
}: {
  client: ClientRow;
  invoices: InvoiceRow[];
  onClose: () => void;
}) {
  const [sendEmailOpen, setSendEmailOpen] = useState(false);
  const today = useToday();
  const name = clientDisplayName(client);
  const currency = clientCurrency(client);
  const raw = (client.rawJson ?? {}) as Raw;
  // Statement period chosen by the user; defaults to year-to-date.
  const [periodFrom, setPeriodFrom] = useState("");
  const [periodTo, setPeriodTo] = useState("");
  const from = periodFrom || `${today.slice(0, 4)}-01-01`;
  const to = periodTo || today;

  const activeInvoices = useMemo(
    () =>
      invoices.filter(
        (i) =>
          (i.visibilityState ?? 0) === 0 &&
          !invoiceIsDraft(i) &&
          (i.status ?? "") !== "deleted" &&
          (i.currencyCode || currency).toUpperCase() === currency,
      ),
    [invoices, currency],
  );
  const amountDueNow = fromMinor(
    activeInvoices.reduce((acc, i) => acc + invoiceOutstandingCents(i), 0),
  );

  const statementData = useMemo<PaperDocumentData>(() => {
    const sorted = activeInvoices
      .filter((i) => {
        const d = (i.createDate ?? "").slice(0, 10);
        return d >= from && d <= to;
      })
      .sort((a, b) => (b.createDate ?? "").localeCompare(a.createDate ?? ""));

    const lines = sorted.map((inv) => ({
      id: inv.sourceId,
      name: `Invoice #${inv.invoiceNumber ?? inv.sourceId} (${formatDate(inv.createDate)})`,
      description:
        (inv.rawJson?.description as string) ||
        `Status: ${(inv.paymentStatus ?? inv.status ?? "unpaid").toUpperCase()}`,
      rate: Number(inv.amount ?? 0),
      qty: 1,
      lineTotal: Number(inv.amount ?? 0),
    }));

    const invoicedCents = sorted.reduce((acc, i) => acc + toMinor(i.amount), 0);
    const outstandingCents = sorted.reduce((acc, i) => acc + invoiceOutstandingCents(i), 0);
    const totalInvoiced = fromMinor(invoicedCents);
    const totalOutstanding = fromMinor(outstandingCents);
    const totalPaid = fromMinor(Math.max(0, invoicedCents - outstandingCents));

    return {
      type: "statement",
      documentNumber: `STMT-${client.sourceId}`,
      issueDate: today,
      dueDate: `${formatDate(from)} – ${formatDate(to)}`,
      currencyCode: currency,
      client: {
        id: client.sourceId,
        organization: client.organization ?? name,
        contactName: fullName(client.firstName, client.lastName) || undefined,
        email: client.email ?? undefined,
        street: (raw.p_street as string) || undefined,
        city: (raw.p_city as string) || undefined,
        province: (raw.p_province as string) || undefined,
        postalCode: (raw.p_code as string) || undefined,
        country: (raw.p_country as string) || undefined,
      },
      lines,
      subtotal: totalInvoiced,
      total: totalInvoiced,
      amountPaid: totalPaid,
      amountDue: totalOutstanding,
      notes:
        lines.length === 0
          ? `No invoices for ${name} in this period.`
          : `Statement of Account for ${name}. Please remit any overdue balance at your earliest convenience.`,
    };
  }, [client, activeInvoices, name, currency, raw, from, to, today]);

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal"
        style={{
          width: 920,
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div className="modal-head">
          <h3>Statement of Account — {name}</h3>
          <div style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
            <button type="button" className="btn sm" onClick={() => window.print()}>
              <Printer size={14} /> Print
            </button>
            <button type="button" className="btn primary sm" onClick={() => setSendEmailOpen(true)}>
              <Send size={14} /> Send Statement
            </button>
            <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
              <X size={18} />
            </button>
          </div>
        </div>

        <div
          className="modal-body"
          style={{ overflowY: "auto", background: "#f1f5f9", padding: 24 }}
        >
          <div style={{ display: "flex", gap: 12, alignItems: "end", marginBottom: 14 }}>
            <div className="field">
              <label>Period from</label>
              <input
                type="date"
                className="input"
                value={from}
                onChange={(e) => setPeriodFrom(e.target.value)}
              />
            </div>
            <div className="field">
              <label>to</label>
              <input
                type="date"
                className="input"
                value={to}
                onChange={(e) => setPeriodTo(e.target.value)}
              />
            </div>
          </div>
          <PaperDocumentSheet data={statementData} />
        </div>
      </div>

      <SendEmailModal
        open={sendEmailOpen}
        onClose={() => setSendEmailOpen(false)}
        documentType="Statement"
        recipientEmail={client.email ?? ""}
        recipientName={emailGreetingName(client)}
        language={client.language}
        amountFormatted={money(amountDueNow, currency)}
        amount={amountDueNow}
        currencyCode={currency}
        onSent={({ to: toEmail, cc, subject, message, attachPdf }) =>
          apiSend("/api/emails/send", "POST", {
            entityType: "client_statement",
            clientSourceId: client.sourceId,
            entitySourceId: client.sourceId,
            toEmail,
            ccEmail: cc || null,
            subject,
            body: message,
            attachPdf,
            periodStart: from,
            periodEnd: to,
          })
        }
      />
    </div>
  );
}

type ContactFields = { firstName: string; lastName: string; email: string; phone: string };

/** Adds a contact, or edits one when `initial` is given. */
function AddContactModal({
  clientName,
  initial,
  onClose,
  onSave,
}: {
  clientName: string;
  initial?: ContactFields;
  onClose: () => void;
  onSave: (contact: ContactFields & { isPrimary: boolean }) => Promise<void>;
}) {
  const [firstName, setFirstName] = useState(initial?.firstName ?? "");
  const [lastName, setLastName] = useState(initial?.lastName ?? "");
  const [email, setEmail] = useState(initial?.email ?? "");
  const [phone, setPhone] = useState(initial?.phone ?? "");
  const [saving, setSaving] = useState(false);

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: 460 }}>
        <div className="modal-head">
          <h3>
            {initial ? "Edit Contact" : "Add Contact"} for {clientName}
          </h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await onSave({ firstName, lastName, email, phone, isPrimary: false });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field">
                <label className="req">First Name</label>
                <input
                  className="input"
                  required
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Last Name</label>
                <input
                  className="input"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
              <div className="field full">
                <label className="req">Email</label>
                <input
                  className="input"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field full">
                <label>Phone</label>
                <input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} />
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Save Contact"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function NewCreditModal({
  clientName,
  defaultCurrency,
  onClose,
  onSave,
}: {
  clientName: string;
  defaultCurrency: string;
  onClose: () => void;
  onSave: (credit: {
    creditNumber: string;
    amount: string;
    currencyCode: string;
    date: string;
    description: string;
  }) => Promise<void>;
}) {
  const today = useToday();
  const [creditNumber, setCreditNumber] = useState("");
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency || defaultCurrencyFn());
  const [date, setDate] = useState(today);
  const [description, setDescription] = useState(`Prepayment credit for ${clientName}`);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: 480 }}>
        <div className="modal-head">
          <h3>New Credit for {clientName}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const cents = /^\s*\d*\.?\d+\s*$/.test(amount) ? toMinor(amount) : 0;
            if (cents <= 0) {
              setError("Enter an amount greater than zero.");
              return;
            }
            setError(null);
            setSaving(true);
            try {
              await onSave({
                creditNumber,
                amount: fromMinor(cents).toFixed(2),
                currencyCode,
                date,
                description,
              });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="form-grid">
              <div className="field">
                <label>Credit Note #</label>
                <input
                  className="input"
                  placeholder="Assigned automatically"
                  value={creditNumber}
                  onChange={(e) => setCreditNumber(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="req">Date</label>
                <input
                  className="input"
                  type="date"
                  required
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="req">Amount</label>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyOptions(currencyCode, defaultCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field full">
                <label>Description / Notes</label>
                <input
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>
            {error && (
              <div style={{ color: "var(--danger, #b91c1c)", fontSize: 12.5, marginTop: 8 }}>
                {error}
              </div>
            )}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Save Credit"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function NewRetainerModal({
  clientName,
  defaultCurrency,
  onClose,
  onSave,
}: {
  clientName: string;
  defaultCurrency: string;
  onClose: () => void;
  onSave: (ret: {
    title: string;
    amount: string;
    currencyCode: string;
    startDate: string;
  }) => Promise<void>;
}) {
  const [title, setTitle] = useState(`Monthly Retainer — ${clientName}`);
  const today = useToday();
  const [amount, setAmount] = useState("");
  const [currencyCode, setCurrencyCode] = useState(defaultCurrency || defaultCurrencyFn());
  const [startDate, setStartDate] = useState(today);
  const [saving, setSaving] = useState(false);

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ width: 460 }}>
        <div className="modal-head">
          <h3>Set Up Retainer — {clientName}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setSaving(true);
            try {
              await onSave({ title, amount, currencyCode, startDate });
            } finally {
              setSaving(false);
            }
          }}
        >
          <div className="modal-body">
            <div className="field">
              <label className="req">Retainer Name</label>
              <input
                className="input"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="form-grid">
              <div className="field">
                <label className="req">Monthly Fee</label>
                <input
                  className="input"
                  type="number"
                  step="0.01"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyOptions(currencyCode, defaultCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field">
              <label>Start Date</label>
              <input
                className="input"
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={saving}>
              {saving ? "Saving…" : "Activate Retainer"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
