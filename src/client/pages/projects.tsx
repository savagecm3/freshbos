import { useMemo, useState } from "react";
import { BILLING_METHODS, normalizeBillingMethod } from "../../shared/time-rates";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  Calendar,
  ChevronDown,
  Clock,
  Edit2,
  FilePlus,
  Plus,
  RotateCcw,
  Trash2,
  User,
  X,
} from "lucide-react";
import {
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import { DocumentComments } from "./documents/comments";
import {
  FolderSubTabs,
  ListTable as DataTable,
  OnboardingBanner,
  StackedCell,
} from "../components/kit";
import type { ListColumn } from "../components/kit";
import { EmptyState, Loading, PageHeader, StatusBadge } from "../components/ui";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { formatDate, formatDuration, money, titleCase } from "../lib/format";
import { useToday } from "../lib/business";
import {
  memberDisplayName,
  timeEntryRights,
  useBaseCurrency,
  useCurrentUser,
  useInternalLabel,
  useUserNameMap,
} from "./ops/shared";
import {
  entryDate,
  entryIdentityId,
  entryIsBillable,
  entryIsBilled,
  entryNote,
  entryProjectId,
  entrySeconds,
  entryServiceId,
  projectBilledAmount,
  projectBudgetSeconds,
  projectClientId,
  projectDescription,
  projectDueDate,
  projectFixedPrice,
  projectHourlyRate,
  projectIsFlatRate,
  projectIsInternal,
  projectLoggedSeconds,
  projectManagerId,
  useProjectInvoicing,
} from "./ops/projects";

function projRaw(p: GenericRow): Raw {
  return (p.rawJson ?? {}) as Raw;
}

/** Parse "H:MM" or decimal hours into seconds. Returns 0 for blank/invalid input. */
function parseDurationInput(val: string): number {
  const t = val.trim();
  if (!t) return 0;
  if (t.includes(":")) {
    const [h, m] = t.split(":");
    const hn = Number(h || 0);
    const mn = Number(m || 0);
    if (!Number.isFinite(hn) || !Number.isFinite(mn)) return 0;
    return Math.round(hn * 3600 + mn * 60);
  }
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 3600) : 0;
}

export type ProjectStats = {
  loggedSeconds: number;
  loggedHours: number;
  budgetSeconds: number;
  budgetHours: number | null;
  unbilledSeconds: number;
  unbilledAmount: number;
  billedSeconds: number;
  entryCount: number;
};

function billingMethodLabel(method: string): string {
  const m = normalizeBillingMethod(method);
  return BILLING_METHODS.find((b) => b.value === m)?.label ?? "Project rate";
}

/** Hours to 2 decimals (54h 30m = 54.5), not rounded to whole hours. */
function hoursOf(seconds: number): number {
  return Math.round((seconds / 3600) * 100) / 100;
}

function computeProjectStatsMap(
  projects: GenericRow[],
  timeEntries: GenericRow[],
): Map<string, ProjectStats> {
  const map = new Map<string, ProjectStats>();

  for (const p of projects) {
    const budgetSec = projectBudgetSeconds(p);
    map.set(String(p.sourceId), {
      loggedSeconds: 0,
      loggedHours: 0,
      budgetSeconds: budgetSec,
      budgetHours: budgetSec > 0 ? hoursOf(budgetSec) : null,
      unbilledSeconds: 0,
      unbilledAmount: 0,
      billedSeconds: 0,
      entryCount: 0,
    });
  }

  for (const t of timeEntries) {
    const pid = entryProjectId(t);
    if (!pid) continue;
    let st = map.get(pid);
    if (!st) {
      st = {
        loggedSeconds: 0,
        loggedHours: 0,
        budgetSeconds: 0,
        budgetHours: null,
        unbilledSeconds: 0,
        unbilledAmount: 0,
        billedSeconds: 0,
        entryCount: 0,
      };
      map.set(pid, st);
    }
    const dur = entrySeconds(t);
    st.loggedSeconds += dur;
    st.entryCount += 1;

    const isBilled = entryIsBilled(t);
    const isBillable = entryIsBillable(t);
    if (isBilled) {
      st.billedSeconds += dur;
    } else if (isBillable) {
      st.unbilledSeconds += dur;
    }
  }

  for (const p of projects) {
    const st = map.get(String(p.sourceId));
    if (!st) continue;
    if (st.loggedSeconds === 0 && projectLoggedSeconds(p) > 0) {
      st.loggedSeconds = projectLoggedSeconds(p);
    }
    st.loggedHours = hoursOf(st.loggedSeconds);
    // Valued on the server with the shared rate rule (src/shared/time-rates.ts), like the dashboard.
    st.unbilledAmount = Number((p as { unbilledAmount?: number }).unbilledAmount ?? 0) || 0;
  }

  return map;
}

/** The list table counts 1 as archived and 2 as deleted; the API uses 2 archived, 1 deleted. */
function projectTableVisibility(p: GenericRow): number {
  const v = Number((p as { visibilityState?: number | null }).visibilityState ?? 0);
  return v === 2 ? 1 : v === 1 ? 2 : 0;
}

function HoursProgressBar({ stats }: { stats: ProjectStats }) {
  const { loggedHours, budgetHours } = stats;
  const hasBudget = budgetHours !== null && budgetHours > 0;
  const overBudget = hasBudget && loggedHours > budgetHours;
  const pct = hasBudget ? Math.min(100, Math.max(6, (loggedHours / budgetHours) * 100)) : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 115 }}>
      <div
        style={{
          width: 98,
          height: 6,
          borderRadius: 999,
          background: "#e2e8f0",
          overflow: "hidden",
        }}
      >
        {hasBudget && (
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              borderRadius: 999,
              background: overBudget ? "var(--red)" : "var(--green)",
              transition: "width 0.2s",
            }}
          />
        )}
      </div>
      <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.2 }}>
        {hasBudget ? `${loggedHours} of ${budgetHours} hours` : `${loggedHours} hours`}
      </div>
    </div>
  );
}

export function ProjectsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  // Employees and contractors work on their assigned projects but don't add new ones.
  const canList = useCanRequest();
  const canAddProject = canList("POST", "/api/resources/projects");
  const canCreateInvoices = canList("POST", "/api/resources/invoices");
  // Archived and deleted projects too, for the archived/deleted views (the table filters by visibility).
  const projects = useResourceList<GenericRow>("projects", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const clients = useResourceList<ClientRow>("clients");
  const timeEntries = useResourceList<GenericRow>("timeEntries");
  const services = useResourceList<GenericRow>("services");
  const delProject = useDeleteResource("projects");
  const updateProject = useUpdateResource("projects");
  const createProject = useCreateResource("projects");
  const createTimeEntry = useCreateResource("timeEntries");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();
  const invoicing = useProjectInvoicing({
    clients: clients.data,
    services: services.data,
    baseCurrency,
    today,
    toast,
  });

  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [dateFilterOpen, setDateFilterOpen] = useState(false);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [logTimeProject, setLogTimeProject] = useState<GenericRow | null>(null);
  const [logDuration, setLogDuration] = useState("");
  const [logServiceId, setLogServiceId] = useState("");
  const [logNote, setLogNote] = useState("");
  const [logDate, setLogDate] = useState("");
  const [logBillable, setLogBillable] = useState(true);

  const names = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const rows = projects.data ?? [];
  const statsMap = useMemo(
    () => computeProjectStatsMap(rows, timeEntries.data ?? []),
    [rows, timeEntries.data],
  );

  const clientName = (p: GenericRow) => {
    if (projectIsInternal(p)) return internalLabel;
    const cid = projectClientId(p);
    if (!cid) return internalLabel;
    return names.get(cid) ?? (p.clientName || "Unknown client");
  };

  const projectManagerName = (p: GenericRow) => {
    const r = projRaw(p);
    const id = projectManagerId(p);
    if (id && userNames.has(id)) return userNames.get(id) as string;
    if (r.project_manager_name) return String(r.project_manager_name);
    return memberDisplayName(userNames, currentUser, id, p.projectManagerName);
  };

  const dateFilteredRows = useMemo(() => {
    if (!dateFrom && !dateTo) return rows;
    return rows.filter((p) => {
      const r = projRaw(p);
      const d = String(r.due_date ?? p.dueDate ?? r.created_at ?? p.startDate ?? "").slice(0, 10);
      if (!d) return true;
      if (dateFrom && d < dateFrom) return false;
      if (dateTo && d > dateTo) return false;
      return true;
    });
  }, [rows, dateFrom, dateTo]);

  const duplicateProject = async (p: GenericRow) => {
    try {
      await createProject.mutateAsync({
        title: `${p.title ?? "Project"} (Copy)`,
        description: projectDescription(p),
        clientSourceId: projectIsInternal(p) ? null : projectClientId(p) || null,
        internal: projectIsInternal(p),
        projectType: projectIsFlatRate(p) ? "fixed_price" : "hourly_rate",
        billingMethod:
          (p as unknown as { billingMethod?: string | null }).billingMethod ?? undefined,
        fixedPriceAmount: projectFixedPrice(p) || undefined,
        rateAmount: projectHourlyRate(p) || undefined,
        budget: projectBudgetSeconds(p) || undefined,
        dueDate: projectDueDate(p) || undefined,
      });
      toast(`Duplicated "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not duplicate project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const archiveProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 2 } });
      toast(`Archived "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not archive project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const restoreProject = async (p: GenericRow) => {
    try {
      await updateProject.mutateAsync({ sourceId: p.sourceId, body: { visibilityState: 0 } });
      toast(`Restored "${p.title}"`, "success");
    } catch (err) {
      toast(
        `Could not restore project: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  const generateInvoice = async (p: GenericRow) => {
    const entries = (timeEntries.data ?? []).filter(
      (t) => entryProjectId(t) === String(p.sourceId),
    );
    const id = await invoicing.generate(p, entries);
    if (!id) return;
    if (canList("GET", `/api/resources/invoices/${id}`)) {
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: id }) });
    } else {
      toast("An owner or admin can review and send the draft invoice.", "default");
    }
  };

  const openLogTime = (p: GenericRow) => {
    setLogDate(today);
    setLogDuration("");
    setLogServiceId("");
    setLogNote("");
    setLogTimeProject(p);
  };

  const handleSaveQuickLogTime = async () => {
    if (!logTimeProject) return;
    const sec = parseDurationInput(logDuration);
    if (sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const date = logDate || today;
    const cid = projectClientId(logTimeProject);
    try {
      await createTimeEntry.mutateAsync({
        clientSourceId: cid || null,
        projectSourceId: logTimeProject.sourceId,
        serviceSourceId: logServiceId || null,
        duration: sec,
        note: logNote,
        billable: logBillable,
        billed: false,
        isLogged: true,
        identitySourceId: currentUser.id || null,
        startedAt: `${date}T12:00:00`,
      });
    } catch (err) {
      toast(`Could not log time: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    toast(`Logged ${formatDuration(sec)} to ${logTimeProject.title}`, "success");
    setLogTimeProject(null);
    setLogNote("");
  };

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "name",
      header: "Project Name",
      subHeader: "Client",
      sortable: true,
      sortValue: (p) => (p.title ?? "").toLowerCase(),
      render: (p) => (
        <StackedCell
          primary={
            <span
              style={{
                borderBottom: "1px dashed #64748b",
                paddingBottom: 1,
                fontWeight: 500,
                color: "var(--ui-navy)",
              }}
            >
              {p.title ?? "Untitled"}
            </span>
          }
          secondary={clientName(p)}
        />
      ),
    },
    {
      key: "manager",
      header: "Project Manager",
      sortable: true,
      sortValue: (p) => projectManagerName(p),
      render: (p) => (
        <span style={{ color: "var(--text)", fontSize: 13.5 }}>{projectManagerName(p)}</span>
      ),
    },
    {
      key: "hours",
      header: "Hours Logged",
      sortable: true,
      sortValue: (p) => statsMap.get(String(p.sourceId))?.loggedSeconds ?? 0,
      render: (p) => {
        const st = statsMap.get(String(p.sourceId)) ?? {
          loggedSeconds: 0,
          loggedHours: 0,
          budgetSeconds: 0,
          budgetHours: null,
          unbilledSeconds: 0,
          unbilledAmount: 0,
          billedSeconds: 0,
          entryCount: 0,
        };
        return <HoursProgressBar stats={st} />;
      },
    },
    {
      key: "unbilled",
      header: "Unbilled Hours / Amount",
      subHeader: "Last Invoice",
      sortable: true,
      sortValue: (p) => statsMap.get(String(p.sourceId))?.unbilledSeconds ?? 0,
      render: (p) => {
        const st = statsMap.get(String(p.sourceId));
        const unbilledSec = st?.unbilledSeconds ?? 0;
        const unbilledAmt = st?.unbilledAmount ?? 0;
        return (
          <div>
            <div style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
              {formatDuration(unbilledSec)}
              {unbilledAmt > 0
                ? ` (${money(unbilledAmt, (clients.data ?? []).find((c) => c.sourceId === projectClientId(p))?.currencyCode || baseCurrency)})`
                : ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "due",
      header: "Due Date",
      num: true,
      sortable: true,
      sortValue: (p) => projectDueDate(p) || String(p.endDate ?? ""),
      render: (p) => {
        const d = projectDueDate(p) || p.endDate;
        return <span className="muted">{d ? formatDate(d) : "—"}</span>;
      },
    },
  ];

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Projects</h1>
        </div>
        <div className="actions">
          {canAddProject && (
            <div className="dropdown" style={{ position: "relative" }}>
              <div className="btn-split">
                <button type="button" onClick={() => setCreateMenuOpen((v) => !v)}>
                  Create New ...
                </button>
                <button
                  type="button"
                  className="split-caret"
                  aria-label="Project type options"
                  onClick={() => setCreateMenuOpen((v) => !v)}
                >
                  <ChevronDown size={16} />
                </button>
              </div>
              {createMenuOpen && (
                <div
                  className="menu"
                  style={{ width: 280, padding: 8 }}
                  onClick={() => setCreateMenuOpen(false)}
                >
                  <button
                    type="button"
                    onClick={() => {
                      navigate({ to: "/projects/new", search: { type: "hourly_rate" } as never });
                    }}
                    style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}
                  >
                    <strong style={{ fontSize: 14, color: "var(--ui-navy)" }}>
                      Hourly Project
                    </strong>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      I’m charging by the hour for this project
                    </span>
                  </button>
                  <div className="sep" />
                  <button
                    type="button"
                    onClick={() => {
                      navigate({ to: "/projects/new", search: { type: "fixed_price" } as never });
                    }}
                    style={{ flexDirection: "column", alignItems: "flex-start", gap: 2 }}
                  >
                    <strong style={{ fontSize: 14, color: "var(--ui-navy)" }}>
                      Flat Rate Project
                    </strong>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      I’m charging a flat rate for this project
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <OnboardingBanner
        storageKey="projects-v1"
        headline="Scope Projects, Track Time and Get Paid Accurately"
        columns={[
          {
            illustration: "project-flask",
            title: "Get Started with Projects",
            description: "Set the budget for the project and track time against it.",
            ctaLabel: "Create a Project",
            onCtaClick: () => navigate({ to: "/projects/new" }),
          },
          {
            illustration: "project-team",
            title: "Assign a Project Manager",
            description:
              "Bring your team on board and choose who's responsible for keeping an eye on project progress.",
            ctaLabel: "Manage Team",
            onCtaClick: () => navigate({ to: "/team-members" }),
          },
          {
            illustration: "project-bill",
            title: "Easily Bill Your Client",
            description:
              "Create invoices in a few clicks to bill your client for time and expenses",
            ctaLabel: "Invoice Tracked Time",
            onCtaClick: () => navigate({ to: "/time-tracking" }),
          },
        ]}
      />

      <DataTable
        title="All Projects"
        resourceLabel="Projects"
        rows={dateFilteredRows}
        columns={columns}
        rowKey={(p) => p.sourceId}
        onRowClick={(p) =>
          navigate({
            to: "/projects/$projectId",
            params: (prev) => ({ ...prev, projectId: p.sourceId }),
          })
        }
        searchPlaceholder="Search"
        headerRightExtra={
          <div style={{ position: "relative" }}>
            <button
              type="button"
              className="btn sm"
              style={{
                borderRadius: 999,
                height: 36,
                padding: "0 14px",
                borderColor: dateFrom || dateTo ? "var(--accent)" : "#6b7c93",
                background: dateFrom || dateTo ? "var(--accent-soft)" : "#fff",
                color: dateFrom || dateTo ? "var(--accent)" : "var(--text)",
              }}
              onClick={() => setDateFilterOpen((v) => !v)}
              title="Choose a Date Range"
            >
              <Calendar size={14} />
              <span>
                {dateFrom || dateTo
                  ? `${dateFrom || "Start"} – ${dateTo || "End"}`
                  : "Choose a Date Range"}
              </span>
              <ChevronDown size={13} />
            </button>
            {dateFilterOpen && (
              <div
                className="menu"
                style={{ right: 0, top: "calc(100% + 6px)", width: 280, padding: 14 }}
              >
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10 }}>
                  Filter by Due / Start Date
                </div>
                <div className="field" style={{ marginBottom: 8 }}>
                  <label>Start Date</label>
                  <input
                    type="date"
                    className="input"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                  />
                </div>
                <div className="field" style={{ marginBottom: 12 }}>
                  <label>End Date</label>
                  <input
                    type="date"
                    className="input"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                  />
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ width: "auto" }}
                    onClick={() => {
                      setDateFrom("");
                      setDateTo("");
                      setDateFilterOpen(false);
                    }}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    className="btn primary sm"
                    style={{ width: "auto" }}
                    onClick={() => setDateFilterOpen(false)}
                  >
                    Apply
                  </button>
                </div>
              </div>
            )}
          </div>
        }
        filterPredicate={(p, q) =>
          [p.title, clientName(p), projectManagerName(p)].some((v) => v?.toLowerCase().includes(q))
        }
        filterFields={[
          {
            key: "client",
            label: "Client",
            type: "text",
            placeholder: "e.g. Acme Inc. or Internal",
            match: (p, val) => clientName(p).toLowerCase().includes(val.toLowerCase()),
          },
          {
            key: "budgetStatus",
            label: "Budget Status",
            type: "select",
            options: ["Over Budget", "Within Budget", "No Budget"],
            match: (p, val) => {
              const st = statsMap.get(String(p.sourceId));
              if (!st) return false;
              if (val === "Over Budget")
                return st.budgetHours !== null && st.loggedHours > st.budgetHours;
              if (val === "Within Budget")
                return st.budgetHours !== null && st.loggedHours <= st.budgetHours;
              if (val === "No Budget") return st.budgetHours === null;
              return true;
            },
          },
        ]}
        onEditRow={(p) =>
          navigate({
            to: "/projects/$projectId/edit",
            params: (pp) => ({ ...pp, projectId: p.sourceId }),
          })
        }
        onDuplicateRow={duplicateProject}
        onArchiveRow={archiveProject}
        onDeleteRow={async (p) => {
          if (
            !window.confirm(
              `Delete project "${p.title ?? "Untitled"}"? You can restore it later from the deleted view.`,
            )
          )
            return;
          try {
            await delProject.mutateAsync(p.sourceId);
            toast(`Deleted "${p.title}"`, "success");
          } catch (err) {
            toast(
              `Could not delete project: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          }
        }}
        onBulkDelete={async (rows) => {
          if (
            !window.confirm(
              `Delete ${rows.length} project(s)? You can restore them later from the deleted view.`,
            )
          )
            return;
          const results = await Promise.allSettled(
            rows.map((p) => delProject.mutateAsync(p.sourceId)),
          );
          const failed = results.filter((r) => r.status === "rejected").length;
          if (failed)
            toast(`Deleted ${rows.length - failed} project(s); ${failed} failed`, "error");
          else toast(`Deleted ${rows.length} project(s)`, "success");
        }}
        getVisibilityState={projectTableVisibility}
        moreRowActions={[
          {
            label: "Restore",
            icon: <RotateCcw size={14} />,
            isVisible: (p) => projectTableVisibility(p) !== 0,
            onClick: restoreProject,
          },
          {
            label: "Log Time",
            icon: <Clock size={14} />,
            isVisible: (p) => projectTableVisibility(p) === 0,
            onClick: openLogTime,
          },
          {
            label: "Generate Invoice",
            icon: <FilePlus size={14} />,
            // Roles with Invoices, and a project's own manager.
            isVisible: (p) =>
              projectTableVisibility(p) === 0 &&
              (canCreateInvoices || (!!currentUser.id && projectManagerId(p) === currentUser.id)),
            onClick: generateInvoice,
          },
        ]}
        loading={projects.isLoading}
        emptyMessage="No projects yet. Use “Create New” to start your first project."
      />

      {/* Quick Log Time Modal */}
      {logTimeProject && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(10, 31, 68, 0.45)",
            display: "grid",
            placeItems: "center",
            zIndex: 100,
          }}
          onClick={() => setLogTimeProject(null)}
        >
          <div
            className="card pad"
            style={{ width: 460, maxWidth: "calc(100vw - 32px)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 16,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 18 }}>Log Time — {logTimeProject.title}</h3>
              <button type="button" className="icon-btn" onClick={() => setLogTimeProject(null)}>
                <X size={16} />
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field">
                <label>Date</label>
                <input
                  type="date"
                  className="input"
                  value={logDate}
                  onChange={(e) => setLogDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Duration (H:MM)</label>
                <input
                  className="input"
                  value={logDuration}
                  onChange={(e) => setLogDuration(e.target.value)}
                  placeholder="H:MM"
                />
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>Service</label>
                <select
                  className="select"
                  value={logServiceId}
                  onChange={(e) => setLogServiceId(e.target.value)}
                >
                  <option value="">
                    {(services.data ?? []).length === 0 ? "No services yet" : "No service"}
                  </option>
                  {(services.data ?? []).map((s) => (
                    <option key={s.sourceId} value={s.sourceId}>
                      {s.title ?? s.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>Note</label>
                <textarea
                  className="input"
                  style={{ height: 72, padding: 10 }}
                  placeholder="What did you work on?"
                  value={logNote}
                  onChange={(e) => setLogNote(e.target.value)}
                />
              </div>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginTop: 16,
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={logBillable}
                  onChange={(e) => setLogBillable(e.target.checked)}
                />
                <span>Billable</span>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={() => setLogTimeProject(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleSaveQuickLogTime}
                  disabled={createTimeEntry.isPending}
                >
                  Save Entry
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function ProjectDetailPage() {
  const { projectId } = useParams({ from: "/projects/$projectId" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading } = useResource<GenericRow>("projects", projectId);
  const clients = useResourceList<ClientRow>("clients");
  const timeEntries = useResourceList<GenericRow>("timeEntries");
  const invoices = useResourceList<InvoiceRow>("invoices");
  const expenses = useExpenses();
  const servicesList = useResourceList<GenericRow>("services");
  const estimates = useResourceList<EstimateRow>("estimates");
  const projectFiles = useDocumentAttachments("project", projectId);
  const can = useCanRequest();

  const createTimeEntry = useCreateResource("timeEntries");
  const deleteTimeEntry = useDeleteResource("timeEntries");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();
  const invoicing = useProjectInvoicing({
    clients: clients.data,
    services: servicesList.data,
    baseCurrency,
    today,
    toast,
  });

  const [activeTab, setActiveTab] = useState<
    "time" | "services" | "invoices" | "estimates" | "expenses" | "files" | "discussion"
  >("time");
  const [showNewEntry, setShowNewEntry] = useState(false);
  const [newDate, setNewDate] = useState("");
  const [newServiceId, setNewServiceId] = useState("");
  const [newNote, setNewNote] = useState("");
  const [newDuration, setNewDuration] = useState("");
  const [newBillable, setNewBillable] = useState(true);

  const cMap = useMemo(() => clientNameMap(clients.data), [clients.data]);

  const serviceNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of servicesList.data ?? []) {
      m.set(String(s.sourceId), s.title ?? String(s.sourceId));
    }
    return m;
  }, [servicesList.data]);

  if (isLoading) return <Loading />;
  if (!data?.data) return <PageHeader title="Project not found" />;

  const project = data.data;
  const r = projRaw(project);
  const clientId = projectClientId(project);
  const clientRow = (clients.data ?? []).find((c) => c.sourceId === clientId);
  const currency = clientRow?.currencyCode || baseCurrency;
  const resolvedClientName =
    projectIsInternal(project) || !clientId
      ? internalLabel
      : (cMap.get(clientId) ?? (project.clientName || "Unknown client"));
  const pmId = projectManagerId(project);
  // The project manager and the members assigned to the project, names only (sent by the server).
  const projectTeam = Array.isArray(project.team) ? project.team : [];
  const managerName =
    (pmId && userNames.get(pmId)) ||
    (r.project_manager_name ? String(r.project_manager_name) : "") ||
    memberDisplayName(userNames, currentUser, pmId, project.projectManagerName);

  const effectiveProjectId = String(project.sourceId || projectId);
  const projTimes = (timeEntries.data ?? []).filter(
    (t) => entryProjectId(t) === effectiveProjectId,
  );

  const statsMap = computeProjectStatsMap([project], projTimes);
  const stats = statsMap.get(String(project.sourceId)) ?? {
    loggedSeconds: 0,
    loggedHours: 0,
    budgetSeconds: 0,
    budgetHours: null,
    unbilledSeconds: 0,
    unbilledAmount: 0,
    billedSeconds: 0,
    entryCount: 0,
  };

  const projectServices: Array<{ id: number | string; name: string; billable?: boolean }> =
    Array.isArray(r.services) && r.services.length > 0
      ? (r.services as Array<{ id: number | string; name: string; billable?: boolean }>)
      : (servicesList.data ?? []).map((s) => ({
          id: s.sourceId,
          name: s.title ?? s.sourceId,
          billable: true,
        }));

  // Only invoices billed from this project's time (or explicitly linked to the project).
  const projInvoiceIds = new Set(
    projTimes
      .map((t) => String(t.invoiceSourceId ?? (t.rawJson as Raw)?.invoice_id ?? ""))
      .filter(Boolean),
  );
  const projInvoices = (invoices.data ?? []).filter(
    (inv) =>
      projInvoiceIds.has(String(inv.sourceId)) ||
      String((inv.rawJson as Raw)?.project_id ?? "") === effectiveProjectId,
  );

  // Estimates converted to (or assigned to) this project.
  const projEstimates = (estimates.data ?? []).filter(
    (est) =>
      String((est as unknown as { projectSourceId?: string | null }).projectSourceId ?? "") ===
        effectiveProjectId && Number((est as unknown as Raw).visibilityState ?? 0) !== 1,
  );
  const showEstimates = can("GET", "/api/resources/estimates");
  const clientAccess = Boolean((project as unknown as { clientAccess?: boolean }).clientAccess);

  // /api/expenses returns raw table rows: the project is in the project_source_id column.
  const projExpenses = (expenses.data ?? []).filter((exp) => {
    const pid = (exp as { project_source_id?: string | null }).project_source_id;
    return Boolean(effectiveProjectId) && String(pid ?? "") === effectiveProjectId;
  });

  const billedAmount = projectBilledAmount(project);
  const isFlatRate = projectIsFlatRate(project);
  const rateOrPrice = isFlatRate ? projectFixedPrice(project) : projectHourlyRate(project);
  const billingMethod = String(
    (project as unknown as { billingMethod?: string | null }).billingMethod ??
      r.billing_method ??
      (isFlatRate ? "flat_rate" : "hourly_rate"),
  );
  const description = projectDescription(project);
  const dueDate = projectDueDate(project);

  const handleAddInlineTime = async () => {
    const sec = parseDurationInput(newDuration);
    if (sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const date = newDate || today;
    try {
      await createTimeEntry.mutateAsync({
        clientSourceId: clientId || null,
        projectSourceId: effectiveProjectId,
        serviceSourceId: newServiceId || null,
        duration: sec,
        note: newNote,
        billable: newBillable,
        billed: false,
        isLogged: true,
        identitySourceId: currentUser.id || null,
        startedAt: `${date}T12:00:00`,
      });
    } catch (err) {
      toast(`Could not log time: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    toast(`Logged ${formatDuration(sec)} to ${project.title}`, "success");
    setNewNote("");
    setNewDuration("");
    setShowNewEntry(false);
  };

  // Roles with Invoices, and this project's manager (FreshBooks: a project manager generates
  // invoices for their project). A manager without Invoices stays here: the draft is for an owner
  // or admin to review and send.
  const canInvoice =
    can("POST", "/api/resources/invoices") || Boolean(pmId && pmId === currentUser.id);
  const handleGenerateInvoice = async () => {
    const invId = await invoicing.generate(project, projTimes);
    if (!invId) return;
    if (can("GET", `/api/resources/invoices/${invId}`)) {
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: invId }) });
    } else {
      toast("An owner or admin can review and send the draft invoice.", "default");
    }
  };

  const hasBudget = stats.budgetHours !== null && stats.budgetHours > 0;
  const overBudget = hasBudget && stats.loggedHours > (stats.budgetHours ?? 0);

  return (
    <>
      <PageHeader
        title={project.title ?? "Project"}
        description={
          managerName
            ? `${resolvedClientName} · Project Manager: ${managerName}`
            : resolvedClientName
        }
        back={
          <button className="back-link" onClick={() => navigate({ to: "/projects" })}>
            <ArrowLeft size={15} /> Projects
          </button>
        }
        actions={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setActiveTab("time");
                setNewDate((d) => d || today);
                setShowNewEntry(true);
              }}
            >
              <Clock size={15} /> Log Time
            </button>
            <button
              type="button"
              className="btn"
              onClick={() =>
                navigate({
                  to: "/projects/$projectId/edit",
                  params: (p) => ({ ...p, projectId }),
                })
              }
            >
              <Edit2 size={15} /> Edit Project
            </button>
            {canInvoice ? (
              <button
                type="button"
                className="btn primary"
                onClick={handleGenerateInvoice}
                disabled={invoicing.busy}
              >
                <FilePlus size={15} /> Generate Invoice
              </button>
            ) : null}
          </>
        }
      />

      {/* Project Overview KPI Cards */}
      <div className="grid cols-4 mb">
        <div className="card stat-card">
          <div className="label">Hours Logged vs. Budget</div>
          <div
            className="value"
            style={{
              fontSize: 22,
              color: overBudget ? "var(--red)" : "var(--ui-navy)",
              marginTop: 6,
            }}
          >
            {hasBudget
              ? `${stats.loggedHours} of ${stats.budgetHours} hrs`
              : `${stats.loggedHours} hrs`}
          </div>
          <div style={{ marginTop: 8 }}>
            <HoursProgressBar stats={stats} />
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Unbilled Time</div>
          <div className="value" style={{ fontSize: 22, marginTop: 6 }}>
            {formatDuration(stats.unbilledSeconds)}
          </div>
          <div className="detail" style={{ marginTop: 6 }}>
            {isFlatRate ? "Flat rate" : `${money(stats.unbilledAmount, currency)} unbilled`} ·{" "}
            {formatDuration(stats.billedSeconds)} billed
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Billed Amount</div>
          <div className="value" style={{ fontSize: 22, marginTop: 6 }}>
            {money(billedAmount, currency)}
          </div>
          <div style={{ marginTop: 8 }}>
            <StatusBadge status={String(r.billed_status ?? "Active")} />
          </div>
        </div>

        <div className="card stat-card">
          <div className="label">Billing Method & Rate</div>
          <div className="value" style={{ fontSize: 20, color: "var(--ui-navy)", marginTop: 6 }}>
            {isFlatRate
              ? rateOrPrice > 0
                ? `${money(rateOrPrice, currency)} flat`
                : "Flat rate"
              : normalizeBillingMethod(billingMethod) === "project_rate" && rateOrPrice > 0
                ? `${money(rateOrPrice, currency)}/hr`
                : billingMethodLabel(billingMethod)}
          </div>
          {!isFlatRate && (
            <div className="detail" style={{ marginTop: 2 }}>
              {billingMethodLabel(billingMethod)}
            </div>
          )}
          <div
            className="detail"
            style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 6 }}
          >
            <User size={13} /> {managerName ? `${managerName} · ` : ""}
            {dueDate ? `Due ${formatDate(dueDate)}` : "Ongoing"}
          </div>
        </div>
      </div>

      {projectTeam.length ? (
        <section className="card pad mb" aria-label="Project team">
          <h3 style={{ marginTop: 0, marginBottom: 6 }}>Team</h3>
          <p className="muted" style={{ margin: 0 }}>
            {projectTeam.map((m) => m.name).join(", ")}
          </p>
        </section>
      ) : null}

      {description ? (
        <section className="card pad mb">
          <h3 style={{ marginTop: 0, marginBottom: 6 }}>Project Description</h3>
          <p className="muted" style={{ margin: 0 }}>
            {description}
          </p>
        </section>
      ) : null}

      <FolderSubTabs
        value={activeTab}
        onChange={setActiveTab}
        tabs={[
          { value: "time", label: "Time Entries", count: projTimes.length },
          { value: "services", label: "Services & Rates", count: projectServices.length },
          { value: "invoices", label: "Invoices", count: projInvoices.length },
          ...(showEstimates
            ? [{ value: "estimates" as const, label: "Estimates", count: projEstimates.length }]
            : []),
          { value: "expenses", label: "Expenses", count: projExpenses.length },
          { value: "files", label: "Files", count: projectFiles.data?.length ?? 0 },
          { value: "discussion", label: "Discussion" },
        ]}
      />

      {activeTab === "time" && (
        <section className="card">
          <div className="card-head">
            <h2>Time Entries ({projTimes.length})</h2>
            <div className="actions">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  setNewDate((d) => d || today);
                  setShowNewEntry((v) => !v);
                }}
              >
                <Plus size={14} /> New Time Entry
              </button>
            </div>
          </div>

          {showNewEntry && (
            <div
              style={{
                padding: 16,
                background: "#f8fafc",
                borderBottom: "1px solid var(--border)",
                display: "grid",
                gridTemplateColumns: "140px 180px 1fr 110px auto auto",
                gap: 10,
                alignItems: "end",
              }}
            >
              <div className="field">
                <label>Date</label>
                <input
                  type="date"
                  className="input"
                  value={newDate}
                  onChange={(e) => setNewDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Service</label>
                <select
                  className="select"
                  value={newServiceId}
                  onChange={(e) => setNewServiceId(e.target.value)}
                >
                  <option value="">No service</option>
                  {projectServices.map((s) => (
                    <option key={String(s.id)} value={String(s.id)}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Note</label>
                <input
                  className="input"
                  placeholder="Add a description of your work…"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Duration (H:MM)</label>
                <input
                  className="input"
                  value={newDuration}
                  onChange={(e) => setNewDuration(e.target.value)}
                  placeholder="H:MM"
                />
              </div>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 36,
                  fontSize: 13,
                }}
              >
                <input
                  type="checkbox"
                  className="ui-checkbox"
                  checked={newBillable}
                  onChange={(e) => setNewBillable(e.target.checked)}
                />
                Billable
              </label>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn primary sm"
                  style={{ height: 36 }}
                  onClick={handleAddInlineTime}
                  disabled={createTimeEntry.isPending}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 36 }}
                  onClick={() => setShowNewEntry(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {projTimes.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Team Member / Date</th>
                    <th>Service / Note</th>
                    <th className="num">Duration</th>
                    <th>Status</th>
                    <th style={{ width: 60 }} />
                  </tr>
                </thead>
                <tbody>
                  {projTimes.map((t) => {
                    const tr = (t.rawJson ?? {}) as Raw;
                    const sid = entryServiceId(t);
                    const svcName =
                      (tr.service_name as string) ||
                      (sid ? serviceNameById.get(sid) : undefined) ||
                      "No service";
                    const dur = entrySeconds(t);
                    const isBilled = entryIsBilled(t);
                    const isBillable = entryIsBillable(t);
                    const memberId = entryIdentityId(t);
                    const member = memberDisplayName(
                      userNames,
                      currentUser,
                      memberId,
                      t.memberName,
                    );
                    return (
                      <tr key={t.sourceId}>
                        <td>
                          <StackedCell primary={member} secondary={formatDate(entryDate(t))} />
                        </td>
                        <td>
                          <StackedCell primary={svcName} secondary={entryNote(t) || "No note"} />
                        </td>
                        <td className="num" style={{ fontWeight: 600 }}>
                          {formatDuration(dur)}
                        </td>
                        <td>
                          <StatusBadge
                            status={isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable"}
                          />
                        </td>
                        <td className="num">
                          {timeEntryRights(can, isBilled).canDelete ? (
                            <button
                              type="button"
                              className="btn ghost sm"
                              title="Delete time entry"
                              onClick={async () => {
                                if (!window.confirm("Delete this time entry?")) return;
                                try {
                                  await deleteTimeEntry.mutateAsync(t.sourceId);
                                  toast("Time entry deleted", "success");
                                } catch (err) {
                                  toast(
                                    `Could not delete entry: ${err instanceof Error ? err.message : String(err)}`,
                                    "error",
                                  );
                                }
                              }}
                            >
                              <Trash2 size={14} />
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No time entries logged for this project yet." />
          )}
        </section>
      )}

      {activeTab === "services" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Services & Rates ({projectServices.length})</h2>
          </div>
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Service Name</th>
                  <th>Service ID</th>
                  <th>Billable</th>
                  <th className="num">Hours Logged</th>
                </tr>
              </thead>
              <tbody>
                {projectServices.map((svc) => {
                  const svcSec = projTimes.reduce(
                    (acc, t) =>
                      entryServiceId(t) === String(svc.id) ? acc + entrySeconds(t) : acc,
                    0,
                  );
                  return (
                    <tr key={String(svc.id)} style={{ cursor: "default" }}>
                      <td className="cell-main">{svc.name}</td>
                      <td className="muted">#{svc.id}</td>
                      <td>
                        <StatusBadge
                          status={svc.billable !== false ? "Billable" : "Non-Billable"}
                        />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {formatDuration(svcSec)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {activeTab === "invoices" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Invoices ({projInvoices.length})</h2>
            <div className="actions">
              {canInvoice ? (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={handleGenerateInvoice}
                  disabled={invoicing.busy}
                >
                  <FilePlus size={14} /> Generate Invoice
                </button>
              ) : null}
            </div>
          </div>
          {projInvoices.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Invoice #</th>
                    <th>Issue Date</th>
                    <th>Status</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projInvoices.map((inv) => (
                    <tr
                      key={inv.sourceId}
                      onClick={() =>
                        navigate({
                          to: "/invoices/$invoiceId",
                          params: (pp) => ({ ...pp, invoiceId: inv.sourceId }),
                        })
                      }
                    >
                      <td className="cell-main">{inv.invoiceNumber ?? inv.sourceId}</td>
                      <td>{formatDate(inv.createDate)}</td>
                      <td>
                        <StatusBadge status={inv.paymentStatus ?? inv.status ?? "Draft"} />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(inv.amount, inv.currencyCode || undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No invoices linked to this project yet." />
          )}
        </section>
      )}

      {activeTab === "estimates" && (
        <section className="card">
          <div className="card-head">
            <h2>Estimates ({projEstimates.length})</h2>
          </div>
          {projEstimates.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Estimate</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projEstimates.map((est) => (
                    <tr
                      key={est.sourceId}
                      onClick={() =>
                        navigate({
                          to: "/estimates/$estimateId",
                          params: (pp) => ({ ...pp, estimateId: est.sourceId }),
                        })
                      }
                    >
                      <td>{est.estimateNumber ?? est.sourceId}</td>
                      <td>{formatDate(est.createDate)}</td>
                      <td>
                        <StatusBadge status={titleCase(String(est.uiStatus ?? est.status ?? ""))} />
                      </td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(est.amount, est.currencyCode || currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No estimates yet. Convert an estimate to this project from the estimate's More Actions menu." />
          )}
        </section>
      )}

      {activeTab === "files" && (
        <DocumentAttachments kind="project" sourceId={effectiveProjectId} />
      )}

      {activeTab === "discussion" && (
        <DocumentComments
          kind="project"
          sourceId={effectiveProjectId}
          clientAccess={clientAccess && !projectIsInternal(project) && Boolean(clientId)}
        />
      )}

      {activeTab === "expenses" && (
        <section className="card">
          <div className="card-head">
            <h2>Project Expenses ({projExpenses.length})</h2>
            <div className="actions">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => navigate({ to: "/expenses/new" })}
              >
                <Plus size={14} /> New Expense
              </button>
            </div>
          </div>
          {projExpenses.length ? (
            <div className="table-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant / Category</th>
                    <th>Notes</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {projExpenses.map((exp, idx) => (
                    <tr
                      key={exp.sourceId ?? exp.source_id ?? String(idx)}
                      style={{ cursor: "default" }}
                    >
                      <td>{formatDate(exp.date)}</td>
                      <td>
                        <StackedCell
                          primary={exp.vendor ?? "Expense"}
                          secondary={exp.category_name ?? "General"}
                        />
                      </td>
                      <td className="muted">{exp.notes || "—"}</td>
                      <td className="num" style={{ fontWeight: 600 }}>
                        {money(exp.amount, exp.currencyCode || exp.currency_code || undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState message="No expenses rebilled to this project yet." />
          )}
        </section>
      )}
    </>
  );
}
