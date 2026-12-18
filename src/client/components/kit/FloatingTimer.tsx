import { useEffect, useMemo, useState } from "react";
import { Check, Clock, Minimize2, Pause, Play, RotateCcw, X } from "lucide-react";
import { clientNameMap, useCreateResource, useResourceList } from "../../lib/api";
import type { ClientRow, GenericRow } from "../../lib/api";
import { useBusinessProfile } from "../../lib/business";
import { readStorage, writeStorage } from "../../lib/storage";
import { Select } from "../inputs";
import { useToast } from "../toast";

const STORAGE_KEY = "freshbos:timer:v2";
const LEGACY_STORAGE_KEY = "fb:floating-timer:v1";
const OPEN_EVENT = "freshbos:open-timer";

type StoredTimerState = {
  open: boolean;
  minimized: boolean;
  running: boolean;
  elapsedSec: number;
  startedAtMs: number | null;
  clientSourceId: string;
  projectSourceId: string;
  serviceSourceId: string;
  note: string;
  billable: boolean;
};

const DEFAULT_STATE: StoredTimerState = {
  open: false,
  minimized: false,
  running: false,
  elapsedSec: 0,
  startedAtMs: null,
  clientSourceId: "",
  projectSourceId: "",
  serviceSourceId: "",
  note: "",
  billable: true,
};

function loadTimerState(): StoredTimerState {
  const raw = readStorage(STORAGE_KEY, LEGACY_STORAGE_KEY);
  if (!raw) return DEFAULT_STATE;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredTimerState> & { serviceName?: string };
    const { serviceName: _legacyServiceName, ...rest } = parsed;
    return { ...DEFAULT_STATE, ...rest };
  } catch {
    return DEFAULT_STATE;
  }
}

/** Seconds accumulated by a running segment, folded into elapsedSec when the timer stops. */
function runningDelta(state: StoredTimerState, now = Date.now()): number {
  return state.running && state.startedAtMs
    ? Math.max(0, Math.floor((now - state.startedAtMs) / 1000))
    : 0;
}

/** Stop the timer without losing the running segment. */
function pauseState(prev: StoredTimerState): StoredTimerState {
  return {
    ...prev,
    running: false,
    elapsedSec: prev.elapsedSec + runningDelta(prev),
    startedAtMs: null,
  };
}

/** Wall-clock date-time (YYYY-MM-DDTHH:mm:ss, no offset) in the given IANA timezone. */
function localDateTime(timeZone: string, now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    const d = now;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
}

function projectClientId(p: GenericRow): string {
  const raw = (p.rawJson ?? {}) as Record<string, unknown>;
  return String(p.clientSourceId ?? raw.client_id ?? "");
}

export function formatHMS(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Trigger opening and optionally starting the persistent bottom-right timer from anywhere.
 */
export function openFloatingTimer(autoStart = false) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { autoStart } }));
}

/**
 * Persistent bottom-right floating timer widget:
 * Live `00:00:00` counter, Client/Project/Service picker, Note, Start/Pause, and Log Time CTA.
 */
export function FloatingTimer() {
  const toast = useToast();
  const [state, setState] = useState<StoredTimerState>(loadTimerState);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const { timezone } = useBusinessProfile();

  // Only load pickers while the timer panel is actually visible.
  const listsEnabled = state.open && !state.minimized;
  const { data: clients } = useResourceList<ClientRow>("clients", undefined, {
    enabled: listsEnabled,
  });
  const { data: projects } = useResourceList<GenericRow>("projects", undefined, {
    enabled: listsEnabled,
  });
  const { data: services } = useResourceList<GenericRow>("services", undefined, {
    enabled: listsEnabled,
  });
  const createTimeEntry = useCreateResource("timeEntries");

  const cMap = clientNameMap(clients);

  const clientOptions = useMemo(
    () =>
      (clients ?? []).map((c) => ({
        value: c.sourceId,
        label:
          c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          c.sourceId,
      })),
    [clients],
  );
  const visibleProjects = useMemo(
    () =>
      (projects ?? []).filter(
        (p) => !state.clientSourceId || projectClientId(p) === state.clientSourceId,
      ),
    [projects, state.clientSourceId],
  );

  // Persist state changes
  useEffect(() => {
    writeStorage(STORAGE_KEY, JSON.stringify(state));
  }, [state]);

  // Listen for the global open-timer event
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ autoStart?: boolean }>).detail;
      setState((prev) => {
        const shouldStart = detail?.autoStart && !prev.running;
        return {
          ...prev,
          open: true,
          minimized: false,
          running: shouldStart ? true : prev.running,
          startedAtMs: shouldStart ? Date.now() : prev.startedAtMs,
        };
      });
    };
    window.addEventListener(OPEN_EVENT, handler);
    return () => window.removeEventListener(OPEN_EVENT, handler);
  }, []);

  // Tick every second while running
  useEffect(() => {
    if (!state.running) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [state.running]);

  const liveSeconds = state.elapsedSec + runningDelta(state, nowMs);

  const toggleRun = () => {
    setState((prev) =>
      prev.running ? pauseState(prev) : { ...prev, running: true, startedAtMs: Date.now() },
    );
  };

  const resetTimer = () => {
    setState((prev) => ({
      ...prev,
      running: false,
      elapsedSec: 0,
      startedAtMs: null,
    }));
  };

  const handleLogTime = async () => {
    const duration = state.elapsedSec + runningDelta(state);
    if (duration <= 0) return;
    const project = (projects ?? []).find((p) => p.sourceId === state.projectSourceId);
    const clientSourceId = state.clientSourceId || (project ? projectClientId(project) : "");
    const clientName = clientSourceId ? cMap.get(clientSourceId) : undefined;
    const service = (services ?? []).find((s) => s.sourceId === state.serviceSourceId);
    const serviceName = service?.title ?? "";
    const startedAt = localDateTime(timezone, new Date(Date.now() - duration * 1000));

    try {
      await createTimeEntry.mutateAsync({
        title: state.note || serviceName || "Time entry",
        clientSourceId: clientSourceId || null,
        projectSourceId: state.projectSourceId || null,
        serviceSourceId: state.serviceSourceId || null,
        status: state.billable ? "unbilled" : "non-billable",
        duration,
        note: state.note,
        billable: state.billable,
        isLogged: true,
        startedAt,
        issueDate: startedAt.slice(0, 10),
        rawJson: {
          duration,
          note: state.note,
          billable: state.billable,
          service_name: serviceName || undefined,
          client_name: clientName,
          local_started_at: startedAt,
          is_logged: true,
        },
      });
      toast(`Logged ${formatHMS(duration)} to Time Tracking`, "success");
      setState((prev) => ({
        ...prev,
        running: false,
        elapsedSec: 0,
        startedAtMs: null,
        note: "",
      }));
    } catch (err) {
      toast(`Failed to log time: ${(err as Error).message}`, "error");
    }
  };

  if (!state.open) return null;

  if (state.minimized) {
    return (
      <button
        type="button"
        className="ui-floating-timer-pill"
        onClick={() => setState((prev) => ({ ...prev, minimized: false }))}
        title="Expand Timer"
      >
        <Clock size={15} style={{ color: state.running ? "#4ade80" : "#94a3b8" }} />
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatHMS(liveSeconds)}</span>
      </button>
    );
  }

  return (
    <aside className="ui-floating-timer" aria-label="Time Tracking Timer">
      <div
        style={{
          background: "var(--sidebar)",
          color: "#fff",
          padding: "10px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div
          style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 13.5 }}
        >
          <Clock size={16} />
          <span>Timer</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 2,
            }}
            title="Minimize"
            onClick={() => setState((prev) => ({ ...prev, minimized: true }))}
          >
            <Minimize2 size={14} />
          </button>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 2,
            }}
            title="Close timer (tracked time is kept)"
            onClick={() => setState((prev) => ({ ...pauseState(prev), open: false }))}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {/* Big Clock Readout + Controls */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "10px 12px",
          }}
        >
          <div
            style={{
              fontSize: 26,
              fontWeight: 800,
              color: "var(--ui-navy)",
              fontVariantNumeric: "tabular-nums",
              letterSpacing: "-0.02em",
            }}
          >
            {formatHMS(liveSeconds)}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn sm"
              onClick={resetTimer}
              title="Reset Timer"
              disabled={liveSeconds === 0 && !state.running}
            >
              <RotateCcw size={14} />
            </button>
            <button
              type="button"
              className={`btn sm ${state.running ? "" : "primary"}`}
              onClick={toggleRun}
            >
              {state.running ? (
                <>
                  <Pause size={14} /> Pause
                </>
              ) : (
                <>
                  <Play size={14} /> Start
                </>
              )}
            </button>
          </div>
        </div>

        {/* Client / Project Picker */}
        <div className="field">
          <label>Client</label>
          <Select
            searchable
            value={state.clientSourceId}
            placeholder="Select a client…"
            options={[{ value: "", label: "No client" }, ...clientOptions]}
            onChange={(v) =>
              setState((prev) => {
                const keepProject = (projects ?? []).some(
                  (p) => p.sourceId === prev.projectSourceId && (!v || projectClientId(p) === v),
                );
                return {
                  ...prev,
                  clientSourceId: v,
                  projectSourceId: keepProject ? prev.projectSourceId : "",
                };
              })
            }
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div className="field">
            <label>Project</label>
            <select
              className="select"
              value={state.projectSourceId}
              onChange={(e) => {
                const pid = e.target.value;
                // Choosing a project fills in its client.
                const project = (projects ?? []).find((p) => p.sourceId === pid);
                const cid = project ? projectClientId(project) : "";
                setState((prev) => ({
                  ...prev,
                  projectSourceId: pid,
                  clientSourceId: cid || prev.clientSourceId,
                }));
              }}
            >
              <option value="">Internal / None</option>
              {visibleProjects.map((p) => (
                <option key={p.sourceId} value={p.sourceId}>
                  {p.title || p.sourceId}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label>Service</label>
            <select
              className="select"
              value={state.serviceSourceId}
              onChange={(e) => setState((prev) => ({ ...prev, serviceSourceId: e.target.value }))}
            >
              <option value="">{(services ?? []).length ? "No service" : "No services yet"}</option>
              {(services ?? []).map((s) => (
                <option key={s.sourceId} value={s.sourceId}>
                  {s.title ?? s.sourceId}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="field">
          <label>Note</label>
          <input
            className="input"
            placeholder="What are you working on?"
            value={state.note}
            onChange={(e) => setState((prev) => ({ ...prev, note: e.target.value }))}
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 2,
          }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              className="ui-checkbox"
              checked={state.billable}
              onChange={(e) => setState((prev) => ({ ...prev, billable: e.target.checked }))}
            />
            <span>Billable</span>
          </label>

          <button
            type="button"
            className="btn primary sm"
            onClick={handleLogTime}
            disabled={createTimeEntry.isPending || liveSeconds <= 0}
            title={liveSeconds <= 0 ? "Start the timer to track time" : undefined}
          >
            <Check size={14} /> Log Time
          </button>
        </div>
      </div>
    </aside>
  );
}
