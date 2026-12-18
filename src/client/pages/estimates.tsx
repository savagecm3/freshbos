import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  Archive,
  ArrowLeft,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCheck,
  FileDown,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Link2,
  MessageSquare,
  Printer,
  RotateCcw,
  Send,
  Trash2,
} from "lucide-react";
import {
  apiSend,
  clientNameMap,
  emailGreetingName,
  useCreateResource,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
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
} from "../components/kit";
import type { BulkAction, ListColumn } from "../components/kit";
import { CURRENCIES, amt, mapClientRowToPaperClient, mapRawLinesToPaperLines } from "./forms";
import { useToast } from "../components/toast";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import { ConvertToProjectModal } from "./documents/convert-to-project";
import { fetchShareLink } from "./documents/share-link";
import { useArchivedDocuments, useDocumentLifecycle } from "./documents/lifecycle";
import {
  copiedDocumentFields,
  copyLineTaxes,
  documentDeposit,
  documentStyle,
} from "./documents/line-taxes";
import { storedDocumentTotals } from "./documents/totals";
import {
  documentAuditEvents,
  recordChangeEvents,
  sortHistory,
  useCurrentUserName,
  useRecordChanges,
} from "./documents/history";
import { NotFoundState, errorMessage, useRunAction } from "./documents/states";
import {
  isProposalDocument,
  proposalSections as readProposalSections,
} from "./documents/portal-data";
import { defaultCurrency, formatDate, money } from "../lib/format";

const ESTIMATE_STATUSES = ["Accepted", "Draft", "Invoiced", "Sent", "Viewed", "Declined"];

function moneyCode(val: unknown, currency = defaultCurrency()): string {
  return `${money(amt(val), currency)} ${currency}`;
}

async function postResourceAction<T = unknown>(
  resource: string,
  sourceId: string,
  action: string,
  body?: unknown,
): Promise<T> {
  return apiSend<T>(`/api/resources/${resource}/${sourceId}/actions/${action}`, "POST", body);
}

function displayEstimateStatus(est: EstimateRow): string {
  const raw = (est.rawJson ?? {}) as Raw;
  const s = String(est.uiStatus || raw.display_status || est.status || "draft").toLowerCase();
  if (s === "accepted") return "Accepted";
  if (s === "invoiced") return "Invoiced";
  if (s === "viewed") return "Viewed";
  if (s === "sent") return "Sent";
  if (s === "declined") return "Declined";
  return "Draft";
}

function estimateDescription(est: EstimateRow): string {
  const raw = (est.rawJson ?? {}) as Raw;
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

export function EstimatesPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const run = useRunAction();
  const currentUserName = useCurrentUserName();
  // Staff can only mark estimates accepted on the client's behalf; that is never a client signature.
  const staffAcceptBody = { onBehalfOfClient: true, actorName: currentUserName || undefined };

  const estimates = useResourceList<EstimateRow>("estimates");
  const clients = useResourceList<ClientRow>("clients");
  const createEstimate = useCreateResource<EstimateRow>("estimates");
  const updateEstimate = useUpdateResource("estimates");
  const lifecycle = useDocumentLifecycle("estimates");
  const [showArchived, setShowArchived] = useState(false);
  const archived = useArchivedDocuments<EstimateRow>("estimates", showArchived);

  // Filters
  const [statusFilter, setStatusFilter] = useState("");
  const [clientFilter, setClientFilter] = useState("");
  const [currencyFilter, setCurrencyFilter] = useState("");
  const [docTypeFilter, setDocTypeFilter] = useState<"" | "estimate" | "proposal">("");

  // Modals
  const [emailModalEst, setEmailModalEst] = useState<EstimateRow | null>(null);
  const [projectModalEst, setProjectModalEst] = useState<EstimateRow | null>(null);

  const names = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const clientMap = useMemo(() => {
    const m = new Map<string, ClientRow>();
    for (const c of clients.data ?? []) m.set(c.sourceId, c);
    return m;
  }, [clients.data]);

  const rows = estimates.data ?? [];

  const filtered = useMemo(() => {
    return rows.filter((e) => {
      const st = displayEstimateStatus(e);
      const cur = (e.currencyCode ?? defaultCurrency()).toUpperCase();
      const raw = (e.rawJson ?? {}) as Raw;
      const docType = isProposalDocument(e as unknown as Raw) ? "proposal" : "estimate";

      if (statusFilter && st.toLowerCase() !== statusFilter.toLowerCase()) return false;
      if (clientFilter && e.clientSourceId !== clientFilter) return false;
      if (currencyFilter && cur !== currencyFilter.toUpperCase()) return false;
      if (docTypeFilter && docType !== docTypeFilter) return false;

      return true;
    });
  }, [rows, statusFilter, clientFilter, currencyFilter, docTypeFilter]);

  const recent = useMemo(
    () =>
      [...rows]
        .sort((a, b) =>
          (b.createDate ?? b.updatedAt ?? "").localeCompare(a.createDate ?? a.updatedAt ?? ""),
        )
        .slice(0, 4),
    [rows],
  );

  const duplicate = (e: EstimateRow) =>
    run(async () => {
      const raw = (e.rawJson ?? {}) as Raw;
      const lines = ((raw.lines as Raw[] | undefined) ?? []).map((l) => ({
        name: l.name,
        description: l.description,
        qty: amt(l.qty ?? l.quantity ?? 1),
        unitCost: amt(l.unit_cost ?? l.unitCost ?? 0),
        ...copyLineTaxes(l),
      }));
      const r = await createEstimate.mutateAsync({
        clientSourceId: e.clientSourceId,
        currencyCode: e.currencyCode ?? defaultCurrency(),
        status: "draft",
        uiStatus: "draft",
        description: estimateDescription(e),
        lines,
        terms: raw.terms,
        notes: raw.notes,
        ...copiedDocumentFields(e, raw),
        documentType: raw.documentType ?? "estimate",
      });
      toast(`Duplicated Estimate ${e.estimateNumber ?? e.sourceId}`, "success");
      if (r.data?.sourceId) {
        navigate({
          to: "/estimates/$estimateId",
          params: (p) => ({ ...p, estimateId: r.data.sourceId }),
        });
      }
    }, "Couldn't duplicate the estimate");

  const convertToInvoice = (e: EstimateRow) =>
    run(async () => {
      const res = await postResourceAction<{ data?: InvoiceRow }>(
        "estimates",
        e.sourceId,
        "convert_to_invoice",
      );
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      toast(`Converted Estimate ${e.estimateNumber ?? e.sourceId} to Invoice`, "success");
      const newInvId = res?.data?.sourceId;
      if (newInvId) {
        navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: newInvId }) });
      }
    }, "Couldn't convert the estimate");

  const markAsAccepted = (e: EstimateRow) =>
    run(async () => {
      await postResourceAction("estimates", e.sourceId, "accept", staffAcceptBody);
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      toast(`Estimate ${e.estimateNumber ?? e.sourceId} marked as Accepted`, "success");
    }, "Couldn't mark the estimate as accepted");

  const bulkActions: BulkAction<EstimateRow>[] = [
    {
      label: "Mark as Sent",
      icon: <Send size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        try {
          for (const e of selectedRows) {
            await updateEstimate.mutateAsync({
              sourceId: e.sourceId,
              body: { status: "sent", uiStatus: "sent" },
            });
            done++;
          }
          toast(`Marked ${selectedRows.length} estimate(s) as sent`, "success");
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${selectedRows.length} as sent, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    {
      label: "Mark as Accepted",
      icon: <CheckCircle size={13} />,
      onClick: async (selectedRows, clearSelection) => {
        let done = 0;
        try {
          for (const e of selectedRows) {
            await postResourceAction("estimates", e.sourceId, "accept", staffAcceptBody);
            done++;
          }
          toast(`Marked ${selectedRows.length} estimate(s) as accepted`, "success");
          clearSelection();
        } catch (err) {
          toast(
            `Marked ${done} of ${selectedRows.length} as accepted, then failed: ${errorMessage(err)}`,
            "error",
          );
        }
        qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      },
    },
    ...(showArchived
      ? [
          {
            label: "Restore",
            icon: <RotateCcw size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
              if (await lifecycle.restore(selectedRows)) clearSelection();
            },
          },
        ]
      : [
          {
            label: "Archive",
            icon: <Archive size={13} />,
            onClick: async (selectedRows: EstimateRow[], clearSelection: () => void) => {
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

  const columns: ListColumn<EstimateRow>[] = [
    {
      key: "client",
      header: "Client / Estimate Number",
      width: "26%",
      sortable: true,
      sortValue: (e: EstimateRow) => names.get(e.clientSourceId ?? "") ?? "",
      render: (e: EstimateRow) => {
        const raw = (e.rawJson ?? {}) as Raw;
        const cName =
          names.get(e.clientSourceId ?? "") ||
          (raw.current_organization as string) ||
          (raw.organization as string) ||
          "—";
        const isProposal = isProposalDocument(e as unknown as Raw);
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 600, color: "#0d1b2a" }}>
              {cName}
            </div>
            <div className="cell-sub">
              {e.estimateNumber ?? e.sourceId}
              {isProposal ? " · Proposal" : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "desc",
      header: "Description",
      width: "34%",
      render: (e: EstimateRow) => {
        const d = estimateDescription(e);
        return (
          <div
            className="cell-sub"
            style={{
              color: "#213343",
              fontSize: 13,
              display: "block",
              maxWidth: 360,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {d || "No description"}
          </div>
        );
      },
    },
    {
      key: "date",
      header: "Issued Date",
      width: "18%",
      sortable: true,
      sortValue: (e: EstimateRow) => e.createDate ?? "",
      render: (e: EstimateRow) => (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <div className="cell-main" style={{ fontWeight: 400 }}>
            {formatDate(e.createDate)}
          </div>
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      subHeader: "Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (e: EstimateRow) => Number(e.amount ?? 0),
      render: (e: EstimateRow) => {
        const st = displayEstimateStatus(e);
        return (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
            <div className="cell-main" style={{ fontWeight: 700, color: "#0d1b2a" }}>
              {moneyCode(e.amount, e.currencyCode ?? defaultCurrency())}
            </div>
            <div className="cell-sub" style={{ marginTop: 2 }}>
              <StatusBadge status={st} />
            </div>
          </div>
        );
      },
    },
  ];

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
        <h1 style={{ margin: 0 }}>Estimates and Proposals</h1>
        <div />
        <div className="actions" style={{ justifySelf: "end" }}>
          <Dropdown label="Create New...">
            <button onClick={() => navigate({ to: "/estimates/new" })}>
              <FilePlus size={15} /> Estimate
            </button>
            <button
              onClick={() =>
                navigate({ to: "/estimates/new", search: { type: "proposal" } as never })
              }
            >
              <FileCheck size={15} /> Proposal
            </button>
          </Dropdown>
        </div>
      </div>

      {
        <>
          {/* Dismissible Onboarding Banner */}
          <OnboardingBanner
            storageKey="fb-onboard-estimates"
            headline="Win More Work with Estimates and Proposals"
            columns={[
              {
                title: "Get Going with Estimates",
                description: "Learn how Estimates and fast approvals get you paid.",
                ctaLabel: "Create Estimate",
                illustration: "estimate-check",
                onCtaClick: () => navigate({ to: "/estimates/new" }),
              },
              {
                title: "One-Click Invoices",
                description: "Easily turn Estimates into Invoices with just a single click.",
                illustration: "estimate-convert",
              },
              {
                title: "Client-Winning Proposals",
                description: "Showcase your unique value to help win the work you deserve.",
                ctaLabel: "Create Proposal",
                illustration: "proposal-ribbon",
                onCtaClick: () =>
                  navigate({ to: "/estimates/new", search: { type: "proposal" } as never }),
              },
            ]}
          />

          {/* Recently Updated 4-Card Row */}
          {recent.length > 0 && (
            <RecentCardsSection title="Recently Updated">
              {recent.map((e) => {
                const raw = (e.rawJson ?? {}) as Raw;
                const clientObj = clientMap.get(e.clientSourceId ?? "");
                const orgName =
                  clientObj?.organization ||
                  names.get(e.clientSourceId ?? "") ||
                  (raw.current_organization as string) ||
                  (raw.organization as string) ||
                  "—";
                const contactFull = [
                  clientObj?.firstName ?? (raw.fname as string),
                  clientObj?.lastName ?? (raw.lname as string),
                ]
                  .filter(Boolean)
                  .join(" ");
                const st = displayEstimateStatus(e);

                return (
                  <RecentDocumentCard
                    key={e.sourceId}
                    documentNumber={e.estimateNumber ?? e.sourceId}
                    clientName={orgName}
                    contactName={contactFull && contactFull !== orgName ? contactFull : undefined}
                    issueDate={formatDate(e.createDate)}
                    amountFormatted={moneyCode(e.amount, e.currencyCode ?? defaultCurrency())}
                    status={st}
                    onClick={() =>
                      navigate({
                        to: "/estimates/$estimateId",
                        params: (p) => ({ ...p, estimateId: e.sourceId }),
                      })
                    }
                  />
                );
              })}
            </RecentCardsSection>
          )}

          {/* All Estimates and Proposals Table */}
          <DataTable<EstimateRow>
            title="All Estimates and Proposals"
            onQuickAdd={() => navigate({ to: "/estimates/new" })}
            rows={showArchived ? (archived.data ?? []) : filtered}
            columns={columns}
            rowKey={(e) => e.sourceId}
            loading={showArchived ? archived.isLoading : estimates.isLoading}
            emptyMessage={showArchived ? "No archived estimates or proposals." : undefined}
            onRowClick={(e) =>
              navigate({
                to: "/estimates/$estimateId",
                params: (p) => ({ ...p, estimateId: e.sourceId }),
              })
            }
            selectable={true}
            bulkActions={bulkActions}
            searchPlaceholder="Search"
            filterPredicate={(e, q) => {
              const raw = (e.rawJson ?? {}) as Raw;
              const cName =
                names.get(e.clientSourceId ?? "") ||
                (raw.current_organization as string) ||
                (raw.organization as string) ||
                "";
              const num = e.estimateNumber ?? e.sourceId ?? "";
              const desc = estimateDescription(e);
              const st = displayEstimateStatus(e);
              return [cName, num, desc, st, String(e.amount ?? "")].some((v) =>
                v.toLowerCase().includes(q.toLowerCase()),
              );
            }}
            advancedSearchContent={
              <div>
                <div
                  className="adv-grid"
                  style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12 }}
                >
                  <div className="field">
                    <label>Status</label>
                    <select
                      className="select"
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value)}
                    >
                      <option value="">All Statuses</option>
                      {ESTIMATE_STATUSES.map((s) => (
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
                      {CURRENCIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.value}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label>Document Type</label>
                    <select
                      className="select"
                      value={docTypeFilter}
                      onChange={(e) =>
                        setDocTypeFilter(e.target.value as "" | "estimate" | "proposal")
                      }
                    >
                      <option value="">Estimates & Proposals</option>
                      <option value="estimate">Estimates Only</option>
                      <option value="proposal">Proposals Only</option>
                    </select>
                  </div>
                </div>
                <div className="toolbar" style={{ marginTop: 12, justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setStatusFilter("");
                      setClientFilter("");
                      setCurrencyFilter("");
                      setDocTypeFilter("");
                    }}
                  >
                    Reset all
                  </button>
                </div>
              </div>
            }
            onEditRow={(e) =>
              navigate({
                to: "/estimates/$estimateId/edit",
                params: (p) => ({ ...p, estimateId: e.sourceId }),
              })
            }
            onDuplicateRow={(e) => duplicate(e)}
            onSendEmailRow={(e) => setEmailModalEst(e)}
            onArchiveRow={showArchived ? undefined : (e) => void lifecycle.archive([e])}
            onDeleteRow={(e) => void lifecycle.remove([e])}
            moreRowActions={
              showArchived
                ? [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (e) => void lifecycle.restore([e]),
                    },
                  ]
                : [
                    {
                      label: "Convert to Invoice",
                      icon: <FilePlus size={14} />,
                      onClick: (e) => convertToInvoice(e),
                    },
                    {
                      label: "Convert to Project",
                      icon: <FolderPlus size={14} />,
                      onClick: (e) =>
                        e.projectSourceId
                          ? navigate({
                              to: "/projects/$projectId",
                              params: (p) => ({ ...p, projectId: String(e.projectSourceId) }),
                            })
                          : setProjectModalEst(e),
                    },
                    {
                      label: "Mark as Accepted",
                      icon: <CheckCircle size={14} />,
                      onClick: (e) => markAsAccepted(e),
                    },
                  ]
            }
            resourceLabel="Estimates"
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
              {showArchived ? "Back to active estimates" : "View archived estimates and proposals"}
            </button>
          </div>
        </>
      }

      {projectModalEst ? (
        <ConvertToProjectModal
          estimate={projectModalEst}
          onClose={() => setProjectModalEst(null)}
        />
      ) : null}
      {emailModalEst && (
        <FbSendEmailModal
          open={true}
          onClose={() => setEmailModalEst(null)}
          documentType="Estimate"
          documentNumber={emailModalEst.estimateNumber ?? emailModalEst.sourceId}
          recipientEmail={clientMap.get(emailModalEst.clientSourceId ?? "")?.email ?? ""}
          clientSourceId={emailModalEst.clientSourceId}
          recipientName={emailGreetingName(clientMap.get(emailModalEst.clientSourceId ?? ""))}
          language={clientMap.get(emailModalEst.clientSourceId ?? "")?.language}
          amountFormatted={moneyCode(
            emailModalEst.amount,
            emailModalEst.currencyCode ?? defaultCurrency(),
          )}
          amount={emailModalEst.amount}
          currencyCode={emailModalEst.currencyCode ?? defaultCurrency()}
          onSent={async ({ to, cc, subject, message, attachPdf }) => {
            const sendRes = await postResourceAction(
              "estimates",
              emailModalEst.sourceId,
              "send_by_email",
              {
                to,
                cc,
                subject,
                message,
                attachPdf,
              },
            );
            qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

/* ============================================================================
 * ESTIMATE DETAIL PAGE (/estimates/$estimateId)
 * ========================================================================== */

export function EstimateDetailPage() {
  const { estimateId } = useParams({ from: "/estimates/$estimateId" });
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const { data, isLoading, error } = useResource<EstimateRow>("estimates", estimateId);
  const run = useRunAction();
  const clients = useResourceList<ClientRow>("clients");
  const auditLogs = useResourceList<GenericRow>("auditLogs");
  // Audited edits, deletions and restores, with the values before and after (#171).
  const recordChanges = useRecordChanges("estimates", estimateId, data ?? null);
  const createAuditLog = useCreateResource<GenericRow>("auditLogs");
  const lifecycle = useDocumentLifecycle("estimates");
  const update = useUpdateResource("estimates");
  const createEstimate = useCreateResource<EstimateRow>("estimates");
  const attachments = useDocumentAttachments("estimate", estimateId);

  const [showEmail, setShowEmail] = useState(false);
  const [showProject, setShowProject] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [commentText, setCommentText] = useState("");
  const currentUserName = useCurrentUserName();

  const taxNumbers = useDocumentTaxNumbers();
  if (isLoading) return <Loading />;
  if (!data?.data) {
    return (
      <NotFoundState
        title="Estimate not found"
        error={error}
        onBack={() => navigate({ to: "/estimates" })}
        backLabel="Back to estimates"
      />
    );
  }

  const est = data.data;
  const raw = (est.rawJson ?? {}) as Raw;
  const currency = est.currencyCode ?? defaultCurrency();
  const rawLines = (raw.lines as Raw[] | undefined) ?? [];
  const paperLines = mapRawLinesToPaperLines(raw);
  const isProposal = isProposalDocument(est as unknown as Raw);
  const sections = readProposalSections(est as unknown as Raw);
  const signature = (raw.signature ?? {}) as Raw;
  const acceptance = ["Accepted", "Invoiced"].includes(displayEstimateStatus(est))
    ? {
        name: String(signature.name ?? raw.acceptedBy ?? ""),
        at: String(signature.acceptedAt ?? raw.acceptedAt ?? est.updatedAt ?? ""),
        onBehalf: Boolean(raw.acceptedOnBehalfOfClient ?? signature.onBehalfOfClient),
      }
    : null;

  const clientRow = (clients.data ?? []).find((c) => c.sourceId === est.clientSourceId);
  const paperClient = mapClientRowToPaperClient(clientRow, raw);
  const clientName =
    paperClient?.organization ||
    paperClient?.contactName ||
    clientNameMap(clients.data).get(est.clientSourceId ?? "") ||
    "—";

  // Show the totals the server stored (same figures as the PDF and the client portal), never a recomputation.
  const stored = storedDocumentTotals(est.lines ?? rawLines, est, taxNumbers);
  const totalAmount = stored.total;

  const statusLabel = displayEstimateStatus(est);
  // The invoice this estimate was converted to (converting again is refused by the server).
  const convertedInvoiceId = (() => {
    const links = Array.isArray(raw.invoices) ? (raw.invoices as Raw[]) : [];
    const id = links.length > 0 ? links[links.length - 1].invoiceid : undefined;
    return id != null && id !== "" ? String(id) : null;
  })();
  const isConverted =
    Boolean(est.invoiced) || statusLabel === "Invoiced" || convertedInvoiceId != null;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["resource", "estimates", estimateId] });
    qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
    qc.invalidateQueries({ queryKey: ["resources", "auditLogs"] });
  };

  const setStatus = (status: string, label: string) =>
    run(async () => {
      if (status === "accepted") {
        await postResourceAction("estimates", est.sourceId, "accept", {
          onBehalfOfClient: true,
          actorName: currentUserName || undefined,
        });
      } else {
        await update.mutateAsync({ sourceId: est.sourceId, body: { status, uiStatus: status } });
      }
      refresh();
      toast(label, "success");
    }, "Couldn't update the status");

  const shareLink = async () => {
    let link: string;
    try {
      link = await fetchShareLink("estimates", est.sourceId);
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
      window.open(await fetchShareLink("estimates", est.sourceId), "_blank", "noopener");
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
    a.href = `/api/estimates/${encodeURIComponent(est.sourceId)}/pdf?download=1`;
    a.download = `Estimate-${est.estimateNumber ?? est.sourceId}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const convertToInvoice = () =>
    run(async () => {
      const res = await postResourceAction<{ data?: InvoiceRow }>(
        "estimates",
        est.sourceId,
        "convert_to_invoice",
      );
      qc.invalidateQueries({ queryKey: ["resources", "estimates"] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      toast("Estimate converted to invoice", "success");
      const id = res?.data?.sourceId;
      if (id) {
        navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
      }
    }, "Couldn't convert the estimate");

  const duplicate = () =>
    run(async () => {
      const r = await createEstimate.mutateAsync({
        clientSourceId: est.clientSourceId,
        currencyCode: currency,
        status: "draft",
        uiStatus: "draft",
        description: estimateDescription(est),
        notes: raw.notes,
        terms: raw.terms,
        ...copiedDocumentFields(est, raw),
        lines: rawLines.map((l) => ({
          name: l.name,
          description: l.description,
          qty: amt(l.qty ?? l.quantity ?? 1),
          unitCost: amt(l.unitCost ?? l.unit_cost ?? 0),
          ...copyLineTaxes(l),
        })),
      });
      toast("Estimate duplicated", "success");
      if (r.data?.sourceId) {
        navigate({
          to: "/estimates/$estimateId",
          params: (p) => ({ ...p, estimateId: r.data.sourceId }),
        });
      }
    }, "Couldn't duplicate the estimate");

  // History: only real events for this estimate (creation, acceptance, its own audit logs).
  const historyItems = sortHistory([
    ...(est.createDate
      ? [
          {
            sortKey: est.createDate,
            date: formatDate(est.createDate),
            actor: "",
            text: `${isProposal ? "Proposal" : "Estimate"} ${est.estimateNumber ?? est.sourceId} created for ${moneyCode(totalAmount, currency)}`,
          },
        ]
      : []),
    ...(acceptance && acceptance.at
      ? [
          {
            sortKey: acceptance.at,
            date: formatDate(acceptance.at),
            actor: acceptance.name,
            text: acceptance.onBehalf
              ? `Marked as accepted on behalf of the client`
              : `${isProposal ? "Proposal" : "Estimate"} accepted and signed`,
          },
        ]
      : []),
    ...recordChangeEvents(recordChanges),
    ...documentAuditEvents(auditLogs.data, "estimate", est.sourceId),
  ]);

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim()) return;
    const ok = await run(
      () =>
        createAuditLog.mutateAsync({
          category: "estimate_comment",
          title: commentText.trim(),
          description: commentText.trim(),
          createdAt: new Date().toISOString(),
          actorName: currentUserName || undefined,
          entityType: "estimate",
          entitySourceId: est.sourceId,
          estimateId: est.sourceId,
        }),
      "Couldn't add the comment",
    );
    if (!ok) return;
    setCommentText("");
    refresh();
    toast("Comment added to estimate history", "success");
  };

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Back Link */}
      <div style={{ marginBottom: 8 }}>
        <button
          type="button"
          className="back-link"
          onClick={() => navigate({ to: "/estimates" })}
          style={{ fontSize: 14, fontWeight: 600, color: "var(--accent)" }}
        >
          <ArrowLeft size={15} /> Estimates and Proposals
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
          {isProposal ? "Proposal" : "Estimate"} {est.estimateNumber ?? est.sourceId}
        </h1>

        <div className="actions" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <Dropdown label="More Actions">
            {!isConverted && (
              <button onClick={convertToInvoice}>
                <FilePlus size={15} /> Convert to Invoice
              </button>
            )}
            {est.projectSourceId ? (
              <button
                onClick={() =>
                  navigate({
                    to: "/projects/$projectId",
                    params: (p) => ({ ...p, projectId: String(est.projectSourceId) }),
                  })
                }
              >
                <FolderOpen size={15} /> View Project
              </button>
            ) : (
              <button onClick={() => setShowProject(true)}>
                <FolderPlus size={15} /> Convert to Project
              </button>
            )}
            <button onClick={() => setStatus("accepted", "Marked as accepted")}>
              <CheckCircle size={15} /> Mark as Accepted
            </button>
            <button onClick={() => setStatus("sent", "Marked as sent")}>
              <Send size={15} /> Mark as Sent
            </button>
            <button onClick={duplicate}>
              <Copy size={15} /> Duplicate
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
            {Number((est as unknown as Raw).visibilityState ?? 0) === 2 ? (
              <button
                onClick={async () => {
                  if (await lifecycle.restore([est])) refresh();
                }}
              >
                <RotateCcw size={15} /> Restore
              </button>
            ) : (
              <button
                onClick={async () => {
                  if (await lifecycle.archive([est])) navigate({ to: "/estimates" });
                }}
              >
                <Archive size={15} /> Archive
              </button>
            )}
            <button
              style={{ color: "var(--red)" }}
              onClick={async () => {
                if (await lifecycle.remove([est])) navigate({ to: "/estimates" });
              }}
            >
              <Trash2 size={15} /> Delete
            </button>
          </Dropdown>

          {isConverted ? (
            convertedInvoiceId ? (
              <button
                type="button"
                className="btn"
                title="This estimate has already been converted to an invoice"
                onClick={() =>
                  navigate({
                    to: "/invoices/$invoiceId",
                    params: (p) => ({ ...p, invoiceId: convertedInvoiceId }),
                  })
                }
              >
                <FilePlus size={15} /> View Invoice
              </button>
            ) : null
          ) : (
            <button type="button" className="btn" onClick={convertToInvoice}>
              <FilePlus size={15} /> Convert to Invoice
            </button>
          )}

          {statusLabel !== "Accepted" && statusLabel !== "Invoiced" && (
            <button
              type="button"
              className="btn"
              onClick={() => setStatus("accepted", "Marked as accepted")}
            >
              <CheckCircle size={15} /> Mark as Accepted
            </button>
          )}

          <button
            type="button"
            className="btn primary"
            style={{ padding: "8px 20px", fontWeight: 600 }}
            onClick={() =>
              navigate({ to: "/estimates/$estimateId/edit", params: (p) => ({ ...p, estimateId }) })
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
          marginBottom: 18,
        }}
      >
        <div className="ui-detail-banner-wrap" style={{ flex: 1, minWidth: 0 }}>
          <DocumentStatusBanner status={statusLabel} />
        </div>
        <button
          type="button"
          className="btn"
          title="Jump to History & Comments"
          onClick={() => {
            setHistoryOpen(true);
            document
              .getElementById("estimate-history-section")
              ?.scrollIntoView({ behavior: "smooth" });
          }}
          style={{ padding: "7px 11px", flexShrink: 0 }}
        >
          <MessageSquare size={16} />
        </button>
      </div>

      {/* Acceptance: a client signs on the public portal; staff can only record acceptance on the client's behalf. */}
      <section className="card pad" style={{ marginBottom: 20 }}>
        {acceptance ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              color: "#1d6f14",
              fontWeight: 600,
            }}
          >
            <CheckCircle size={18} />
            <span>
              {acceptance.onBehalf
                ? `Marked as accepted on behalf of the client${acceptance.name ? ` by ${acceptance.name}` : ""}`
                : `Accepted${acceptance.name ? ` and signed by ${acceptance.name}` : ""}`}
              {acceptance.at ? ` on ${formatDate(acceptance.at)}` : ""}
            </span>
          </div>
        ) : (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div style={{ fontSize: 13.5, color: "#213343" }}>
              {String(statusLabel).toLowerCase() === "draft"
                ? "This is a draft. Send it, or mark it as sent, before the client can accept it on the client portal."
                : "Waiting for the client to accept. Share the client portal link so they can review and sign."}
            </div>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                if (
                  !window.confirm(
                    `Mark this ${isProposal ? "proposal" : "estimate"} as accepted on behalf of ${clientName}? This is recorded as a staff action, not a client signature.`,
                  )
                )
                  return;
                try {
                  await postResourceAction("estimates", est.sourceId, "accept", {
                    onBehalfOfClient: true,
                    actorName: currentUserName || undefined,
                  });
                  await update.mutateAsync({
                    sourceId: est.sourceId,
                    body: {
                      acceptedOnBehalfOfClient: true,
                      acceptedBy: currentUserName || null,
                      acceptedAt: new Date().toISOString(),
                    },
                  });
                  refresh();
                  toast("Marked as accepted", "success");
                } catch (err) {
                  toast(
                    err instanceof Error ? err.message : "Couldn't update the estimate",
                    "error",
                  );
                }
              }}
            >
              Mark as accepted (on behalf of client)
            </button>
          </div>
        )}
      </section>

      {/* Skeuomorphic White Paper Document Sheet */}
      <div style={{ marginBottom: 28 }}>
        <PaperDocumentSheet
          data={{
            type: isProposal ? "proposal" : "estimate",
            documentNumber: est.estimateNumber ?? est.sourceId,
            status: statusLabel,
            issueDate: est.createDate ?? "",
            poNumber: (raw.po_number as string) || (raw.poNumber as string) || undefined,
            currencyCode: currency,
            client: paperClient,
            lines: paperLines,
            subtotal: stored.subtotal,
            discountPercent: Number(est.discountValue ?? raw.discount_value ?? 0) || undefined,
            discountAmount: stored.discountAmount,
            taxes: stored.taxes,
            total: totalAmount,
            ...documentDeposit(raw, totalAmount),
            ...documentStyle(raw),
            amountPaid: 0,
            amountDue: totalAmount,
            terms: (raw.terms as string) || undefined,
            notes: (raw.notes as string) || undefined,
            proposalSections: sections,
            acceptedAt: acceptance?.at || undefined,
            acceptedBy: acceptance?.name || undefined,
          }}
        />
      </div>

      {showProject ? (
        <ConvertToProjectModal estimate={est} onClose={() => setShowProject(false)} />
      ) : null}
      <DocumentAttachments kind="estimate" sourceId={est.sourceId} />
      <DocumentComments kind="estimate" sourceId={est.sourceId} />

      {/* Collapsible History and Comments Section showing all imported audit_logs */}
      <section id="estimate-history-section" className="card" style={{ marginBottom: 40 }}>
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
                placeholder="Write a comment or note on this estimate..."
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

      <FbSendEmailModal
        open={showEmail}
        onClose={() => setShowEmail(false)}
        documentType={isProposal ? "Proposal" : "Estimate"}
        documentNumber={est.estimateNumber ?? est.sourceId}
        recipientEmail={paperClient?.email || ""}
        clientSourceId={est.clientSourceId}
        recipientName={emailGreetingName(paperClient)}
        language={paperClient?.language}
        amountFormatted={moneyCode(totalAmount, currency)}
        amount={totalAmount}
        currencyCode={currency}
        attachmentCount={attachments.data?.length ?? 0}
        onSent={async ({ to, cc, subject, message, attachPdf, includeAttachments }) => {
          const sendRes = await postResourceAction("estimates", est.sourceId, "send_by_email", {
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
    </div>
  );
}
