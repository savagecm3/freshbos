import { useCallback, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  FilePlus,
  Play,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  apiSend,
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import {
  ListTable as DataTable,
  OnboardingBanner,
  SegmentedPillSwitch,
  StackedCell,
  openFloatingTimer,
} from "../components/kit";
import type { ListColumn } from "../components/kit";
import { Loading, StatusBadge } from "../components/ui";
import { useToast } from "../components/toast";
import { exportCsv } from "../lib/csv";
import { defaultLocale, formatDate, formatDuration, money } from "../lib/format";
import { useBusinessProfile, useToday } from "../lib/business";
import { FEEDBACK_URL } from "../../shared/app-info";
import { projectsForClient, runGenerateInvoice } from "./ops/projects";
import type { GenerateInvoiceResult } from "./ops/projects";
import { RATE_SOURCE_LABEL } from "../../shared/time-rates";
import type { RateSource } from "../../shared/time-rates";
import { useQuery } from "@tanstack/react-query";
import { useCanRequest } from "../lib/can";
import {
  memberDisplayName,
  timeEntryRights,
  useBaseCurrency,
  useCurrentUser,
  useInternalLabel,
  useUserNameMap,
} from "./ops/shared";
import { useSession } from "../lib/session";
import {
  TIME_INVOICE_FORMAT_LABEL,
  TIME_INVOICE_FORMATS,
  clockString,
  entryStartMinutes,
  startEndToEntry,
} from "../../shared/time-entry-times";
import type { TimeInvoiceFormat } from "../../shared/time-entry-times";

type ViewMode = "Day" | "Week" | "Month" | "All";

/** Short weekday names (Sunday first) in the business locale. */
function localDayNames(): string[] {
  const fmt = new Intl.DateTimeFormat(defaultLocale() || undefined, { weekday: "short" });
  // 2023-01-01 was a Sunday.
  return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2023, 0, 1 + i)));
}

function entryRaw(e: GenericRow): Raw {
  return (e.rawJson ?? {}) as Raw;
}

/** Time-entry list rows carry first-class columns in addition to the generic resource fields. */
type TimeEntryCols = {
  identitySourceId?: string | null;
  serviceSourceId?: string | null;
  duration?: number | null;
  billed?: boolean | number | null;
  billable?: boolean | number | null;
  note?: string | null;
};

function entryCols(e: GenericRow): TimeEntryCols {
  return e as unknown as TimeEntryCols;
}

function entryProjectId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(e.projectSourceId ?? r.project_id ?? "");
}

function entryClientId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(e.clientSourceId ?? r.client_id ?? "");
}

function entryServiceId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).serviceSourceId ?? r.service_id ?? "");
}

function entryIdentityId(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).identitySourceId ?? r.identity_id ?? "");
}

function entryIsBilled(e: GenericRow): boolean {
  const r = entryRaw(e);
  return Boolean(entryCols(e).billed ?? r.billed) || e.status === "billed";
}

/** Time applied to a retainer: billed by the retainer's fee, not on an invoice, so still editable. */
function entryOnRetainer(e: GenericRow): boolean {
  const r = entryRaw(e);
  const row = e as Raw;
  return Boolean(row.retainerId ?? r.retainer_id) && !(row.invoiceSourceId ?? r.invoice_id);
}

/** Billed on an invoice (or by hand): locked against edits and deletes. */
function entryIsLocked(e: GenericRow): boolean {
  return entryIsBilled(e) && !entryOnRetainer(e);
}

/** "Apply to retainer" for an entry being edited: on unless it was turned off. */
function entryAppliesToRetainer(e: GenericRow): boolean {
  return entryOnRetainer(e) || entryRaw(e).apply_to_retainer !== false;
}

function entryIsBillable(e: GenericRow): boolean {
  const r = entryRaw(e);
  const b = entryCols(e).billable ?? r.billable;
  return b !== false && b !== 0 && e.status !== "non-billable";
}

function entryNote(e: GenericRow): string {
  const r = entryRaw(e);
  return String(entryCols(e).note ?? r.note ?? "");
}

function entryDateISO(e: GenericRow): string {
  const r = entryRaw(e);
  const raw = String(
    r.local_started_at ?? r.started_at ?? e.startDate ?? e.issueDate ?? r.created_at ?? "",
  );
  return raw.slice(0, 10);
}

/** An entry's start, in minutes after midnight in the business timezone (null if it has none). */
function entryStartMin(e: GenericRow, timeZone: string): number | null {
  const r = entryRaw(e);
  return entryStartMinutes(
    String(r.started_at ?? e.startDate ?? r.local_started_at ?? ""),
    timeZone,
  );
}

/** "9:30 AM" (in the business locale) for minutes after midnight. */
function formatClock(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return new Date(2000, 0, 1, Math.floor(m / 60), m % 60).toLocaleTimeString(
    defaultLocale() || undefined,
    { hour: "numeric", minute: "2-digit" },
  );
}

function entryDurationSec(e: GenericRow): number {
  const r = entryRaw(e);
  return Number(entryCols(e).duration ?? r.duration ?? e.amount ?? 0) || 0;
}

function formatHMM(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  // Under a minute: don't show 0:00 for time that was logged.
  if (sec > 0 && sec < 60) return `0:00:${String(sec).padStart(2, "0")}`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}`;
}

/** Strict duration parser: "" -> 0, "1:30" / "0:90" / "1.5" -> seconds, anything else -> null. */
function parseDurationStrict(val: string): number | null {
  const trimmed = val.trim();
  if (!trimmed) return 0;
  const hms = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(trimmed);
  if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  // Minutes may run past 59 ("0:90" = 1:30).
  const hm = /^(\d+):(\d+)$/.exec(trimmed);
  if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60;
  if (/^\d*\.?\d+$/.test(trimmed)) return Math.round(Number(trimmed) * 3600);
  return null;
}

function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseISODate(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0);
  }
  return new Date(y, m - 1, d, 12, 0, 0);
}

function addDays(iso: string, delta: number): string {
  const d = parseISODate(iso);
  d.setDate(d.getDate() + delta);
  return toISODate(d);
}

function getWeekDays(anchorISO: string): Array<{
  iso: string;
  dayName: string;
  dayNum: number;
}> {
  const d = parseISODate(anchorISO);
  const dow = d.getDay(); // 0 = Sun
  const sun = new Date(d);
  sun.setDate(d.getDate() - dow);

  return Array.from({ length: 7 }, (_, i) => {
    const cur = new Date(sun);
    cur.setDate(sun.getDate() + i);
    return {
      iso: toISODate(cur),
      dayName: localDayNames()[i],
      dayNum: cur.getDate(),
    };
  });
}

function formatDayLabel(iso: string): string {
  const d = parseISODate(iso);
  return d.toLocaleDateString(defaultLocale() || undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** A name the API sends with a time entry (its project's or client's), or null. */
function entryName(e: GenericRow, key: "projectName" | "clientName"): string | null {
  const v = (e as Raw)[key];
  return typeof v === "string" && v ? v : null;
}

export function TimeTrackingPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const dateInputRef = useRef<HTMLInputElement>(null);

  const entriesQuery = useResourceList<GenericRow>("timeEntries");
  const projectsQuery = useResourceList<GenericRow>("projects");
  const clientsQuery = useResourceList<ClientRow>("clients");
  const servicesQuery = useResourceList<GenericRow>("services");
  const retainersQuery = useResourceList<GenericRow>("retainers");

  const createEntry = useCreateResource("timeEntries");
  const updateEntry = useUpdateResource("timeEntries");
  const deleteEntry = useDeleteResource("timeEntries");
  const can = useCanRequest();
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const qc = useQueryClient();

  const today = useToday();
  const business = useBusinessProfile();
  const baseCurrency = useBaseCurrency();
  const internalLabel = useInternalLabel();
  const currentUser = useCurrentUser();
  const userNames = useUserNameMap();
  const startEndMode = business.timeEntryFormat === "startEnd";

  const [view, setView] = useState<ViewMode>("Day");
  // Follows "today" in the business timezone until the user picks another date.
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const selectedDate = pickedDate ?? today;
  const setSelectedDate = useCallback(
    (v: string | ((d: string) => string)) =>
      setPickedDate((prev) => (typeof v === "function" ? v(prev ?? today) : v)),
    [today],
  );
  /** "" = all team members, otherwise a user/identity source id. */
  const [memberFilter, setMemberFilter] = useState<string>("");
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);

  // Inline "+ New Entry" form in Day/Month view
  const [showInlineNew, setShowInlineNew] = useState(false);
  const [newClientId, setNewClientId] = useState("");
  const [newProjectId, setNewProjectId] = useState("");
  const [newServiceId, setNewServiceId] = useState("");
  const [newNote, setNewNote] = useState("");
  const [newDuration, setNewDuration] = useState("");
  // Settings → Time Tracking → Track time as "Start and end times": the form asks for both (HH:MM).
  const [newStart, setNewStart] = useState("");
  const [newEnd, setNewEnd] = useState("");
  /** The start/end an edited entry opened with, so an untouched pair doesn't rewrite its duration. */
  const [editStartEnd, setEditStartEnd] = useState("");
  /** The date of the entry being edited (YYYY-MM-DD); the server keeps its time of day. */
  const [editDate, setEditDate] = useState("");
  const [newBillable, setNewBillable] = useState(true);
  const [newApplyToRetainer, setNewApplyToRetainer] = useState(true);
  // The same form edits an existing entry in place of its Day view row.
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);

  // Extra custom rows added in Week matrix view
  const [customWeekRows, setCustomWeekRows] = useState<
    Array<{ projectId: string; clientId: string; serviceId: string }>
  >([]);
  const [weekCellDrafts, setWeekCellDrafts] = useState<Record<string, string>>({});
  const [showAddRow, setShowAddRow] = useState(false);
  const [addRowProjectId, setAddRowProjectId] = useState("");
  const [addRowClientId, setAddRowClientId] = useState("");
  const [addRowServiceId, setAddRowServiceId] = useState("");

  // Generate Invoice Modal state
  const [showGenerateModal, setShowGenerateModal] = useState(false);
  const [genClientId, setGenClientId] = useState("");
  const [genProjectId, setGenProjectId] = useState("");
  const [genRate, setGenRate] = useState("");
  const [genBusy, setGenBusy] = useState(false);
  /** Entries picked in the All view: the modal bills exactly these. */
  const [genSelectedIds, setGenSelectedIds] = useState<string[] | null>(null);
  const [genRebill, setGenRebill] = useState(false);
  const [genFormat, setGenFormat] = useState<TimeInvoiceFormat>("detailed");
  const [copyingWeek, setCopyingWeek] = useState(false);

  const cMap = useMemo(() => clientNameMap(clientsQuery.data), [clientsQuery.data]);
  const sortedClients = useMemo(
    () =>
      [...(clientsQuery.data ?? [])].sort((a, b) =>
        (cMap.get(a.sourceId) ?? "").localeCompare(cMap.get(b.sourceId) ?? ""),
      ),
    [clientsQuery.data, cMap],
  );

  const projectMap = useMemo(() => {
    const m = new Map<string, GenericRow>();
    for (const p of projectsQuery.data ?? []) {
      m.set(String(p.sourceId), p);
    }
    return m;
  }, [projectsQuery.data]);

  const serviceMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of servicesQuery.data ?? []) {
      m.set(String(s.sourceId), s.title ?? String(s.sourceId));
    }
    return m;
  }, [servicesQuery.data]);

  const allEntries = useMemo(() => entriesQuery.data ?? [], [entriesQuery.data]);

  const resolveMemberName = (e: GenericRow): string => {
    const id = entryIdentityId(e);
    return memberDisplayName(userNames, currentUser, id, e.memberName);
  };

  // Team members that actually logged time (from each entry's own identity).
  const memberOptions = useMemo(() => {
    const ids = new Map<string, unknown>();
    for (const e of allEntries) {
      const id = entryIdentityId(e);
      if (id && !ids.get(id)) ids.set(id, e.memberName);
    }
    return Array.from(ids)
      .map(([id, serverName]) => ({
        id,
        name: memberDisplayName(userNames, currentUser, id, serverName),
      }))
      .map((m) => ({ ...m, name: m.name || `User ${m.id}` }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allEntries, userNames, currentUser.id, currentUser.name]);

  const filteredByMember = useMemo(() => {
    if (!memberFilter) return allEntries;
    return allEntries.filter((e) => entryIdentityId(e) === memberFilter);
  }, [allEntries, memberFilter]);

  const latestEntryDate = useMemo(() => {
    let max = "";
    for (const e of filteredByMember) {
      const iso = entryDateISO(e);
      if (iso && iso > max) max = iso;
    }
    return max;
  }, [filteredByMember]);

  // Map ISO date -> entries on that day
  const entriesByDate = useMemo(() => {
    const map = new Map<string, GenericRow[]>();
    for (const e of filteredByMember) {
      const iso = entryDateISO(e);
      if (!iso) continue;
      const list = map.get(iso) ?? [];
      list.push(e);
      map.set(iso, list);
    }
    return map;
  }, [filteredByMember]);

  const projectClientId = (pid: string): string => {
    const proj = projectMap.get(pid);
    const projRawObj = (proj?.rawJson ?? {}) as Raw;
    return String(proj?.clientSourceId ?? projRawObj.client_id ?? "");
  };

  /**
   * The retainer time for this client/project on `date` would draw down, or null (the control is
   * hidden then). Same rule as the server (src/server/repositories/retainer-usage.ts): a project's
   * time applies only when the project is set to; otherwise the client's active retainer.
   */
  const retainerFor = (clientId: string, projectId: string, date: string): GenericRow | null => {
    const live = (r: GenericRow | undefined) =>
      r &&
      Number((r as Raw).visibilityState ?? 0) === 0 &&
      String(r.status ?? "active").toLowerCase() === "active" &&
      (!r.startDate || String(r.startDate).slice(0, 10) <= date);
    const all = retainersQuery.data ?? [];
    if (projectId) {
      const proj = projectMap.get(projectId);
      if (proj) {
        const rid = String((proj as Raw).retainerId ?? "");
        const r = rid ? all.find((x) => x.sourceId === rid) : undefined;
        return live(r) ? r! : null;
      }
    }
    if (!clientId) return null;
    return all.find((r) => String(r.clientSourceId ?? "") === clientId && live(r)) ?? null;
  };

  const entryEffectiveClientId = (e: GenericRow): string =>
    entryClientId(e) ||
    projectClientId(entryProjectId(e)) ||
    String((e as Raw).projectClientSourceId ?? "");

  const resolveClientName = (e: GenericRow): string => {
    const r = entryRaw(e);
    const proj = projectMap.get(entryProjectId(e));
    const projRawObj = (proj?.rawJson ?? {}) as Raw;
    if (r.internal || projRawObj.internal) return internalLabel;
    if ((e as Raw).projectInternal) return internalLabel;
    const cid = entryEffectiveClientId(e);
    if (!cid) return internalLabel;
    // The API names the client on the entry too, for a project no longer in the member's list.
    return cMap.get(cid) ?? entryName(e, "clientName") ?? "Unknown client";
  };

  const resolveProjectName = (e: GenericRow): string => {
    const pid = entryProjectId(e);
    if (!pid) return "No Project";
    return projectMap.get(pid)?.title ?? entryName(e, "projectName") ?? "Unknown project";
  };

  const resolveServiceName = (e: GenericRow): string => {
    const r = entryRaw(e);
    if (r.service_name) return String(r.service_name);
    const sid = entryServiceId(e);
    if (!sid) return "No service";
    return serviceMap.get(sid) ?? "Unknown service";
  };

  const weekDays = useMemo(() => getWeekDays(selectedDate), [selectedDate]);

  const weekTotalSec = useMemo(() => {
    return weekDays.reduce((sum, wd) => {
      const dayEntries = entriesByDate.get(wd.iso) ?? [];
      return sum + dayEntries.reduce((s, e) => s + entryDurationSec(e), 0);
    }, 0);
  }, [weekDays, entriesByDate]);

  const dayEntries = useMemo(
    () => entriesByDate.get(selectedDate) ?? [],
    [entriesByDate, selectedDate],
  );

  const dayTotalSec = useMemo(
    () => dayEntries.reduce((s, e) => s + entryDurationSec(e), 0),
    [dayEntries],
  );

  /** Asks before a day goes past 24 hours of logged time (likely a typo). */
  const confirmDayTotal = (dayISO: string, addSec: number, excludeIds: string[] = []): boolean => {
    const others = (entriesByDate.get(dayISO) ?? [])
      .filter((e) => !excludeIds.includes(e.sourceId))
      .reduce((sum, e) => sum + entryDurationSec(e), 0);
    const total = others + addSec;
    if (total <= 24 * 3600) return true;
    return window.confirm(
      `That makes ${formatHMM(total)} logged on ${formatDayLabel(dayISO)}, more than 24 hours. Save anyway?`,
    );
  };

  const shiftDate = (dir: -1 | 1) => {
    if (view === "Day") {
      setSelectedDate((d) => addDays(d, dir));
    } else if (view === "Week") {
      setSelectedDate((d) => addDays(d, dir * 7));
    } else if (view === "Month") {
      const dt = parseISODate(selectedDate);
      dt.setMonth(dt.getMonth() + dir);
      setSelectedDate(toISODate(dt));
    }
  };

  const jumpToLatestEntry = () => {
    if (!latestEntryDate) {
      toast("No time entries logged yet");
      return;
    }
    setSelectedDate(latestEntryDate);
  };

  const handleCreateInlineEntry = async () => {
    const span = startEndMode ? startEndToEntry(selectedDate, newStart, newEnd) : null;
    if (span && "error" in span) {
      toast(span.error, "error");
      return;
    }
    const sec = span ? span.duration : parseDurationStrict(newDuration);
    if (sec === null || sec <= 0) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const effectiveClient = newClientId || (newProjectId ? projectClientId(newProjectId) : "");
    if (!confirmDayTotal(selectedDate, sec)) return;

    try {
      await createEntry.mutateAsync({
        clientSourceId: effectiveClient || null,
        projectSourceId: newProjectId || null,
        serviceSourceId: newServiceId || null,
        note: newNote,
        duration: sec,
        billable: newBillable,
        billed: false,
        ...(newBillable && retainerFor(effectiveClient, newProjectId, selectedDate)
          ? { applyToRetainer: newApplyToRetainer }
          : {}),
        isLogged: true,
        identitySourceId: currentUser.id || null,
        ...(span
          ? { date: selectedDate, startTime: newStart, endTime: newEnd }
          : { startedAt: `${selectedDate}T12:00:00` }),
      });
    } catch (err) {
      toast(
        `Could not save time entry: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    toast(`Logged ${formatHMM(sec)} on ${formatDayLabel(selectedDate)}`, "success");
    setNewNote("");
    setNewDuration("");
    setNewStart("");
    setNewEnd("");
    setShowInlineNew(false);
  };

  const clearEntryForm = () => {
    setNewClientId("");
    setNewProjectId("");
    setNewServiceId("");
    setNewNote("");
    setNewDuration("");
    setNewStart("");
    setNewEnd("");
    setEditStartEnd("");
    setNewBillable(true);
    setNewApplyToRetainer(true);
  };

  const toggleInlineNew = () => {
    if (editingEntryId) {
      setEditingEntryId(null);
      clearEntryForm();
      setShowInlineNew(true);
      return;
    }
    setShowInlineNew((v) => !v);
  };

  const rightsOf = (e: GenericRow) => timeEntryRights(can, entryIsLocked(e));
  const startEditEntry = (e: GenericRow) => {
    if (entryIsLocked(e)) {
      toast("This entry is on an invoice, so it can't be edited.", "error");
      return;
    }
    if (!rightsOf(e).canEdit) return;
    const date = entryDateISO(e);
    if (date) setSelectedDate(date);
    setView("Day");
    setShowInlineNew(false);
    setEditingEntryId(e.sourceId);
    setNewClientId(entryClientId(e));
    setNewProjectId(entryProjectId(e));
    setNewServiceId(entryServiceId(e));
    setNewNote(entryNote(e));
    setNewDuration(formatHMM(entryDurationSec(e)));
    const startMin = entryStartMin(e, business.timezone);
    const start = startMin === null ? "" : clockString(startMin);
    const end = startMin === null ? "" : clockString(startMin + entryDurationSec(e) / 60);
    setNewStart(start);
    setNewEnd(end);
    setEditStartEnd(`${start}-${end}`);
    setNewBillable(entryIsBillable(e));
    setNewApplyToRetainer(entryAppliesToRetainer(e));
    setEditDate(date ?? "");
  };

  const cancelEditEntry = () => {
    setEditingEntryId(null);
    clearEntryForm();
  };

  const handleSaveEditedEntry = async () => {
    const entry = allEntries.find((e) => e.sourceId === editingEntryId);
    if (!entry) return cancelEditEntry();
    // Start and end times: only sent when changed, so an untouched entry keeps its exact duration.
    const spanChanged = startEndMode && `${newStart}-${newEnd}` !== editStartEnd;
    if (spanChanged) {
      const span = startEndToEntry(editDate || entryDateISO(entry), newStart, newEnd);
      if ("error" in span) {
        toast(span.error, "error");
        return;
      }
    }
    const sec = parseDurationStrict(newDuration);
    if (!startEndMode && (sec === null || sec <= 0)) {
      toast("Enter a duration greater than zero (e.g. 1:30)", "error");
      return;
    }
    const effectiveClient = newClientId || (newProjectId ? projectClientId(newProjectId) : "");
    // The form shows whole minutes; resending an untouched H:MM would drop the entry's seconds.
    const durationChanged =
      !startEndMode && newDuration.trim() !== formatHMM(entryDurationSec(entry));
    const dateChanged = Boolean(editDate) && editDate !== entryDateISO(entry);

    try {
      await updateEntry.mutateAsync({
        sourceId: entry.sourceId,
        body: {
          clientSourceId: effectiveClient || null,
          projectSourceId: newProjectId || null,
          serviceSourceId: newServiceId || null,
          note: newNote,
          billable: newBillable,
          ...(newBillable &&
          retainerFor(
            effectiveClient,
            newProjectId,
            (dateChanged && editDate) || entryDateISO(entry),
          )
            ? { applyToRetainer: newApplyToRetainer }
            : {}),
          ...(durationChanged ? { duration: sec } : {}),
          ...(spanChanged
            ? { date: editDate || entryDateISO(entry), startTime: newStart, endTime: newEnd }
            : dateChanged
              ? { date: editDate }
              : {}),
        },
      });
    } catch (err) {
      toast(
        `Could not update time entry: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    toast("Time entry updated", "success");
    if (dateChanged) setSelectedDate(editDate);
    cancelEditEntry();
  };

  const renderEntryForm = (opts: {
    onSave: () => void;
    onCancel: () => void;
    saving: boolean;
    style?: CSSProperties;
  }) => (
    <div
      className="card pad"
      style={{
        margin: "6px 0 12px",
        background: "#f8fafc",
        display: "grid",
        gridTemplateColumns: `repeat(3, minmax(0, 1fr)) minmax(0, 1.4fr) ${editingEntryId ? "140px " : ""}${startEndMode ? "110px 110px" : "90px"} auto auto`,
        gap: 10,
        alignItems: "end",
        ...opts.style,
      }}
    >
      <div className="field">
        <label>Client</label>
        <select
          className="select"
          value={newClientId}
          onChange={(e) => {
            const cid = e.target.value;
            setNewClientId(cid);
            // A project of another client no longer fits.
            if (cid && newProjectId && projectClientId(newProjectId) !== cid) setNewProjectId("");
          }}
        >
          <option value="">{internalLabel}</option>
          {sortedClients.map((c) => (
            <option key={c.sourceId} value={c.sourceId}>
              {c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Project</label>
        <select
          className="select"
          value={newProjectId}
          onChange={(e) => setNewProjectId(e.target.value)}
        >
          <option value="">No Project</option>
          {projectsForClient(projectsQuery.data ?? [], newClientId).map((p) => (
            <option key={p.sourceId} value={p.sourceId}>
              {p.title ?? p.sourceId}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Service</label>
        <select
          className="select"
          value={newServiceId}
          onChange={(e) => setNewServiceId(e.target.value)}
        >
          <option value="">
            {(servicesQuery.data ?? []).length === 0 ? "No services yet" : "No service"}
          </option>
          {(servicesQuery.data ?? []).map((s) => (
            <option key={s.sourceId} value={s.sourceId}>
              {s.title ?? s.sourceId}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Note</label>
        <input
          className="input"
          placeholder="Add a note…"
          value={newNote}
          onChange={(e) => setNewNote(e.target.value)}
        />
      </div>
      {editingEntryId ? (
        <div className="field">
          <label htmlFor="time-entry-date">Date</label>
          <input
            id="time-entry-date"
            type="date"
            className="input"
            value={editDate}
            onChange={(e) => setEditDate(e.target.value)}
          />
        </div>
      ) : null}
      {startEndMode ? (
        <>
          <div className="field">
            <label htmlFor="time-entry-start">Start</label>
            <input
              id="time-entry-start"
              type="time"
              className="input"
              value={newStart}
              onChange={(e) => setNewStart(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="time-entry-end">End</label>
            <input
              id="time-entry-end"
              type="time"
              className="input"
              value={newEnd}
              onChange={(e) => setNewEnd(e.target.value)}
            />
          </div>
        </>
      ) : (
        <div className="field">
          <label>Time (H:MM)</label>
          <input
            className="input"
            value={newDuration}
            onChange={(e) => setNewDuration(e.target.value)}
            placeholder="H:MM"
          />
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: 10 }}>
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
        {newBillable &&
          retainerFor(
            newClientId || (newProjectId ? projectClientId(newProjectId) : ""),
            newProjectId,
            (editingEntryId && editDate) || selectedDate,
          ) && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                height: 36,
                fontSize: 13,
              }}
              title="Draws down the client's retainer hours instead of billing this time hourly"
            >
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={newApplyToRetainer}
                onChange={(e) => setNewApplyToRetainer(e.target.checked)}
              />
              Apply to retainer
            </label>
          )}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          type="button"
          className="btn primary sm"
          style={{ height: 36 }}
          onClick={opts.onSave}
          disabled={opts.saving}
        >
          Save
        </button>
        <button type="button" className="btn sm" style={{ height: 36 }} onClick={opts.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );

  const handleExportCsv = () => {
    exportCsv(
      "time-entries",
      filteredByMember.map((e) => {
        return {
          date: entryDateISO(e),
          teamMember: resolveMemberName(e),
          client: resolveClientName(e),
          project: resolveProjectName(e),
          service: resolveServiceName(e),
          note: entryNote(e),
          durationHMM: formatHMM(entryDurationSec(e)),
          hoursDecimal: (entryDurationSec(e) / 3600).toFixed(2),
          status: entryIsBilled(e) ? "Billed" : entryIsBillable(e) ? "Unbilled" : "Non-Billable",
        };
      }),
    );
    toast(`Exported ${filteredByMember.length} time entries to CSV`, "success");
  };

  // ---------- Week Matrix Rows ----------
  const weekMatrixRows = useMemo(() => {
    const keyMap = new Map<
      string,
      {
        rowId: string;
        projectId: string;
        clientId: string;
        serviceId: string;
        byDaySec: Record<string, number>;
        entriesByDay: Record<string, GenericRow[]>;
      }
    >();

    // Include any entries from the current week
    for (const wd of weekDays) {
      const list = entriesByDate.get(wd.iso) ?? [];
      for (const e of list) {
        const pid = entryProjectId(e);
        const cid = entryEffectiveClientId(e);
        const sid = entryServiceId(e);
        const key = `${pid}::${cid}::${sid}`;
        let item = keyMap.get(key);
        if (!item) {
          item = {
            rowId: key,
            projectId: pid,
            clientId: cid,
            serviceId: sid,
            byDaySec: {},
            entriesByDay: {},
          };
          keyMap.set(key, item);
        }
        item.byDaySec[wd.iso] = (item.byDaySec[wd.iso] ?? 0) + entryDurationSec(e);
        item.entriesByDay[wd.iso] = [...(item.entriesByDay[wd.iso] ?? []), e];
      }
    }

    // Include rows the user added with "Add Row"
    for (const cr of customWeekRows) {
      const key = `${cr.projectId}::${cr.clientId}::${cr.serviceId}`;
      if (!keyMap.has(key)) {
        keyMap.set(key, {
          rowId: key,
          projectId: cr.projectId,
          clientId: cr.clientId,
          serviceId: cr.serviceId,
          byDaySec: {},
          entriesByDay: {},
        });
      }
    }

    return Array.from(keyMap.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekDays, entriesByDate, customWeekRows, projectMap]);

  const handleWeekCellCommit = async (
    row: (typeof weekMatrixRows)[number],
    dayISO: string,
    rawText: string,
  ) => {
    const cellKey = `${row.rowId}::${dayISO}`;
    const clearDraft = () =>
      setWeekCellDrafts((prev) => {
        const next = { ...prev };
        delete next[cellKey];
        return next;
      });
    const newSec = parseDurationStrict(rawText);
    if (newSec === null) {
      toast(
        `"${rawText}" is not a valid duration. Use h:mm (e.g. 1:30) or hours (e.g. 1.5).`,
        "error",
      );
      clearDraft();
      return;
    }
    const existing = row.entriesByDay[dayISO] ?? [];
    const currentSec = row.byDaySec[dayISO] ?? 0;
    if (newSec === currentSec) {
      clearDraft();
      return;
    }
    if (existing.length > 1) {
      // A cell that sums several entries can't be edited as one value.
      toast("This day has several entries. Open the day and click an entry to edit it.", "error");
      clearDraft();
      return;
    }

    try {
      if (existing.length === 1) {
        const first = existing[0];
        if (newSec <= 0) {
          if (
            !window.confirm(
              `Delete the ${formatHMM(currentSec)} entry on ${formatDayLabel(dayISO)}?`,
            )
          ) {
            clearDraft();
            return;
          }
          await deleteEntry.mutateAsync(first.sourceId);
          toast(`Deleted entry on ${formatDayLabel(dayISO)}`, "success");
        } else {
          if (!confirmDayTotal(dayISO, newSec, [first.sourceId])) {
            clearDraft();
            return;
          }
          await updateEntry.mutateAsync({ sourceId: first.sourceId, body: { duration: newSec } });
          toast(`Updated ${formatDayLabel(dayISO)} to ${formatHMM(newSec)}`, "success");
        }
      } else if (newSec > 0) {
        if (!confirmDayTotal(dayISO, newSec)) {
          clearDraft();
          return;
        }
        await createEntry.mutateAsync({
          clientSourceId: row.clientId || null,
          projectSourceId: row.projectId || null,
          serviceSourceId: row.serviceId || null,
          duration: newSec,
          // Client work is billable; internal time (no client) is not.
          billable: Boolean(row.clientId),
          billed: false,
          isLogged: true,
          note: "",
          identitySourceId: currentUser.id || null,
          startedAt: `${dayISO}T12:00:00`,
        });
        toast(`Logged ${formatHMM(newSec)} on ${formatDayLabel(dayISO)}`, "success");
      }
      clearDraft();
    } catch (err) {
      toast(`Could not save time: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  /** Week view → Copy Previous Week: the server logs last week's time again in this (empty) week. */
  const handleCopyPreviousWeek = async () => {
    const who = memberFilter && memberFilter !== currentUser.id ? memberFilter : "";
    setCopyingWeek(true);
    try {
      const res = await apiSend<{ ok: boolean; copied?: number; skipped?: number; error?: string }>(
        "/api/resources/timeEntries/all/actions/copy_previous_week",
        "POST",
        { weekStart: weekDays[0].iso, ...(who ? { identitySourceId: who } : {}) },
      );
      await qc.invalidateQueries({ queryKey: ["resources"] });
      const n = res.copied ?? 0;
      toast(
        `Copied ${n} time ${n === 1 ? "entry" : "entries"} from the previous week` +
          (res.skipped
            ? ` (${res.skipped} on projects you're no longer assigned to were left out)`
            : ""),
        "success",
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setCopyingWeek(false);
    }
  };

  // ---------- Month Calendar Grid ----------
  const monthCalendar = useMemo(() => {
    const dt = parseISODate(selectedDate);
    const year = dt.getFullYear();
    const month = dt.getMonth();
    const firstOfMonth = new Date(year, month, 1, 12, 0, 0);
    const startOffset = firstOfMonth.getDay();
    const gridStart = new Date(year, month, 1 - startOffset, 12, 0, 0);

    const cells: Array<{
      iso: string;
      dayNum: number;
      inMonth: boolean;
      entries: GenericRow[];
      totalSec: number;
      billedSec: number;
      unbilledSec: number;
    }> = [];

    for (let i = 0; i < 35; i++) {
      const cur = new Date(gridStart);
      cur.setDate(gridStart.getDate() + i);
      const iso = toISODate(cur);
      const list = entriesByDate.get(iso) ?? [];
      let totalSec = 0;
      let billedSec = 0;
      let unbilledSec = 0;
      for (const e of list) {
        const d = entryDurationSec(e);
        totalSec += d;
        if (entryIsBilled(e)) billedSec += d;
        else unbilledSec += d;
      }
      cells.push({
        iso,
        dayNum: cur.getDate(),
        inMonth: cur.getMonth() === month,
        entries: list,
        totalSec,
        billedSec,
        unbilledSec,
      });
    }

    return {
      monthLabel: dt.toLocaleDateString(business.locale || undefined, {
        month: "long",
        year: "numeric",
      }),
      cells,
    };
  }, [selectedDate, entriesByDate, business.locale]);

  // ---------- All View Columns ----------
  const allColumns: ListColumn<GenericRow>[] = [
    {
      key: "date",
      header: "Team Member",
      subHeader: "Date",
      sortable: true,
      sortValue: (e) => entryDateISO(e),
      render: (e) => (
        <StackedCell primary={resolveMemberName(e)} secondary={formatDate(entryDateISO(e))} />
      ),
    },
    {
      key: "clientProject",
      header: "Client",
      subHeader: "Project",
      sortable: true,
      sortValue: (e) => resolveProjectName(e).toLowerCase(),
      render: (e) => (
        <StackedCell primary={resolveClientName(e)} secondary={resolveProjectName(e)} primaryHref />
      ),
    },
    {
      key: "serviceNote",
      header: "Service",
      subHeader: "Note",
      sortable: true,
      sortValue: (e) => resolveServiceName(e).toLowerCase(),
      render: (e) => (
        <StackedCell primary={resolveServiceName(e)} secondary={entryNote(e) || "—"} />
      ),
    },
    {
      key: "durationStatus",
      header: "Time",
      subHeader: "Status",
      num: true,
      sortable: true,
      sortValue: (e) => entryDurationSec(e),
      render: (e) => {
        const dur = entryDurationSec(e);
        const isBilled = entryIsBilled(e);
        const isBillable = entryIsBillable(e);
        const statusText = isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable";
        return (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "flex-end",
              gap: 4,
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "var(--ui-navy)",
                fontSize: 14,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {formatHMM(dur)}
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <StatusBadge status={statusText} />
              {e.invoiceSourceId && (
                <button
                  type="button"
                  className="ui-onboard-cta"
                  style={{ fontSize: 11.5 }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    navigate({
                      to: "/invoices/$invoiceId",
                      params: (pp) => ({ ...pp, invoiceId: String(e.invoiceSourceId) }),
                    });
                  }}
                >
                  #{e.invoiceSourceId}
                </button>
              )}
            </div>
          </div>
        );
      },
    },
  ];

  // Generate Invoice modal: the server values the time (generate_invoice with preview: true), with
  // the same rate rule as the dashboard and reports. A typed rate overrides hourly rates.
  const genClient = useMemo(
    () => (clientsQuery.data ?? []).find((c) => c.sourceId === genClientId),
    [clientsQuery.data, genClientId],
  );
  const genRateTrim = genRate.trim();
  const genRateNum = Number(genRateTrim);
  const genRateError =
    genRateTrim === ""
      ? ""
      : !Number.isFinite(genRateNum) || genRateNum <= 0
        ? "Enter a rate greater than zero, or leave it blank to use each entry's rate."
        : !/^\d+(\.\d{1,2})?$/.test(genRateTrim)
          ? "Use at most 2 decimals for the rate."
          : "";
  const genBody = useMemo(() => {
    const body: Record<string, unknown> = {};
    if (genSelectedIds) body.timeEntryIds = genSelectedIds;
    else {
      if (genClientId) body.clientSourceId = genClientId;
      if (genProjectId) body.projectSourceId = genProjectId;
    }
    if (genRateTrim && !genRateError) body.rate = genRateNum;
    if (genRebill) body.rebill = true;
    body.format = genFormat;
    return body;
  }, [
    genSelectedIds,
    genClientId,
    genProjectId,
    genRateTrim,
    genRateError,
    genRateNum,
    genRebill,
    genFormat,
  ]);
  const genReady = showGenerateModal && (Boolean(genSelectedIds?.length) || Boolean(genClientId));
  const genPreview = useQuery({
    enabled: genReady && !genRateError,
    queryKey: ["time-invoice-preview", genBody, entriesQuery.dataUpdatedAt],
    queryFn: () => runGenerateInvoice("timeEntries", "all", { ...genBody, preview: true }),
  });
  const preview: GenerateInvoiceResult["preview"] | undefined = genPreview.data?.ok
    ? genPreview.data.preview
    : undefined;
  const genCurrency = preview?.currencyCode || genClient?.currencyCode || baseCurrency;
  const genBlockReason = !genReady
    ? "Choose a client to invoice."
    : genRateError
      ? genRateError
      : genPreview.isLoading
        ? "Working out the total…"
        : genPreview.data && !genPreview.data.ok
          ? genPreview.data.error || "This time can't be invoiced."
          : preview && preview.lines.length === 0
            ? preview.alreadyBilled.length > 0
              ? "This flat-rate project was already billed. Tick “Bill it again” to bill it again."
              : "There is no unbilled billable time for this selection."
            : "";

  // Creating an invoice needs the Invoices module (employees and contractors don't have it).
  const canInvoice = useSession().state?.permissions.modules.invoices === true;
  const openGenerateModal = (selectedIds?: string[]) => {
    if (!canInvoice) {
      toast(
        "Your role can't create invoices. Ask an owner or admin to invoice this time.",
        "error",
      );
      return;
    }
    setGenSelectedIds(selectedIds && selectedIds.length > 0 ? selectedIds : null);
    setGenRebill(false);
    setShowGenerateModal(true);
  };

  const onGenProjectChange = (pid: string) => {
    setGenProjectId(pid);
    const cid = pid ? projectClientId(pid) : "";
    if (cid && !genClientId) setGenClientId(cid);
  };

  const handleGenerateInvoiceFromModal = async () => {
    if (genBlockReason) {
      toast(genBlockReason, "error");
      return;
    }
    setGenBusy(true);
    let res: GenerateInvoiceResult;
    try {
      res = await runGenerateInvoice("timeEntries", "all", genBody);
    } catch (err) {
      setGenBusy(false);
      toast(
        `Could not create invoice: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
    setGenBusy(false);
    if (!res.ok) {
      toast(res.error || "Could not create the invoice.", "error");
      return;
    }
    await qc.invalidateQueries({ queryKey: ["resources"] });
    await qc.invalidateQueries({ queryKey: ["dashboard"] });
    toast(`Draft invoice created from ${preview?.entriesCount ?? "the"} time entries`, "success");
    setShowGenerateModal(false);
    setGenSelectedIds(null);
    const invId = res.invoiceSourceId;
    if (invId)
      navigate({ to: "/invoices/$invoiceId", params: (pp) => ({ ...pp, invoiceId: invId }) });
  };

  return (
    <>
      {/* Header */}
      <div className="page-head" style={{ borderBottom: 0, marginBottom: 6, paddingBottom: 0 }}>
        <div>
          <h1>Time Tracking</h1>
        </div>
        <div className="actions" style={{ gap: 16 }}>
          <div className="dropdown" style={{ position: "relative" }}>
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                color: "var(--ui-navy)",
                fontWeight: 700,
                fontSize: 16,
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                cursor: "pointer",
              }}
              onClick={() => setMoreActionsOpen((v) => !v)}
            >
              <span>More Actions</span>
              <ChevronDown size={17} style={{ color: "var(--accent)" }} />
            </button>
            {moreActionsOpen && (
              <div className="menu" onClick={() => setMoreActionsOpen(false)}>
                <button type="button" onClick={handleExportCsv}>
                  <Download size={15} /> Export Time Entries (CSV)
                </button>
                <button type="button" onClick={() => openFloatingTimer(false)}>
                  <Clock size={15} /> Open Floating Timer
                </button>
                {latestEntryDate && (
                  <button type="button" onClick={jumpToLatestEntry}>
                    <Sparkles size={15} /> Jump to Latest Entry
                  </button>
                )}
              </div>
            )}
          </div>

          {canInvoice ? (
            <button type="button" className="btn primary" onClick={() => openGenerateModal()}>
              Generate Invoice
            </button>
          ) : null}
        </div>
      </div>

      {/* Centered Segmented Pill Switch: Day | Week | Month | All */}
      <SegmentedPillSwitch<ViewMode>
        options={["Day", "Week", "Month", "All"]}
        value={view}
        onChange={setView}
      />

      {/* 3-Column Illustrated Onboarding Banner */}
      <OnboardingBanner
        storageKey="time-tracking-v1"
        headline="Track Your Time and Get Paid For Every Minute"
        columns={[
          {
            illustration: "timer-clock",
            title: "Get Paid for All Your Time",
            description: "You can track time with the timer, or by logging time manually.",
            ctaLabel: "Start a Timer",
            onCtaClick: () => openFloatingTimer(true),
          },
          {
            illustration: "timer-convert",
            title: "Convert Time into Invoices",
            description: "Accurately bill your clients for the time you've worked.",
            ctaLabel: "Generate an Invoice",
            onCtaClick: () => openGenerateModal(),
          },
          {
            illustration: "timer-multi",
            title: "Track Everything for Everyone",
            description: "Don't miss a billable moment by staying on top of billable hours.",
            ctaLabel: "View All Entries",
            onCtaClick: () => setView("All"),
          },
        ]}
      />

      {/* Date Navigation & Team Member Filter (shown in Day, Week, Month views) */}
      {view !== "All" && (
        <div
          style={{
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "space-between",
            gap: 16,
            marginBottom: 14,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 28, height: 28 }}
              onClick={() => shiftDate(-1)}
              aria-label="Previous period"
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 28, height: 28 }}
              onClick={() => shiftDate(1)}
              aria-label="Next period"
            >
              <ChevronRight size={18} />
            </button>

            <span
              style={{
                fontSize: 16,
                fontWeight: 500,
                color: "var(--ui-navy)",
                marginLeft: 2,
              }}
            >
              {view === "Month"
                ? monthCalendar.monthLabel
                : view === "Week"
                  ? `${formatDayLabel(weekDays[0].iso)} – ${formatDayLabel(weekDays[6].iso)}`
                  : formatDayLabel(selectedDate)}
            </span>

            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <button
                type="button"
                className="icon-btn"
                title="Choose a Date"
                onClick={() =>
                  dateInputRef.current?.showPicker
                    ? dateInputRef.current.showPicker()
                    : dateInputRef.current?.focus()
                }
              >
                <Calendar size={16} />
              </button>
              <input
                ref={dateInputRef}
                type="date"
                value={selectedDate}
                onChange={(e) => {
                  if (e.target.value) setSelectedDate(e.target.value);
                }}
                style={{
                  position: "absolute",
                  opacity: 0,
                  width: 1,
                  height: 1,
                  pointerEvents: "none",
                }}
                aria-label="Choose a date"
              />
            </div>

            <button type="button" className="btn sm" onClick={() => setSelectedDate(today)}>
              Today
            </button>

            {latestEntryDate && latestEntryDate !== selectedDate && (
              <button
                type="button"
                className="btn sm"
                style={{
                  background: "var(--accent-soft)",
                  borderColor: "#9ec5fe",
                  color: "var(--accent)",
                }}
                onClick={jumpToLatestEntry}
                title="Jump to the most recent day with logged time"
              >
                <Sparkles size={13} /> Jump to Latest Entry
              </button>
            )}
          </div>

          {memberOptions.length > 1 && (
            <div className="field" style={{ minWidth: 230 }}>
              <label style={{ fontSize: 12, fontWeight: 500, color: "var(--text-muted)" }}>
                Hours Logged By
              </label>
              <select
                className="select"
                value={memberFilter}
                onChange={(e) => setMemberFilter(e.target.value)}
              >
                <option value="">All Team Members</option>
                {memberOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* ==================== 1. DAY VIEW ==================== */}
      {view === "Day" && (
        <section>
          {/* Connected 7-Column Week Strip + Total */}
          <div
            className="tt-week-strip"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, minmax(0, 1fr)) 140px",
              border: "1px solid #cbd5e1",
              borderRadius: 6,
              overflow: "hidden",
              background: "#eff3f8",
              marginBottom: 16,
            }}
          >
            {weekDays.map((wd) => {
              const isSelected = wd.iso === selectedDate;
              const list = entriesByDate.get(wd.iso) ?? [];
              const sec = list.reduce((s, e) => s + entryDurationSec(e), 0);
              return (
                <button
                  key={wd.iso}
                  type="button"
                  onClick={() => setSelectedDate(wd.iso)}
                  style={{
                    border: 0,
                    borderRight: "1px solid #cbd5e1",
                    background: isSelected ? "#cbd5e1" : "transparent",
                    padding: "8px 12px",
                    textAlign: "left",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                    transition: "background 0.12s",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 13.5 }}>
                    <strong style={{ color: "var(--ui-navy)" }}>{wd.dayName}</strong>
                    {isSelected ? (
                      <span
                        style={{
                          background: "var(--accent)",
                          color: "#ffffff",
                          fontWeight: 700,
                          fontSize: 12,
                          padding: "1px 6px",
                          borderRadius: 4,
                          lineHeight: 1.25,
                        }}
                      >
                        {wd.dayNum}
                      </span>
                    ) : (
                      <span style={{ color: "var(--text-muted)" }}>{wd.dayNum}</span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: 12.5,
                      color: sec > 0 ? "var(--ui-navy)" : "var(--text-muted)",
                      fontWeight: sec > 0 ? 600 : 400,
                    }}
                  >
                    {sec > 0 ? formatHMM(sec) : "—"}
                  </div>
                </button>
              );
            })}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                padding: "8px 14px",
                fontSize: 14,
                color: "var(--ui-navy)",
                fontWeight: 500,
              }}
            >
              Total: {formatHMM(weekTotalSec)}
            </div>
          </div>

          {/* Column Headers */}
          <div
            className="tt-day-head"
            style={{
              display: "grid",
              gridTemplateColumns: "220px 1fr 160px",
              padding: "8px 12px",
              borderBottom: "1px solid #cbd5e1",
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <div>
              Team Member / <strong style={{ color: "var(--ui-navy)" }}>Date ▲</strong>
            </div>
            <div>Client / Project / Service / Note</div>
            <div style={{ textAlign: "right" }}>Time / Status</div>
          </div>

          {/* Action Bar inside Table: Dashed [+ New Entry] + Bordered [▶ Start Timer] */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 180px",
              gap: 10,
              padding: "10px 6px",
            }}
          >
            <button
              type="button"
              className="ui-dashed-add-row"
              style={{ margin: 0, height: 38 }}
              onClick={toggleInlineNew}
            >
              <Plus size={16} />
              <span>New Entry</span>
            </button>
            <button
              type="button"
              className="btn"
              style={{
                height: 38,
                fontWeight: 700,
                color: "var(--ui-navy)",
                borderColor: "#8a99ad",
              }}
              onClick={() => openFloatingTimer(true)}
            >
              <Play size={14} style={{ fill: "#64748b", color: "#64748b" }} />
              <span>Start Timer</span>
            </button>
          </div>

          {/* Inline Entry Creation Row */}
          {showInlineNew &&
            renderEntryForm({
              onSave: handleCreateInlineEntry,
              onCancel: () => setShowInlineNew(false),
              saving: createEntry.isPending,
            })}

          {/* Day Entries List */}
          {dayEntries.length === 0 && !showInlineNew && (
            <p className="muted" style={{ padding: "14px 12px", margin: 0 }}>
              {allEntries.length === 0
                ? "You haven't tracked any time yet. Click “New Entry” to log time, or start the timer."
                : `No time logged on ${formatDayLabel(selectedDate)}.`}
            </p>
          )}
          {dayEntries.length > 0 && (
            <table className="tbl">
              <tbody>
                {dayEntries.map((e) => {
                  const dur = entryDurationSec(e);
                  const isBilled = entryIsBilled(e);
                  const isBillable = entryIsBillable(e);
                  const note = entryNote(e);
                  if (e.sourceId === editingEntryId) {
                    return (
                      <tr key={e.sourceId}>
                        <td colSpan={3} style={{ padding: 0 }}>
                          {renderEntryForm({
                            onSave: handleSaveEditedEntry,
                            onCancel: cancelEditEntry,
                            saving: updateEntry.isPending,
                            style: { margin: "6px 0" },
                          })}
                        </td>
                      </tr>
                    );
                  }
                  return (
                    <tr
                      key={e.sourceId}
                      tabIndex={0}
                      title={
                        entryIsLocked(e)
                          ? "On an invoice, so it can't be edited"
                          : rightsOf(e).canEdit
                            ? "Click to edit"
                            : undefined
                      }
                      style={{ cursor: rightsOf(e).canEdit ? "pointer" : "default" }}
                      onClick={() => startEditEntry(e)}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" && ev.target === ev.currentTarget) startEditEntry(e);
                      }}
                    >
                      <td style={{ width: 220 }}>
                        <StackedCell
                          primary={resolveMemberName(e)}
                          secondary={formatDate(entryDateISO(e))}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, color: "var(--ui-navy)" }}>
                          {resolveClientName(e)} — {resolveProjectName(e)}
                        </div>
                        <div className="cell-sub">
                          <strong>{resolveServiceName(e)}</strong>
                          {note ? ` · ${note}` : ""}
                        </div>
                      </td>
                      <td className="num" style={{ width: 180 }}>
                        <div
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 10,
                          }}
                        >
                          <div style={{ textAlign: "right" }}>
                            <div
                              style={{
                                fontWeight: 700,
                                fontSize: 14.5,
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {formatHMM(dur)}
                            </div>
                            {startEndMode && entryStartMin(e, business.timezone) !== null ? (
                              <div className="cell-sub" style={{ whiteSpace: "nowrap" }}>
                                {formatClock(entryStartMin(e, business.timezone)!)} –{" "}
                                {formatClock(entryStartMin(e, business.timezone)! + dur / 60)}
                              </div>
                            ) : null}
                            <StatusBadge
                              status={
                                isBilled ? "Billed" : isBillable ? "Unbilled" : "Non-Billable"
                              }
                            />
                          </div>
                          {rightsOf(e).canDelete ? (
                            <button
                              type="button"
                              className="btn ghost sm"
                              title="Delete entry"
                              onClick={async (ev) => {
                                ev.stopPropagation();
                                if (!window.confirm("Delete this time entry?")) return;
                                try {
                                  await deleteEntry.mutateAsync(e.sourceId);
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
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}

          {/* Gray Footer Bar: Daily Total: X:XX */}
          <div
            style={{
              background: "#f1f3f6",
              borderTop: "1px solid #cbd5e1",
              borderBottom: "1px solid #cbd5e1",
              padding: "12px 14px",
              textAlign: "right",
              fontSize: 14,
              color: "var(--ui-navy)",
              marginTop: 4,
            }}
          >
            Daily Total: {formatHMM(dayTotalSec)}
          </div>

          <div className="ui-share-feedback" style={{ marginTop: 40 }}>
            We’d like to hear your thoughts on how we can make Time Tracking better.{" "}
            <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
              Share Feedback
            </a>
          </div>
        </section>
      )}

      {/* ==================== 2. WEEK VIEW ==================== */}
      {view === "Week" && (
        <section className="card">
          <div className="card-head">
            <h2>Weekly Timesheet</h2>
            <div className="actions">
              <button
                type="button"
                className="btn sm"
                onClick={handleCopyPreviousWeek}
                disabled={copyingWeek || weekTotalSec > 0}
                title={
                  weekTotalSec > 0
                    ? "This week already has time. Copy the previous week into an empty week."
                    : "Log the previous week's time again this week, row by row"
                }
              >
                <Copy size={14} /> Copy Previous Week
              </button>
              <button type="button" className="btn sm" onClick={() => setShowAddRow((v) => !v)}>
                <Plus size={14} /> Add Row
              </button>
            </div>
          </div>

          {showAddRow && (
            <div
              className="pad"
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr auto",
                gap: 10,
                alignItems: "end",
                background: "#f8fafc",
                borderBottom: "1px solid var(--border)",
              }}
            >
              <div className="field">
                <label>Client</label>
                <select
                  className="select"
                  value={addRowClientId}
                  onChange={(e) => {
                    const cid = e.target.value;
                    setAddRowClientId(cid);
                    if (cid && addRowProjectId && projectClientId(addRowProjectId) !== cid)
                      setAddRowProjectId("");
                  }}
                >
                  <option value="">{internalLabel}</option>
                  {sortedClients.map((c) => (
                    <option key={c.sourceId} value={c.sourceId}>
                      {cMap.get(c.sourceId)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Project</label>
                <select
                  className="select"
                  value={addRowProjectId}
                  onChange={(e) => {
                    setAddRowProjectId(e.target.value);
                    const cid = e.target.value ? projectClientId(e.target.value) : "";
                    if (cid) setAddRowClientId(cid);
                  }}
                >
                  <option value="">No Project</option>
                  {projectsForClient(projectsQuery.data ?? [], addRowClientId).map((p) => (
                    <option key={p.sourceId} value={p.sourceId}>
                      {p.title ?? p.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Service</label>
                <select
                  className="select"
                  value={addRowServiceId}
                  onChange={(e) => setAddRowServiceId(e.target.value)}
                >
                  <option value="">No service</option>
                  {(servicesQuery.data ?? []).map((sv) => (
                    <option key={sv.sourceId} value={sv.sourceId}>
                      {sv.title ?? sv.sourceId}
                    </option>
                  ))}
                </select>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn primary sm"
                  style={{ height: 36 }}
                  onClick={() => {
                    setCustomWeekRows((prev) => [
                      ...prev,
                      {
                        projectId: addRowProjectId,
                        clientId: addRowClientId,
                        serviceId: addRowServiceId,
                      },
                    ]);
                    setShowAddRow(false);
                  }}
                >
                  Add
                </button>
                <button
                  type="button"
                  className="btn sm"
                  style={{ height: 36 }}
                  onClick={() => setShowAddRow(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th style={{ minWidth: 190 }}>Client / Project / Service</th>
                  {weekDays.map((wd) => (
                    <th key={wd.iso} className="num" style={{ width: 82 }}>
                      <div>
                        <strong>{wd.dayName}</strong> {wd.dayNum}
                      </div>
                    </th>
                  ))}
                  <th className="num" style={{ width: 96 }}>
                    Row Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {weekMatrixRows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="muted" style={{ padding: 18, textAlign: "center" }}>
                      No time logged this week. Use “Add Row” to pick a client, project and service,
                      then type hours into the days.
                    </td>
                  </tr>
                )}
                {weekMatrixRows.map((row) => {
                  const proj = row.projectId ? projectMap.get(row.projectId) : undefined;
                  const anyEntry = Object.values(row.entriesByDay).flat()[0];
                  const pName = row.projectId
                    ? (proj?.title ??
                      (anyEntry && entryName(anyEntry, "projectName")) ??
                      "Unknown project")
                    : "No Project";
                  const cName = row.clientId
                    ? (cMap.get(row.clientId) ??
                      (anyEntry && entryName(anyEntry, "clientName")) ??
                      "Unknown client")
                    : internalLabel;
                  const sName = row.serviceId
                    ? (serviceMap.get(row.serviceId) ?? "Unknown service")
                    : "No service";
                  const rowTotalSec = weekDays.reduce(
                    (s, wd) => s + (row.byDaySec[wd.iso] ?? 0),
                    0,
                  );

                  return (
                    <tr key={row.rowId} style={{ cursor: "default" }}>
                      <td>
                        <StackedCell
                          primary={`${cName} — ${pName}`}
                          secondary={`Service: ${sName}`}
                        />
                      </td>
                      {weekDays.map((wd) => {
                        const cellKey = `${row.rowId}::${wd.iso}`;
                        const existingSec = row.byDaySec[wd.iso] ?? 0;
                        const multi = (row.entriesByDay[wd.iso] ?? []).length > 1;
                        const displayVal =
                          weekCellDrafts[cellKey] !== undefined
                            ? weekCellDrafts[cellKey]
                            : existingSec > 0
                              ? formatHMM(existingSec)
                              : "";
                        return (
                          <td key={wd.iso} className="num">
                            <input
                              className="input"
                              style={{
                                width: 64,
                                height: 32,
                                textAlign: "right",
                                padding: "0 8px",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: existingSec > 0 ? 600 : 400,
                              }}
                              placeholder="0:00"
                              value={displayVal}
                              readOnly={multi}
                              title={
                                multi
                                  ? "Several entries on this day: edit them in Day view"
                                  : undefined
                              }
                              onChange={(e) =>
                                setWeekCellDrafts((prev) => ({
                                  ...prev,
                                  [cellKey]: e.target.value,
                                }))
                              }
                              onBlur={(e) => {
                                void handleWeekCellCommit(row, wd.iso, e.target.value);
                              }}
                            />
                          </td>
                        );
                      })}
                      <td
                        className="num"
                        style={{
                          fontWeight: 700,
                          fontVariantNumeric: "tabular-nums",
                          verticalAlign: "middle",
                        }}
                      >
                        {formatHMM(rowTotalSec)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr style={{ background: "#f1f3f6", fontWeight: 700 }}>
                  <td style={{ padding: "12px" }}>Daily Column Totals</td>
                  {weekDays.map((wd) => {
                    const colSec = (entriesByDate.get(wd.iso) ?? []).reduce(
                      (s, e) => s + entryDurationSec(e),
                      0,
                    );
                    return (
                      <td
                        key={wd.iso}
                        className="num"
                        style={{ padding: "12px", fontVariantNumeric: "tabular-nums" }}
                      >
                        {formatHMM(colSec)}
                      </td>
                    );
                  })}
                  <td
                    className="num"
                    style={{
                      padding: "12px",
                      color: "var(--accent)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {formatHMM(weekTotalSec)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </section>
      )}

      {/* ==================== 3. MONTH VIEW ==================== */}
      {view === "Month" && (
        <section>
          <div className="card" style={{ overflow: "hidden", marginBottom: 18 }}>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
                background: "#f1f5f9",
                borderBottom: "1px solid var(--border)",
              }}
            >
              {localDayNames().map((dn) => (
                <div
                  key={dn}
                  style={{
                    padding: "10px 12px",
                    fontSize: 12.5,
                    fontWeight: 700,
                    color: "var(--ui-navy)",
                    borderRight: "1px solid var(--border)",
                  }}
                >
                  {dn}
                </div>
              ))}
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(7, minmax(0, 1fr))",
              }}
            >
              {monthCalendar.cells.map((cell) => {
                const isSelected = cell.iso === selectedDate;
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    onClick={() => setSelectedDate(cell.iso)}
                    style={{
                      minHeight: 98,
                      padding: 10,
                      border: 0,
                      borderRight: "1px solid var(--border)",
                      borderBottom: "1px solid var(--border)",
                      background: isSelected
                        ? "var(--accent-soft)"
                        : cell.inMonth
                          ? "#ffffff"
                          : "#f8fafc",
                      textAlign: "left",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        width: "100%",
                      }}
                    >
                      <span
                        style={{
                          fontWeight: isSelected ? 700 : 500,
                          fontSize: 13,
                          color: isSelected
                            ? "#ffffff"
                            : cell.inMonth
                              ? "var(--ui-navy)"
                              : "var(--text-faint)",
                          background: isSelected ? "var(--accent)" : "transparent",
                          borderRadius: 4,
                          padding: isSelected ? "1px 6px" : 0,
                        }}
                      >
                        {cell.dayNum}
                      </span>
                      {cell.totalSec > 0 && (
                        <span className="badge blue" style={{ minWidth: 0, padding: "1px 7px" }}>
                          {formatHMM(cell.totalSec)}
                        </span>
                      )}
                    </div>

                    {cell.totalSec > 0 && (
                      <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 6 }}>
                        {cell.billedSec > 0 && (
                          <div style={{ color: "var(--green)", fontWeight: 600 }}>
                            Billed: {formatHMM(cell.billedSec)}
                          </div>
                        )}
                        {cell.unbilledSec > 0 && (
                          <div style={{ color: "var(--accent)", fontWeight: 600 }}>
                            Unbilled: {formatHMM(cell.unbilledSec)}
                          </div>
                        )}
                        <div
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            marginTop: 2,
                          }}
                        >
                          {resolveProjectName(cell.entries[0])}
                        </div>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected Day Details Drawer inside Month View */}
          <div className="card pad">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0 }}>
                Entries for {formatDayLabel(selectedDate)} ({formatHMM(dayTotalSec)})
              </h3>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setView("Day");
                    setShowInlineNew(true);
                  }}
                >
                  <Plus size={14} /> Log Time on This Day
                </button>
              </div>
            </div>
            {dayEntries.length > 0 ? (
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Client / Project</th>
                    <th>Service / Note</th>
                    <th className="num">Duration</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {dayEntries.map((e) => {
                    const isBilled = entryIsBilled(e);
                    return (
                      <tr
                        key={e.sourceId}
                        title={
                          entryIsLocked(e)
                            ? "On an invoice, so it can't be edited"
                            : rightsOf(e).canEdit
                              ? "Click to edit"
                              : undefined
                        }
                        style={{ cursor: rightsOf(e).canEdit ? "pointer" : "default" }}
                        onClick={() => startEditEntry(e)}
                      >
                        <td>
                          {resolveClientName(e)} — <strong>{resolveProjectName(e)}</strong>
                        </td>
                        <td>
                          {resolveServiceName(e)} ·{" "}
                          <span className="muted">{entryNote(e) || "—"}</span>
                        </td>
                        <td className="num" style={{ fontWeight: 700 }}>
                          {formatHMM(entryDurationSec(e))}
                        </td>
                        <td>
                          <StatusBadge status={isBilled ? "Billed" : "Unbilled"} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                No entries logged on {formatDayLabel(selectedDate)}. Click “Log Time on This Day” to
                add one.
              </p>
            )}
          </div>
        </section>
      )}

      {/* ==================== 4. ALL VIEW ==================== */}
      {view === "All" && (
        <DataTable
          title="All Time Entries"
          resourceLabel="Time Entries"
          rows={filteredByMember}
          columns={allColumns}
          rowKey={(e) => e.sourceId}
          onRowClick={startEditEntry}
          searchPlaceholder="Search note, client, or project"
          dashedAddRow={{
            label: "New Time Entry",
            onClick: () => {
              setView("Day");
              setShowInlineNew(true);
            },
          }}
          filterPredicate={(e, q) => {
            return [
              resolveClientName(e),
              resolveProjectName(e),
              resolveServiceName(e),
              entryNote(e),
              entryDateISO(e),
            ].some((s) => s.toLowerCase().includes(q));
          }}
          filterFields={[
            {
              key: "status",
              label: "Billing Status",
              type: "select",
              options: ["Billed", "Unbilled", "Billable", "Non-Billable"],
              match: (e, val) => {
                const isBilled = entryIsBilled(e);
                const isBillable = entryIsBillable(e);
                if (val === "Billed") return isBilled;
                if (val === "Unbilled") return !isBilled && isBillable;
                if (val === "Billable") return isBillable;
                if (val === "Non-Billable") return !isBillable;
                return true;
              },
            },
            {
              key: "project",
              label: "Project",
              type: "select",
              options: (projectsQuery.data ?? []).map((p) => ({
                value: p.sourceId,
                label: p.title ?? p.sourceId,
              })),
              match: (e, val) => entryProjectId(e) === val,
            },
          ]}
          bulkActions={[
            {
              label: "Mark as Billed",
              icon: <CheckCircle2 size={13} />,
              onClick: async (selected, clear) => {
                let failed = 0;
                for (const e of selected) {
                  try {
                    await updateEntry.mutateAsync({ sourceId: e.sourceId, body: { billed: true } });
                  } catch {
                    failed++;
                  }
                }
                if (failed)
                  toast(`${failed} of ${selected.length} entries could not be updated`, "error");
                else toast(`Marked ${selected.length} time entries as Billed`, "success");
                clear();
              },
            },
            {
              // Undo "Mark as Billed". Time on an invoice is released by removing it from the invoice.
              label: "Mark as Unbilled",
              icon: <CheckCircle2 size={13} />,
              onClick: async (selected, clear) => {
                const ids = selected.filter((e) => entryIsBilled(e)).map((e) => e.sourceId);
                if (!ids.length) {
                  toast("None of the selected entries are billed", "error");
                  return;
                }
                try {
                  const res = await apiSend<{ ok: boolean; error?: string }>(
                    `/api/resources/timeEntries/${encodeURIComponent(ids[0])}/actions/mark_unbilled`,
                    "POST",
                    { timeEntryIds: ids },
                  );
                  if (!res.ok)
                    throw new Error(res.error || "Couldn't mark the entries as unbilled");
                  toast(
                    `Marked ${ids.length} time ${ids.length === 1 ? "entry" : "entries"} as Unbilled`,
                    "success",
                  );
                } catch (err) {
                  toast(err instanceof Error ? err.message : String(err), "error");
                } finally {
                  await qc.invalidateQueries({ queryKey: ["resources"] });
                  clear();
                }
              },
            },
            {
              label: "Generate Invoice",
              icon: <FilePlus size={13} />,
              onClick: (selected, clear) => {
                // Bill exactly the selected entries.
                clear();
                openGenerateModal(selected.map((e) => e.sourceId));
              },
            },
            ...(can("DELETE", "/api/resources/timeEntries/_")
              ? [
                  {
                    label: "Delete",
                    icon: <Trash2 size={13} />,
                    danger: true,
                    onClick: async (selected: GenericRow[], clear: () => void) => {
                      const billed = selected.filter((e) => entryIsLocked(e)).length;
                      const deletable = selected.filter((e) => !entryIsLocked(e));
                      if (deletable.length === 0) {
                        toast(
                          "Billed time can't be deleted. Remove it from its invoice first.",
                          "error",
                        );
                        return;
                      }
                      if (
                        !window.confirm(
                          `Delete ${deletable.length} time entries? This cannot be undone.${billed ? ` ${billed} billed ${billed === 1 ? "entry is" : "entries are"} kept.` : ""}`,
                        )
                      )
                        return;
                      let failed = 0;
                      for (const e of deletable) {
                        try {
                          await deleteEntry.mutateAsync(e.sourceId);
                        } catch {
                          failed++;
                        }
                      }
                      if (failed)
                        toast(
                          `${failed} of ${deletable.length} entries could not be deleted`,
                          "error",
                        );
                      else
                        toast(
                          `Deleted ${deletable.length} time entries${billed ? `; ${billed} billed kept` : ""}`,
                          "success",
                        );
                      clear();
                    },
                  },
                ]
              : []),
          ]}
          onDeleteRow={
            can("DELETE", "/api/resources/timeEntries/_")
              ? async (e) => {
                  if (!window.confirm("Delete this time entry?")) return;
                  try {
                    await deleteEntry.mutateAsync(e.sourceId);
                    toast("Time entry deleted", "success");
                  } catch (err) {
                    toast(
                      `Could not delete entry: ${err instanceof Error ? err.message : String(err)}`,
                      "error",
                    );
                  }
                }
              : undefined
          }
          loading={entriesQuery.isLoading}
          emptyMessage="No time entries yet. Log time from Day view or start the timer."
        />
      )}

      {/* Generate Invoice Modal */}
      {showGenerateModal && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(10, 31, 68, 0.45)",
            display: "grid",
            placeItems: "center",
            zIndex: 100,
          }}
          onClick={() => setShowGenerateModal(false)}
        >
          <div
            className="card pad"
            style={{ width: 540, maxWidth: "calc(100vw - 32px)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 16,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 18 }}>Generate Invoice from Tracked Time</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setShowGenerateModal(false)}
              >
                <X size={16} />
              </button>
            </div>

            {genSelectedIds ? (
              <div
                className="notice"
                style={{
                  marginBottom: 12,
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 8,
                  alignItems: "center",
                }}
              >
                <span>
                  Billing the <strong>{genSelectedIds.length}</strong> selected time{" "}
                  {genSelectedIds.length === 1 ? "entry" : "entries"}.
                </span>
                <button type="button" className="btn sm" onClick={() => setGenSelectedIds(null)}>
                  Pick by client instead
                </button>
              </div>
            ) : (
              <div className="tt-gen-grid">
                <div className="field">
                  <label>Client</label>
                  <select
                    className="select"
                    value={genClientId}
                    onChange={(e) => setGenClientId(e.target.value)}
                  >
                    <option value="">Choose a client…</option>
                    {sortedClients.map((c) => (
                      <option key={c.sourceId} value={c.sourceId}>
                        {cMap.get(c.sourceId)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label>Project (Optional)</label>
                  <select
                    className="select"
                    value={genProjectId}
                    onChange={(e) => onGenProjectChange(e.target.value)}
                  >
                    <option value="">All Projects</option>
                    {(projectsQuery.data ?? [])
                      .filter((p) => !genClientId || projectClientId(p.sourceId) === genClientId)
                      .map((p) => (
                        <option key={p.sourceId} value={p.sourceId}>
                          {p.title ?? p.sourceId}
                        </option>
                      ))}
                  </select>
                </div>
              </div>
            )}

            <div className="field" style={{ marginTop: 12 }}>
              <label htmlFor="time-invoice-format">Invoice Format</label>
              <select
                id="time-invoice-format"
                className="select"
                value={genFormat}
                onChange={(e) => setGenFormat(e.target.value as TimeInvoiceFormat)}
              >
                {TIME_INVOICE_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {TIME_INVOICE_FORMAT_LABEL[f]}
                  </option>
                ))}
              </select>
            </div>

            <div className="field" style={{ marginTop: 12 }}>
              <label>Override Hourly Rate ({genCurrency}, optional)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                className="input"
                placeholder="Blank = each project's billing method"
                value={genRate}
                onChange={(e) => setGenRate(e.target.value)}
              />
            </div>

            <div
              style={{
                marginTop: 14,
                padding: 12,
                background: "#f8fafc",
                border: "1px solid var(--border)",
                borderRadius: 6,
                maxHeight: 220,
                overflowY: "auto",
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8 }}>
                Invoice Lines ({preview?.lines.length ?? 0})
              </div>
              {preview && preview.lines.length > 0 ? (
                preview.lines.map((l, i) => (
                  <div
                    key={i}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 10,
                      fontSize: 12.5,
                      padding: "4px 0",
                      borderBottom: "1px solid #e2e8f0",
                    }}
                  >
                    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                      <strong>{l.name}</strong> ·{" "}
                      <span style={{ whiteSpace: "pre-line" }}>{l.description}</span>
                      <span className="muted">
                        {" "}
                        (
                        {l.rateSource === "flat"
                          ? "flat rate"
                          : `${l.qty} h × ${money(l.unitCost, genCurrency)}, ${RATE_SOURCE_LABEL[l.rateSource as RateSource] ?? l.rateSource}`}
                        )
                      </span>
                    </span>
                    <strong style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                      {money(l.amount, genCurrency)}
                    </strong>
                  </div>
                ))
              ) : (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {genReady
                    ? genBlockReason || "No unbilled billable time for this client/project."
                    : "Choose a client to see their unbilled time."}
                </div>
              )}
              {preview && preview.alreadyBilled.length > 0 && (
                <label
                  style={{
                    display: "flex",
                    gap: 6,
                    marginTop: 8,
                    fontSize: 12.5,
                    alignItems: "flex-start",
                  }}
                >
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={genRebill}
                    onChange={(e) => setGenRebill(e.target.checked)}
                  />
                  <span>
                    {preview.alreadyBilled
                      .map(
                        (a) =>
                          `“${a.title}” (flat rate) was already billed ${money(Number(a.billedAmount), genCurrency)}`,
                      )
                      .join("; ")}
                    . Bill it again
                  </span>
                </label>
              )}
            </div>

            <div className="tt-gen-footer">
              <div style={{ fontSize: 13.5 }}>
                Invoice Total:{" "}
                <strong>
                  {preview && preview.lines.length > 0 ? money(preview.total, genCurrency) : "—"}
                </strong>
                {genBlockReason && preview?.lines.length !== 0 && (
                  <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                    {genBlockReason}
                  </div>
                )}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn" onClick={() => setShowGenerateModal(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={handleGenerateInvoiceFromModal}
                  disabled={genBusy || Boolean(genBlockReason)}
                  title={genBlockReason || undefined}
                >
                  Create Draft Invoice
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
