/**
 * MILEAGE (/mileage): Expenses → Mileage. Log business trips; each is valued at the CRA, HMRC or IRS
 * rate in effect on its date (or a custom rate) and recorded as an expense. Owners and admins edit
 * the rate tables, since the authorities change them every year. The Mileage report lists the trips
 * of a period (Reports → Mileage Report).
 *
 * FreshBooks parity: mileage tracking with country rates, km for Canada and miles for the US and UK,
 * and a Mileage Tracking report (support.freshbooks.com/hc/en-us/articles/360046621792).
 */
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { ListTable as DataTable } from "../components/kit";
import type { ListColumn } from "../components/kit";
import { Modal } from "../components/form-bits";
import { PageHeader } from "../components/ui";
import { useToast } from "../components/toast";
import { apiGet, apiSend, clientNameMap, useResourceList } from "../lib/api";
import type { ClientRow, GenericRow } from "../lib/api";
import { useToday } from "../lib/business";
import { formatDate, money } from "../lib/format";
import { CUSTOM_RATE_ID, periodFor } from "../../shared/mileage";
import type { MileageRatePeriod, MileageSettings, MileageUnit } from "../../shared/mileage";
import { currencyOptions, useBaseCurrency } from "./ops/shared";
import { projectsForClient } from "./ops/projects";
import { ExpensesSubTabs } from "./recurring-expenses";

export type MileageTrip = {
  source_id: string;
  date: string;
  distance: string;
  unit: MileageUnit;
  rate_id: string;
  rate: string;
  rate_breakdown: string | null;
  amount: string;
  currency_code: string;
  purpose: string | null;
  start_location: string | null;
  end_location: string | null;
  vehicle: string | null;
  client_source_id: string | null;
  project_source_id: string | null;
  category_source_id: string | null;
  category_name: string | null;
  billable: number;
  expense_source_id: string | null;
  expense_invoice_source_id: string | null;
  expense_status: number | null;
  driver_name: string | null;
};

type RatesResponse = { data: MileageSettings; canEdit: boolean };

const TRIPS_KEY = ["mileage-trips"];
const RATES_KEY = ["mileage-rates"];

function useMileageRates() {
  return useQuery({
    queryKey: RATES_KEY,
    queryFn: () => apiGet<RatesResponse>("/api/expenses/mileage/rates"),
  });
}

function tripInvoiced(t: MileageTrip): boolean {
  return Boolean(t.expense_invoice_source_id) || Number(t.expense_status ?? 0) >= 2;
}

export function MileagePage() {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const trips = useQuery({
    queryKey: TRIPS_KEY,
    queryFn: () => apiGet<{ data: MileageTrip[] }>("/api/expenses/mileage"),
  });
  const rates = useMileageRates();
  const clients = useResourceList<ClientRow>("clients");
  const clientMap = useMemo(() => clientNameMap(clients.data), [clients.data]);
  const [editing, setEditing] = useState<MileageTrip | "new" | null>(null);
  const rows = trips.data?.data ?? [];

  async function remove(t: MileageTrip) {
    if (!window.confirm("Delete this trip and its expense?")) return;
    try {
      await apiSend(`/api/expenses/mileage/${encodeURIComponent(t.source_id)}`, "DELETE");
      await qc.invalidateQueries({ queryKey: TRIPS_KEY });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast("Trip deleted", "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  const columns: ListColumn<MileageTrip>[] = [
    {
      key: "date",
      header: "Date / Purpose",
      width: "34%",
      sortable: true,
      sortValue: (t) => t.date,
      render: (t) => {
        const route = [t.start_location, t.end_location].filter(Boolean).join(" → ");
        return (
          <div>
            <div className="ui-cell-primary">{formatDate(t.date)}</div>
            <div className="ui-cell-sub">
              {[t.purpose, route].filter(Boolean).join(" · ") || "Business trip"}
            </div>
          </div>
        );
      },
    },
    {
      key: "driver",
      header: "Driver / Client",
      width: "22%",
      render: (t) => (
        <div>
          <div className="ui-cell-primary">{t.driver_name || "—"}</div>
          <div className="ui-cell-sub">
            {t.client_source_id ? (clientMap.get(t.client_source_id) ?? "Client") : "No client"}
            {t.vehicle ? ` · ${t.vehicle}` : ""}
          </div>
        </div>
      ),
    },
    {
      key: "distance",
      header: "Distance / Rate",
      width: "24%",
      sortable: true,
      sortValue: (t) => Number(t.distance),
      render: (t) => (
        <div>
          <div className="ui-cell-primary">
            {Number(t.distance)} {t.unit}
          </div>
          <div className="ui-cell-sub">{t.rate_breakdown ?? `${t.rate}/${t.unit}`}</div>
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount",
      width: "20%",
      num: true,
      sortable: true,
      sortValue: (t) => Number(t.amount),
      render: (t) => (
        <div style={{ textAlign: "right" }}>
          <div className="ui-cell-amount">
            {money(Number(t.amount), t.currency_code)} {t.currency_code}
          </div>
          <div className="ui-cell-sub">
            {!t.expense_source_id
              ? "No expense"
              : tripInvoiced(t)
                ? "Invoiced"
                : t.billable
                  ? "Billable expense"
                  : "Expense"}
          </div>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Expenses"
        actions={
          <>
            <button
              type="button"
              className="btn"
              onClick={() =>
                navigate({ to: "/reports/$reportId", params: { reportId: "mileage" } })
              }
            >
              Mileage Report
            </button>
            <button type="button" className="btn primary" onClick={() => setEditing("new")}>
              <Plus size={15} /> Log Trip
            </button>
          </>
        }
      />
      <ExpensesSubTabs value="mileage" />
      <p className="muted" style={{ fontSize: 12.5, margin: "12px 0" }}>
        Each trip is valued at the mileage rate in effect on its date and recorded as an expense.
        Where the rate drops after a yearly distance (CRA 5,000 km, HMRC 10,000 miles), the trips
        you logged earlier in the year count toward it.
      </p>
      <DataTable<MileageTrip>
        title="Trips"
        rows={rows}
        columns={columns}
        rowKey={(t) => t.source_id}
        loading={trips.isLoading}
        onRowClick={(t) => setEditing(t)}
        onEditRow={(t) => setEditing(t)}
        onDeleteRow={remove}
        onQuickAdd={() => setEditing("new")}
        quickAddTitle="Log Trip"
        searchPlaceholder="Search trips"
        filterPredicate={(t, q) =>
          `${t.purpose ?? ""} ${t.start_location ?? ""} ${t.end_location ?? ""} ${t.vehicle ?? ""} ${t.driver_name ?? ""} ${t.date}`
            .toLowerCase()
            .includes(q.toLowerCase())
        }
        emptyMessage="No trips yet. Click Log Trip to record a business trip."
        showArchivedToggle={false}
      />
      {rates.data ? <RatesCard settings={rates.data.data} canEdit={rates.data.canEdit} /> : null}
      {editing && rates.data ? (
        <TripModal
          trip={editing === "new" ? null : editing}
          settings={rates.data.data}
          clientMap={clientMap}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </>
  );
}

// ─── Trip form ────────────────────────────────────────────────────────────

type TripForm = {
  date: string;
  distance: string;
  rateId: string;
  customRate: string;
  customUnit: MileageUnit;
  customCurrency: string;
  purpose: string;
  startLocation: string;
  endLocation: string;
  vehicle: string;
  clientSourceId: string;
  projectSourceId: string;
  categorySourceId: string;
  billable: boolean;
};

function TripModal({
  trip,
  settings,
  clientMap,
  onClose,
}: {
  trip: MileageTrip | null;
  settings: MileageSettings;
  clientMap: Map<string, string>;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const projects = useResourceList<GenericRow>("projects");
  const categories = useResourceList<GenericRow>("expenseCategories");
  const locked = trip ? tripInvoiced(trip) : false;
  const [f, setF] = useState<TripForm>(() => ({
    date: trip?.date ?? today,
    distance: trip ? String(Number(trip.distance)) : "",
    rateId: trip?.rate_id ?? settings.defaultRateId,
    customRate: trip?.rate_id === CUSTOM_RATE_ID ? trip.rate : "",
    customUnit: trip?.rate_id === CUSTOM_RATE_ID ? trip.unit : "km",
    customCurrency: trip?.rate_id === CUSTOM_RATE_ID ? trip.currency_code : baseCurrency,
    purpose: trip?.purpose ?? "",
    startLocation: trip?.start_location ?? "",
    endLocation: trip?.end_location ?? "",
    vehicle: trip?.vehicle ?? "",
    clientSourceId: trip?.client_source_id ?? "",
    projectSourceId: trip?.project_source_id ?? "",
    categorySourceId: trip?.category_source_id ?? "",
    billable: Boolean(trip?.billable),
  }));
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof TripForm>(k: K, v: TripForm[K]) => setF((s) => ({ ...s, [k]: v }));

  const table = settings.rates.find((r) => r.id === f.rateId) ?? null;
  const unit: MileageUnit = table ? table.unit : f.customUnit;
  const body = {
    date: f.date,
    distance: f.distance,
    rateId: f.rateId,
    customRate: f.rateId === CUSTOM_RATE_ID ? f.customRate : null,
    customUnit: f.rateId === CUSTOM_RATE_ID ? f.customUnit : null,
    customCurrency: f.rateId === CUSTOM_RATE_ID ? f.customCurrency : null,
    purpose: f.purpose,
    startLocation: f.startLocation,
    endLocation: f.endLocation,
    vehicle: f.vehicle,
    clientSourceId: f.clientSourceId || null,
    projectSourceId: f.projectSourceId || null,
    categorySourceId: f.categorySourceId || null,
    billable: Boolean(f.billable && f.clientSourceId),
  };

  // What the trip is worth, from the server (the same rule it saves with).
  const [debounced, setDebounced] = useState(body);
  const bodyKey = JSON.stringify(body);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(JSON.parse(bodyKey)), 250);
    return () => clearTimeout(t);
  }, [bodyKey]);
  const canPreview = Number(debounced.distance) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(debounced.date);
  const preview = useQuery({
    queryKey: ["mileage-preview", debounced, trip?.source_id ?? null],
    enabled: canPreview,
    retry: false,
    queryFn: () =>
      apiSend<{ data: { amount: string; currency: string; breakdown: string } }>(
        "/api/expenses/mileage/preview",
        "POST",
        { ...debounced, ...(trip ? { sourceId: trip.source_id } : {}) },
      ),
  });

  async function save() {
    if (!(Number(f.distance) > 0)) {
      toast("Enter the distance driven", "error");
      return;
    }
    setSaving(true);
    try {
      if (trip)
        await apiSend(`/api/expenses/mileage/${encodeURIComponent(trip.source_id)}`, "PUT", body);
      else await apiSend("/api/expenses/mileage", "POST", body);
      await qc.invalidateQueries({ queryKey: TRIPS_KEY });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast(trip ? "Trip saved" : "Trip logged and added to Expenses", "success");
      onClose();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  }

  const period = table ? periodFor(table, f.date) : null;
  const clientProjects = projectsForClient(projects.data ?? [], f.clientSourceId);

  return (
    <Modal
      title={trip ? "Edit Trip" : "Log Trip"}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving || locked} onClick={save}>
            {saving ? "Saving…" : "Save Trip"}
          </button>
        </>
      }
    >
      <div style={{ maxHeight: "calc(100vh - 220px)", overflowY: "auto" }}>
        {locked ? (
          <div className="notice" role="status" style={{ marginBottom: 12 }}>
            This trip's expense is on an invoice, so the trip can't change.
          </div>
        ) : null}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="trip-date">Date</label>
            <input
              id="trip-date"
              type="date"
              className="input"
              value={f.date}
              onChange={(e) => set("date", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="trip-rate">Mileage rate</label>
            <select
              id="trip-rate"
              className="select"
              value={f.rateId}
              onChange={(e) => set("rateId", e.target.value)}
            >
              {settings.rates.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
              <option value={CUSTOM_RATE_ID}>Custom rate</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="trip-distance">Distance ({unit === "km" ? "km" : "miles"})</label>
            <input
              id="trip-distance"
              className="input"
              inputMode="decimal"
              value={f.distance}
              onChange={(e) => set("distance", e.target.value)}
            />
          </div>
          {f.rateId === CUSTOM_RATE_ID ? (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 80px 90px", gap: 8 }}>
              <div className="field">
                <label htmlFor="trip-custom-rate">Rate per {f.customUnit}</label>
                <input
                  id="trip-custom-rate"
                  className="input"
                  inputMode="decimal"
                  value={f.customRate}
                  placeholder="0.65"
                  onChange={(e) => set("customRate", e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="trip-custom-unit">Unit</label>
                <select
                  id="trip-custom-unit"
                  className="select"
                  value={f.customUnit}
                  onChange={(e) => set("customUnit", e.target.value as MileageUnit)}
                >
                  <option value="km">km</option>
                  <option value="mi">mi</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="trip-custom-currency">Currency</label>
                <select
                  id="trip-custom-currency"
                  className="select"
                  value={f.customCurrency}
                  onChange={(e) => set("customCurrency", e.target.value)}
                >
                  {currencyOptions(f.customCurrency, baseCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          ) : (
            <div className="field">
              <label>Rate on this date</label>
              <div style={{ fontSize: 13.5, paddingTop: 8 }}>
                {period
                  ? `${period.rate} ${table?.currency}/${unit}${
                      period.threshold !== null
                        ? `, ${period.rateAfter} after ${period.threshold.toLocaleString()} ${unit} a year`
                        : ""
                    }`
                  : "No rate for this date"}
              </div>
            </div>
          )}
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor="trip-purpose">Purpose</label>
            <input
              id="trip-purpose"
              className="input"
              value={f.purpose}
              placeholder="Client meeting"
              onChange={(e) => set("purpose", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="trip-from">From</label>
            <input
              id="trip-from"
              className="input"
              value={f.startLocation}
              onChange={(e) => set("startLocation", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="trip-to">To</label>
            <input
              id="trip-to"
              className="input"
              value={f.endLocation}
              onChange={(e) => set("endLocation", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="trip-vehicle">Vehicle</label>
            <input
              id="trip-vehicle"
              className="input"
              value={f.vehicle}
              onChange={(e) => set("vehicle", e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="trip-category">Expense category</label>
            <select
              id="trip-category"
              className="select"
              value={f.categorySourceId}
              onChange={(e) => set("categorySourceId", e.target.value)}
            >
              <option value="">{trip?.category_name ? trip.category_name : "Automatic"}</option>
              {(categories.data ?? []).map((c) => (
                <option key={c.sourceId} value={c.sourceId}>
                  {String(c.title ?? c.sourceId)}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="trip-client">Client</label>
            <select
              id="trip-client"
              className="select"
              value={f.clientSourceId}
              onChange={(e) =>
                setF((s) => ({ ...s, clientSourceId: e.target.value, projectSourceId: "" }))
              }
            >
              <option value="">No client</option>
              {[...clientMap]
                .sort((a, b) => a[1].localeCompare(b[1]))
                .map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="trip-project">Project</label>
            <select
              id="trip-project"
              className="select"
              value={f.projectSourceId}
              onChange={(e) => set("projectSourceId", e.target.value)}
            >
              <option value="">No project</option>
              {clientProjects.map((p) => (
                <option key={p.sourceId} value={p.sourceId}>
                  {String(p.title ?? p.sourceId)}
                </option>
              ))}
            </select>
          </div>
          <label
            style={{ display: "flex", gap: 8, alignItems: "center", gridColumn: "1 / -1" }}
            title={f.clientSourceId ? undefined : "Choose a client to bill the trip to"}
          >
            <input
              type="checkbox"
              className="ui-checkbox"
              checked={f.billable && Boolean(f.clientSourceId)}
              disabled={!f.clientSourceId}
              onChange={(e) => set("billable", e.target.checked)}
            />
            <span>Billable to the client</span>
          </label>
        </div>
        <div className="notice" role="status" style={{ marginTop: 14 }}>
          {!canPreview
            ? "Enter the distance to see what the trip is worth."
            : preview.isError
              ? (preview.error as Error).message
              : preview.data
                ? `${money(Number(preview.data.data.amount), preview.data.data.currency)} ${preview.data.data.currency} (${preview.data.data.breakdown})`
                : "Working it out…"}
        </div>
      </div>
    </Modal>
  );
}

// ─── Rates ───────────────────────────────────────────────────────────────

type PeriodDraft = { from: string; rate: string; threshold: string; rateAfter: string };

function toDraft(p: MileageRatePeriod): PeriodDraft {
  return {
    from: p.from,
    rate: p.rate,
    threshold: p.threshold === null ? "" : String(p.threshold),
    rateAfter: p.rateAfter ?? "",
  };
}

function RatesCard({ settings, canEdit }: { settings: MileageSettings; canEdit: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [defaultRateId, setDefaultRateId] = useState(settings.defaultRateId);
  const [drafts, setDrafts] = useState<Record<string, PeriodDraft[]>>({});
  const [saving, setSaving] = useState(false);

  function startEditing() {
    setDefaultRateId(settings.defaultRateId);
    setDrafts(Object.fromEntries(settings.rates.map((r) => [r.id, r.periods.map(toDraft)])));
    setEditing(true);
  }

  function setPeriod(id: string, i: number, k: keyof PeriodDraft, v: string) {
    setDrafts((d) => ({
      ...d,
      [id]: (d[id] ?? []).map((p, j) => (j === i ? { ...p, [k]: v } : p)),
    }));
  }

  async function save() {
    setSaving(true);
    try {
      await apiSend("/api/expenses/mileage/rates", "PUT", {
        defaultRateId,
        rates: Object.entries(drafts).map(([id, periods]) => ({
          id,
          periods: periods.map((p) => ({
            from: p.from,
            rate: p.rate,
            threshold: p.threshold.trim() ? Number(p.threshold) : null,
            rateAfter: p.threshold.trim() ? p.rateAfter : null,
          })),
        })),
      });
      await qc.invalidateQueries({ queryKey: RATES_KEY });
      toast("Mileage rates saved", "success");
      setEditing(false);
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card" style={{ padding: 20, marginTop: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h3 style={{ margin: 0, fontSize: 16 }}>Mileage rates</h3>
        {canEdit && !editing ? (
          <button type="button" className="btn sm" onClick={startEditing}>
            Edit Rates
          </button>
        ) : null}
      </div>
      <p className="muted" style={{ fontSize: 12.5 }}>
        The official rates change every year. Check them against the source and add a period when a
        new rate starts; trips already logged keep the rate they were saved with.
      </p>
      {editing ? (
        <div className="field" style={{ maxWidth: 320 }}>
          <label htmlFor="mileage-default-rate">Default rate for new trips</label>
          <select
            id="mileage-default-rate"
            className="select"
            value={defaultRateId}
            onChange={(e) => setDefaultRateId(e.target.value)}
          >
            {settings.rates.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
            <option value={CUSTOM_RATE_ID}>Custom rate</option>
          </select>
        </div>
      ) : null}
      <div style={{ display: "grid", gap: 16, marginTop: 8 }}>
        {settings.rates.map((table) => {
          const periods = editing ? (drafts[table.id] ?? []) : table.periods.map(toDraft);
          return (
            <div key={table.id}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>
                {table.label}
                {!editing && settings.defaultRateId === table.id ? " (default)" : ""}{" "}
                <a href={table.sourceUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
                  Source
                </a>
              </div>
              <table className="table" style={{ width: "100%", fontSize: 13, marginTop: 4 }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: "left" }}>From</th>
                    <th style={{ textAlign: "right" }}>
                      Rate ({table.currency}/{table.unit})
                    </th>
                    <th style={{ textAlign: "right" }}>Up to ({table.unit} a year)</th>
                    <th style={{ textAlign: "right" }}>Rate after</th>
                    {editing ? <th /> : null}
                  </tr>
                </thead>
                <tbody>
                  {periods.map((p, i) =>
                    editing ? (
                      <tr key={i}>
                        {(["from", "rate", "threshold", "rateAfter"] as const).map((k) => (
                          <td key={k}>
                            <input
                              className="input"
                              aria-label={`${table.label} ${k}`}
                              type={k === "from" ? "date" : "text"}
                              inputMode={k === "from" ? undefined : "decimal"}
                              value={p[k]}
                              placeholder={k === "threshold" ? "No limit" : undefined}
                              onChange={(e) => setPeriod(table.id, i, k, e.target.value)}
                            />
                          </td>
                        ))}
                        <td>
                          <button
                            type="button"
                            className="btn ghost sm"
                            disabled={periods.length <= 1}
                            onClick={() =>
                              setDrafts((d) => ({
                                ...d,
                                [table.id]: (d[table.id] ?? []).filter((_, j) => j !== i),
                              }))
                            }
                          >
                            Remove
                          </button>
                        </td>
                      </tr>
                    ) : (
                      <tr key={i}>
                        <td>{formatDate(p.from)}</td>
                        <td style={{ textAlign: "right" }}>{p.rate}</td>
                        <td style={{ textAlign: "right" }}>
                          {p.threshold ? Number(p.threshold).toLocaleString() : "No limit"}
                        </td>
                        <td style={{ textAlign: "right" }}>{p.threshold ? p.rateAfter : "—"}</td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
              {editing ? (
                <button
                  type="button"
                  className="btn sm"
                  style={{ marginTop: 6 }}
                  onClick={() =>
                    setDrafts((d) => {
                      const list = d[table.id] ?? [];
                      const last = list[list.length - 1];
                      const year = last ? Number(last.from.slice(0, 4)) + 1 : 2027;
                      return {
                        ...d,
                        [table.id]: [
                          ...list,
                          {
                            from: `${year}-${table.yearStart}`,
                            rate: last?.rate ?? "",
                            threshold: last?.threshold ?? "",
                            rateAfter: last?.rateAfter ?? "",
                          },
                        ],
                      };
                    })
                  }
                >
                  Add period
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {editing ? (
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
          <button type="button" className="btn" onClick={() => setEditing(false)}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={save}>
            {saving ? "Saving…" : "Save Rates"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
