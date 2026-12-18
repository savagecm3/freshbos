import { useMemo, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ChevronDown,
  Download,
  FileSpreadsheet,
  Plus,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react";
import {
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { GenericRow, Raw } from "../lib/api";
import { Dropdown, PageHeader, StatusBadge } from "../components/ui";
import { Field, Modal, TextField } from "../components/form-bits";
import { MoneyInput, Select, Toggle } from "../components/inputs";
import type { Option } from "../components/inputs";
import { ListTable as RecordTable, OnboardingBanner, SegmentedPillSwitch } from "../components/kit";
import type { BulkAction, ListColumn } from "../components/kit";
import { useToast } from "../components/toast";
import { exportCsv } from "../lib/csv";
import { defaultCurrency, initials, money } from "../lib/format";
import { useBusinessProfile } from "../lib/business";
import { useSession } from "../lib/session";
import { fromMinor, toMinor } from "../../shared/business";
import { permissionOverrides, ROLE_DEFINITIONS } from "../../shared/roles";
import type { RoleName } from "../../shared/roles";
import { DEFAULT_CLIENT_ACCESS, normalizeClientAccess } from "../../shared/client-access";
import type { ClientAccess } from "../../shared/client-access";
import { currencyOptions } from "./settings/options";
export { SettingsPage } from "./settings";
export { BankingPage } from "./misc/banking";
export { AppsPage } from "./misc/apps";

// ============================================================================
// Helpers
// ============================================================================

function parseNum(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === "object") {
    const amt =
      (v as { amount?: string | number; rate?: string | number }).amount ??
      (v as { rate?: string | number }).rate;
    const n = Number(amt ?? 0);
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Item/service visibility, using the same convention as the server's DELETE handler (and FreshBooks imports):
 * 0 = active, 1 = deleted (soft), 2 = archived.
 */
const VIS_ACTIVE = 0;
const VIS_DELETED = 1;
const VIS_ARCHIVED = 2;

function getVisState(row: Record<string, any>): number {
  const raw = (row?.rawJson ?? {}) as Raw;
  const v =
    row?.visibilityState ??
    row?.visibility_state ??
    raw?.vis_state ??
    raw?.visibility_state ??
    (row?.status === "deleted"
      ? VIS_DELETED
      : row?.status === "archived"
        ? VIS_ARCHIVED
        : VIS_ACTIVE);
  return Number(v) || 0;
}

/** Normalize a money amount to a 2-decimal string via integer cents (no float drift). */
function moneyString(v: unknown): string {
  return fromMinor(toMinor(parseNum(v))).toFixed(2);
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Run an action for every row, then report how many failed instead of stopping at the first error. */
async function forEachRow<T>(
  rows: T[],
  action: (row: T) => Promise<unknown>,
): Promise<{ ok: number; failed: number; firstError?: string }> {
  const results = await Promise.allSettled(rows.map((r) => action(r)));
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  return {
    ok: results.length - failures.length,
    failed: failures.length,
    firstError: failures[0] ? errMsg(failures[0].reason) : undefined,
  };
}

// ============================================================================
// 1. Items and Services Page (/items)
// ============================================================================

type ItemRecord = GenericRow & {
  name?: string | null;
  description?: string | null;
  sku?: string | null;
  inventory?: string | null;
  /** From the items API (src/server/repositories/inventory.ts). */
  stockStatus?: "untracked" | "in_stock" | "low_stock" | "out_of_stock";
  lowStockThreshold?: string | null;
  quantity?: string | null;
  unitCostAmount?: string | null;
  unitCostCurrencyCode?: string | null;
  tax1SourceId?: string | null;
  tax2SourceId?: string | null;
  visibilityState?: number | null;
};

type ServiceRecord = GenericRow & {
  name?: string | null;
  billable?: boolean | number | null;
  visibilityState?: number | null;
};

export function ItemsPage() {
  const navigate = useNavigate();
  const toast = useToast();

  const [tab, setTab] = useState<"items" | "services">("items");
  const [statusFilter, setStatusFilter] = useState<"all" | "archived" | "deleted">("all");
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const [serviceModalState, setServiceModalState] = useState<{
    mode: "create" | "edit";
    service?: ServiceRecord;
    currentRate?: string;
    currentCurrency?: string;
    rateSourceId?: string;
  } | null>(null);

  // Archived and deleted rows too: the Archived / Deleted views filter them here.
  const itemsQuery = useResourceList<ItemRecord>("items", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const servicesQuery = useResourceList<ServiceRecord>("services", undefined, {
    list: { includeArchived: true, includeDeleted: true },
  });
  const serviceRatesQuery = useResourceList<GenericRow>("serviceRates");
  const taxesQuery = useResourceList<GenericRow>("taxes");

  const createItem = useCreateResource("items");
  const updateItem = useUpdateResource("items");
  const deleteItem = useDeleteResource("items");

  const createService = useCreateResource("services");
  const updateService = useUpdateResource("services");
  const deleteService = useDeleteResource("services");

  // Map tax sourceId -> formatted tax label (e.g. "1" -> "VAT (20%)")
  const taxMap = useMemo(() => {
    const map = new Map<string, { name: string; rate: string; label: string }>();
    for (const t of taxesQuery.data ?? []) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String((t as any).name ?? raw.name ?? t.title ?? t.sourceId);
      const rate = String(t.amount ?? raw.amount ?? "0");
      const label = `${name} (${rate}%)`;
      map.set(String(t.sourceId), { name, rate, label });
      if (raw.id != null) map.set(String(raw.id), { name, rate, label });
      if (raw.taxid != null) map.set(String(raw.taxid), { name, rate, label });
    }
    return map;
  }, [taxesQuery.data]);

  // Map serviceSourceId -> rate details from /api/resources/serviceRates
  const serviceRateMap = useMemo(() => {
    const map = new Map<
      string,
      { rate: number; rateStr: string; currency: string; rateSourceId: string }
    >();
    for (const sr of serviceRatesQuery.data ?? []) {
      const raw = (sr.rawJson ?? {}) as any;
      const svcId = String(
        (sr as any).serviceSourceId ??
          (sr as any).service_source_id ??
          raw.serviceSourceId ??
          raw.parentSourceId ??
          raw.response?.service_rate?.service_id ??
          (String(sr.sourceId).startsWith("services:")
            ? String(sr.sourceId).slice("services:".length)
            : sr.sourceId),
      );
      const rawRate =
        sr.amount ?? raw.rate ?? raw.amount ?? raw.response?.service_rate?.rate ?? "0.00";
      const rateNum = parseNum(rawRate);
      const currency = String(
        sr.currencyCode ?? (sr as any).currency_code ?? raw.currencyCode ?? defaultCurrency(),
      );
      if (svcId) {
        map.set(svcId, {
          rate: rateNum,
          rateStr: rateNum.toFixed(2),
          currency,
          rateSourceId: sr.sourceId,
        });
      }
    }
    return map;
  }, [serviceRatesQuery.data]);

  // Helper to extract item fields regardless of table shape
  const extractItem = (r: ItemRecord) => {
    const raw = (r.rawJson ?? {}) as Raw;
    const name = String(r.name ?? raw.name ?? r.title ?? "—");
    const description = String(r.description ?? raw.description ?? "");
    const sku = String(r.sku ?? raw.sku ?? "");
    // Stock is the tracked count (Track Inventory); an item's quantity is only its default line quantity.
    const stockRaw = r.inventory ?? raw.inventory;
    const stock =
      stockRaw === null || stockRaw === undefined || String(stockRaw).trim() === ""
        ? "—"
        : String(stockRaw);
    const stockNum = stock === "—" ? -1 : parseNum(stock);

    const unitCostObj = raw.unit_cost as
      | { amount?: string; code?: string }
      | string
      | number
      | undefined;
    const rate = parseNum(
      r.unitCostAmount ??
        (r as any).unit_cost_amount ??
        (typeof unitCostObj === "object" && unitCostObj !== null
          ? unitCostObj.amount
          : unitCostObj) ??
        r.amount ??
        0,
    );
    const currency = String(
      r.unitCostCurrencyCode ??
        (r as any).unit_cost_currency_code ??
        (typeof unitCostObj === "object" && unitCostObj !== null ? unitCostObj.code : undefined) ??
        r.currencyCode ??
        defaultCurrency(),
    );

    const t1 = String(r.tax1SourceId ?? (r as any).tax_1_source_id ?? raw.tax1 ?? "");
    const t2 = String(r.tax2SourceId ?? (r as any).tax_2_source_id ?? raw.tax2 ?? "");
    const taxLabels: string[] = [];
    for (const tid of [t1, t2]) {
      if (!tid || tid === "0" || tid === "null" || tid === "undefined") continue;
      const found = taxMap.get(tid);
      if (found) taxLabels.push(found.label);
      else if (Number.isNaN(Number(tid))) taxLabels.push(tid);
    }

    const vis = getVisState(r);
    return {
      name,
      description,
      sku,
      stock,
      stockNum,
      rate,
      currency,
      taxesText: taxLabels.length > 0 ? taxLabels.join(", ") : "—",
      tax1: t1 && t1 !== "0" ? t1 : "",
      vis,
    };
  };

  // Helper to extract service fields joined with serviceRates
  const extractService = (s: ServiceRecord) => {
    const raw = (s.rawJson ?? {}) as Raw;
    const name = String(s.name ?? raw.name ?? s.title ?? "—");
    const description = String(raw.description ?? "");
    const billable =
      s.billable !== undefined && s.billable !== null
        ? Boolean(s.billable)
        : raw.billable !== undefined
          ? Boolean(raw.billable)
          : true;

    const rateEntry = serviceRateMap.get(String(s.sourceId));
    const fallbackRate = parseNum(s.amount ?? raw.rate ?? 0);
    const rate = rateEntry ? rateEntry.rate : fallbackRate;
    const currency =
      rateEntry?.currency ?? String(s.currencyCode ?? raw.currencyCode ?? defaultCurrency());

    const t1 = String(raw.tax1 ?? "");
    const taxInfo = t1 && t1 !== "0" ? (taxMap.get(t1)?.label ?? t1) : "—";
    const vis = getVisState(s);

    return {
      name,
      description,
      billable,
      rate,
      currency,
      rateSourceId: rateEntry?.rateSourceId,
      taxesText: taxInfo,
      tax1: t1 && t1 !== "0" ? t1 : "",
      vis,
    };
  };

  const allItems = itemsQuery.data ?? [];
  const allServices = servicesQuery.data ?? [];

  const itemCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    let deleted = 0;
    for (const r of allItems) {
      const v = getVisState(r);
      if (v === VIS_ACTIVE) active++;
      else if (v === VIS_ARCHIVED) archived++;
      else deleted++;
    }
    return { active, archived, deleted };
  }, [allItems]);

  const serviceCounts = useMemo(() => {
    let active = 0;
    let archived = 0;
    let deleted = 0;
    for (const s of allServices) {
      const v = getVisState(s);
      if (v === VIS_ACTIVE) active++;
      else if (v === VIS_ARCHIVED) archived++;
      else deleted++;
    }
    return { active, archived, deleted };
  }, [allServices]);

  const filteredItems = useMemo(() => {
    return allItems.filter((r) => {
      const v = getVisState(r);
      if (statusFilter === "all") return v === VIS_ACTIVE;
      if (statusFilter === "archived") return v === VIS_ARCHIVED;
      return v !== VIS_ACTIVE && v !== VIS_ARCHIVED;
    });
  }, [allItems, statusFilter]);

  const filteredServices = useMemo(() => {
    return allServices.filter((s) => {
      const v = getVisState(s);
      if (statusFilter === "all") return v === VIS_ACTIVE;
      if (statusFilter === "archived") return v === VIS_ARCHIVED;
      return v !== VIS_ACTIVE && v !== VIS_ARCHIVED;
    });
  }, [allServices, statusFilter]);

  // Item row actions. Only the visibility fields are sent, so imported raw JSON is never echoed back.
  const setItemVisibility = async (row: ItemRecord, targetVis: number) => {
    await updateItem.mutateAsync({
      sourceId: row.sourceId,
      body: { vis_state: targetVis, visibilityState: targetVis },
    });
  };

  const handleSetItemVisibility = async (row: ItemRecord, targetVis: number) => {
    const info = extractItem(row);
    try {
      await setItemVisibility(row, targetVis);
      toast(
        targetVis === VIS_ACTIVE ? `Restored "${info.name}"` : `Archived "${info.name}"`,
        "success",
      );
    } catch (e) {
      toast(`Couldn't update "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  const handleDuplicateItem = async (row: ItemRecord) => {
    const info = extractItem(row);
    const copyName = `${info.name} (Copy)`;
    try {
      await createItem.mutateAsync({
        name: copyName,
        title: copyName,
        description: info.description,
        sku: info.sku,
        inventory: info.stock === "—" ? null : info.stock,
        qty: info.stock === "—" ? "1" : info.stock,
        tax1: row.tax1SourceId ?? null,
        tax2: row.tax2SourceId ?? null,
        amount: moneyString(info.rate),
        currencyCode: info.currency,
        vis_state: VIS_ACTIVE,
      });
      toast(`Duplicated "${info.name}"`, "success");
    } catch (e) {
      toast(`Couldn't duplicate "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  const handleDeleteItem = async (row: ItemRecord) => {
    const info = extractItem(row);
    if (!window.confirm(`Delete "${info.name}"? You can restore it later from Deleted Items.`))
      return;
    try {
      await deleteItem.mutateAsync(row.sourceId);
      toast(`Deleted "${info.name}"`, "success");
    } catch (e) {
      toast(`Couldn't delete "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  // Service row actions
  const setServiceVisibility = async (row: ServiceRecord, targetVis: number) => {
    await updateService.mutateAsync({
      sourceId: row.sourceId,
      body: { vis_state: targetVis, visibilityState: targetVis },
    });
  };

  const handleSetServiceVisibility = async (row: ServiceRecord, targetVis: number) => {
    const info = extractService(row);
    try {
      await setServiceVisibility(row, targetVis);
      toast(
        targetVis === VIS_ACTIVE ? `Restored "${info.name}"` : `Archived "${info.name}"`,
        "success",
      );
    } catch (e) {
      toast(`Couldn't update "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  const handleDuplicateService = async (row: ServiceRecord) => {
    const info = extractService(row);
    const copyName = `${info.name} (Copy)`;
    try {
      // The server assigns the id and creates the service's rate in the same call.
      await createService.mutateAsync({
        name: copyName,
        title: copyName,
        description: info.description,
        billable: info.billable,
        tax1: info.tax1,
        rate: moneyString(info.rate),
        currencyCode: info.currency,
      });
      toast(`Duplicated service "${info.name}"`, "success");
    } catch (e) {
      toast(`Couldn't duplicate "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  const handleDeleteService = async (row: ServiceRecord) => {
    const info = extractService(row);
    if (
      !window.confirm(
        `Delete the service "${info.name}"? You can restore it later from Deleted Services.`,
      )
    )
      return;
    try {
      await deleteService.mutateAsync(row.sourceId);
      toast(`Deleted service "${info.name}"`, "success");
    } catch (e) {
      toast(`Couldn't delete "${info.name}": ${errMsg(e)}`, "error");
    }
  };

  const itemColumns: ListColumn<ItemRecord>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      width: "24%",
      sortValue: (r) => extractItem(r).name.toLowerCase(),
      render: (r) => {
        const info = extractItem(r);
        return (
          <div>
            <span className="cell-main" style={{ fontWeight: 600 }}>
              {info.name}
            </span>
            {info.sku && (
              <div className="cell-sub" style={{ fontSize: 11.5 }}>
                SKU: {info.sku}
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: "description",
      header: "Description",
      sortable: true,
      width: "36%",
      sortValue: (r) => extractItem(r).description.toLowerCase(),
      render: (r) => {
        const { description } = extractItem(r);
        return (
          <span className="cell-sub" style={{ color: "var(--text)" }}>
            {description || <span className="faint">—</span>}
          </span>
        );
      },
    },
    {
      key: "stock",
      header: "Current Stock",
      sortable: true,
      num: true,
      width: "14%",
      sortValue: (r) => extractItem(r).stockNum,
      render: (r) => {
        const { stock } = extractItem(r);
        return (
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            {r.stockStatus === "out_of_stock" ? (
              <span className="badge red">Out of stock</span>
            ) : r.stockStatus === "low_stock" ? (
              <span
                className="badge amber"
                title={`At or below the low-stock threshold of ${r.lowStockThreshold ?? "0"}`}
              >
                Low stock
              </span>
            ) : null}
            <span style={{ fontVariantNumeric: "tabular-nums" }}>{stock}</span>
          </span>
        );
      },
    },
    {
      key: "taxes",
      header: "Taxes",
      sortable: true,
      width: "12%",
      sortValue: (r) => extractItem(r).taxesText.toLowerCase(),
      render: (r) => {
        const { taxesText } = extractItem(r);
        return taxesText === "—" ? (
          <span className="faint">—</span>
        ) : (
          <span className="badge gray" style={{ fontWeight: 500 }}>
            {taxesText}
          </span>
        );
      },
    },
    {
      key: "rate",
      header: "Rate",
      sortable: true,
      num: true,
      width: "14%",
      sortValue: (r) => extractItem(r).rate,
      render: (r) => {
        const { rate, currency } = extractItem(r);
        return (
          <div style={{ display: "inline-flex", alignItems: "baseline", gap: 5 }}>
            <span
              style={{
                fontWeight: 600,
                color: "var(--ui-navy)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {money(rate, currency)}
            </span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{currency}</span>
          </div>
        );
      },
    },
  ];

  const serviceColumns: ListColumn<ServiceRecord>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      width: "28%",
      sortValue: (s) => extractService(s).name.toLowerCase(),
      render: (s) => {
        const info = extractService(s);
        return (
          <span className="cell-main" style={{ fontWeight: 600 }}>
            {info.name}
          </span>
        );
      },
    },
    {
      key: "description",
      header: "Description",
      sortable: true,
      width: "28%",
      sortValue: (s) => extractService(s).description.toLowerCase(),
      render: (s) => {
        const info = extractService(s);
        return (
          <span className="cell-sub" style={{ color: "var(--text-muted)" }}>
            {info.description || "—"}
          </span>
        );
      },
    },
    {
      key: "billable",
      header: "Billable",
      sortable: true,
      width: "14%",
      sortValue: (s) => (extractService(s).billable ? 1 : 0),
      render: (s) => {
        const { billable } = extractService(s);
        return <StatusBadge status={billable ? "Billable" : "Non-Billable"} />;
      },
    },
    {
      key: "taxes",
      header: "Taxes",
      width: "14%",
      render: (s) => {
        const { taxesText } = extractService(s);
        return taxesText === "—" ? (
          <span className="faint">—</span>
        ) : (
          <span className="badge gray">{taxesText}</span>
        );
      },
    },
    {
      key: "rate",
      header: "Rate",
      sortable: true,
      num: true,
      width: "16%",
      sortValue: (s) => extractService(s).rate,
      render: (s) => {
        const { rate, currency } = extractService(s);
        return (
          <div style={{ display: "inline-flex", alignItems: "baseline", gap: 4 }}>
            <span
              style={{
                fontWeight: 600,
                color: "var(--ui-navy)",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {money(rate, currency)}
            </span>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>/ hr</span>
          </div>
        );
      },
    },
  ];

  /** Bulk actions for the current view: Active → Archive/Delete, Archived → Restore/Delete, Deleted → Restore. */
  function buildBulkActions<T extends { sourceId: string }>(
    noun: string,
    setVisibility: (row: T, vis: number) => Promise<void>,
    remove: (sourceId: string) => Promise<unknown>,
  ): BulkAction<T>[] {
    const report = (verb: string, res: { ok: number; failed: number; firstError?: string }) => {
      if (res.ok) toast(`${verb} ${res.ok} ${noun}(s)`, "success");
      if (res.failed)
        toast(
          `${res.failed} ${noun}(s) couldn't be ${verb.toLowerCase()}: ${res.firstError ?? "unknown error"}`,
          "error",
        );
    };
    const archive: BulkAction<T> = {
      label: "Archive",
      icon: <Archive size={13} />,
      onClick: async (rows, clear) => {
        report("Archived", await forEachRow(rows, (r) => setVisibility(r, VIS_ARCHIVED)));
        clear();
      },
    };
    const restore: BulkAction<T> = {
      label: "Restore",
      icon: <RotateCcw size={13} />,
      onClick: async (rows, clear) => {
        report("Restored", await forEachRow(rows, (r) => setVisibility(r, VIS_ACTIVE)));
        clear();
      },
    };
    const del: BulkAction<T> = {
      label: "Delete",
      icon: <Trash2 size={13} />,
      danger: true,
      onClick: async (rows, clear) => {
        if (
          !window.confirm(
            `Delete ${rows.length} ${noun}(s)? You can restore them later from the deleted view.`,
          )
        )
          return;
        report("Deleted", await forEachRow(rows, (r) => remove(r.sourceId)));
        clear();
      },
    };
    if (statusFilter === "all") return [archive, del];
    if (statusFilter === "archived") return [restore, del];
    return [restore];
  }

  const itemBulkActions = buildBulkActions<ItemRecord>("item", setItemVisibility, (id) =>
    deleteItem.mutateAsync(id),
  );
  const serviceBulkActions = buildBulkActions<ServiceRecord>(
    "service",
    setServiceVisibility,
    (id) => deleteService.mutateAsync(id),
  );

  const handleExportCsv = () => {
    if (tab === "items") {
      exportCsv(
        "freshbos-items",
        allItems.map((r) => {
          const info = extractItem(r);
          return {
            name: info.name,
            description: info.description,
            sku: info.sku,
            current_stock: info.stock === "—" ? "" : info.stock,
            rate: moneyString(info.rate),
            currency: info.currency,
            taxes: info.taxesText === "—" ? "" : info.taxesText,
          };
        }),
      );
      toast(`Exported ${allItems.length} items to CSV`, "success");
    } else {
      exportCsv(
        "freshbos-services",
        allServices.map((s) => {
          const info = extractService(s);
          return {
            name: info.name,
            description: info.description,
            billable: info.billable ? "Yes" : "No",
            hourly_rate: moneyString(info.rate),
            currency: info.currency,
            taxes: info.taxesText === "—" ? "" : info.taxesText,
          };
        }),
      );
      toast(`Exported ${allServices.length} services to CSV`, "success");
    }
  };

  const counts = tab === "items" ? itemCounts : serviceCounts;

  return (
    <>
      <PageHeader
        title="Items and Services"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => setShowImportModal(true)}>
                <Upload size={15} /> Import Items
              </button>
              <button type="button" onClick={handleExportCsv}>
                <Download size={15} /> Export {tab === "items" ? "Items" : "Services"}
              </button>
            </Dropdown>

            <div className="dropdown">
              <div className="btn-split">
                <button
                  type="button"
                  onClick={() => {
                    if (tab === "items") navigate({ to: "/items/new" });
                    else setServiceModalState({ mode: "create" });
                  }}
                >
                  Create New ...
                </button>
                <button
                  type="button"
                  className="split-caret"
                  aria-label="Create New options"
                  onClick={() => setCreateMenuOpen((v) => !v)}
                >
                  <ChevronDown size={15} />
                </button>
              </div>
              {createMenuOpen && (
                <div className="menu" onClick={() => setCreateMenuOpen(false)}>
                  <button type="button" onClick={() => navigate({ to: "/items/new" })}>
                    <Plus size={15} /> New Item
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTab("services");
                      setServiceModalState({ mode: "create" });
                    }}
                  >
                    <Wrench size={15} /> New Service
                  </button>
                </div>
              )}
            </div>
          </>
        }
      />

      {/* Centered Segmented Pill Switch: Items | Services */}
      <SegmentedPillSwitch
        options={[
          { value: "items", label: "Items" },
          { value: "services", label: "Services" },
        ]}
        value={tab}
        onChange={(next) => {
          setTab(next);
          setStatusFilter("all");
        }}
      />

      {/* Bordered All | Archived filter bar above table */}
      <div
        role="tablist"
        aria-label="Filter items by status"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: 6,
          padding: "6px 10px",
          marginBottom: 14,
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === "all"}
          onClick={() => setStatusFilter("all")}
          style={{
            border: 0,
            background: statusFilter === "all" ? "#e1effe" : "transparent",
            color: statusFilter === "all" ? "var(--accent)" : "var(--ui-navy)",
            fontWeight: 700,
            fontSize: 13.5,
            padding: "5px 12px",
            borderRadius: 5,
            cursor: "pointer",
          }}
        >
          All
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={statusFilter === "archived"}
          onClick={() => setStatusFilter("archived")}
          style={{
            border: 0,
            background: statusFilter === "archived" ? "#e1effe" : "transparent",
            color: statusFilter === "archived" ? "var(--accent)" : "var(--ui-navy)",
            fontWeight: 700,
            fontSize: 13.5,
            padding: "5px 12px",
            borderRadius: 5,
            cursor: "pointer",
          }}
        >
          Archived{counts.archived > 0 ? ` (${counts.archived})` : ""}
        </button>
        {statusFilter === "deleted" && (
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
            <span className="badge red">
              Viewing deleted {tab === "items" ? "items" : "services"}
            </span>
            <button type="button" className="btn sm" onClick={() => setStatusFilter("all")}>
              Back to All
            </button>
          </div>
        )}
      </div>

      {tab === "items" ? (
        <>
          <RecordTable<ItemRecord>
            title="All Items"
            rows={filteredItems}
            columns={itemColumns}
            rowKey={(r) => r.sourceId}
            onQuickAdd={() => navigate({ to: "/items/new" })}
            quickAddTitle="New Item"
            onRowClick={(r) =>
              navigate({ to: "/items/$itemId/edit", params: (p) => ({ ...p, itemId: r.sourceId }) })
            }
            searchPlaceholder="Search"
            filterPredicate={(r, q) => {
              const info = extractItem(r);
              return (
                info.name.toLowerCase().includes(q) ||
                info.description.toLowerCase().includes(q) ||
                info.sku.toLowerCase().includes(q) ||
                info.taxesText.toLowerCase().includes(q)
              );
            }}
            filterFields={[
              {
                key: "tax",
                label: "Tax",
                type: "select",
                options: Array.from(taxMap.values()).map((t) => ({
                  value: t.name,
                  label: t.label,
                })),
                match: (r, val) =>
                  extractItem(r).taxesText.toLowerCase().includes(val.toLowerCase()),
              },
              {
                key: "currency",
                label: "Currency",
                type: "select",
                options: Array.from(
                  new Set(allItems.map((r) => extractItem(r).currency.toUpperCase())),
                ).sort(),
                match: (r, val) => extractItem(r).currency.toUpperCase() === val.toUpperCase(),
              },
            ]}
            bulkActions={itemBulkActions}
            onEditRow={(r) =>
              navigate({ to: "/items/$itemId/edit", params: (p) => ({ ...p, itemId: r.sourceId }) })
            }
            onDuplicateRow={statusFilter === "all" ? handleDuplicateItem : undefined}
            onArchiveRow={
              statusFilter === "all" ? (r) => handleSetItemVisibility(r, VIS_ARCHIVED) : undefined
            }
            onDeleteRow={statusFilter !== "deleted" ? handleDeleteItem : undefined}
            moreRowActions={
              statusFilter === "all"
                ? undefined
                : [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (r) => handleSetItemVisibility(r, VIS_ACTIVE),
                    },
                  ]
            }
            // Rows are already filtered by status above; report them all as "active" so the table shows them.
            getVisibilityState={() => 0}
            showArchivedToggle={false}
            pageSizeDefault={30}
            loading={itemsQuery.isLoading}
            emptyMessage={
              statusFilter === "archived"
                ? "No archived items found."
                : statusFilter === "deleted"
                  ? "No deleted items found."
                  : "No items yet."
            }
          />

          {/* Centered View Deleted Items button */}
          <div className="ui-archived-footer">
            <button
              type="button"
              className="ui-view-archived-btn"
              onClick={() => setStatusFilter((prev) => (prev === "deleted" ? "all" : "deleted"))}
            >
              {statusFilter === "deleted"
                ? "View Active Items"
                : `View Deleted Items${itemCounts.deleted > 0 ? ` (${itemCounts.deleted})` : ""}`}
            </button>
          </div>
        </>
      ) : (
        <>
          <RecordTable<ServiceRecord>
            title="All Services"
            rows={filteredServices}
            columns={serviceColumns}
            rowKey={(s) => s.sourceId}
            onQuickAdd={() => setServiceModalState({ mode: "create" })}
            quickAddTitle="New Service"
            onRowClick={(s) => {
              const info = extractService(s);
              setServiceModalState({
                mode: "edit",
                service: s,
                currentRate: moneyString(info.rate),
                currentCurrency: info.currency,
                rateSourceId: info.rateSourceId,
              });
            }}
            searchPlaceholder="Search"
            filterPredicate={(s, q) => {
              const info = extractService(s);
              return (
                info.name.toLowerCase().includes(q) ||
                info.description.toLowerCase().includes(q) ||
                String(info.rate).includes(q)
              );
            }}
            filterFields={[
              {
                key: "billable",
                label: "Billable Status",
                type: "select",
                options: ["Billable", "Non-Billable"],
                match: (s, val) =>
                  val === "Billable" ? extractService(s).billable : !extractService(s).billable,
              },
            ]}
            bulkActions={serviceBulkActions}
            onEditRow={(s) => {
              const info = extractService(s);
              setServiceModalState({
                mode: "edit",
                service: s,
                currentRate: moneyString(info.rate),
                currentCurrency: info.currency,
                rateSourceId: info.rateSourceId,
              });
            }}
            onDuplicateRow={statusFilter === "all" ? handleDuplicateService : undefined}
            onArchiveRow={
              statusFilter === "all"
                ? (s) => handleSetServiceVisibility(s, VIS_ARCHIVED)
                : undefined
            }
            onDeleteRow={statusFilter !== "deleted" ? handleDeleteService : undefined}
            moreRowActions={
              statusFilter === "all"
                ? undefined
                : [
                    {
                      label: "Restore",
                      icon: <RotateCcw size={14} />,
                      onClick: (s) => handleSetServiceVisibility(s, VIS_ACTIVE),
                    },
                  ]
            }
            // Rows are already filtered by status above; report them all as "active" so the table shows them.
            getVisibilityState={() => 0}
            showArchivedToggle={false}
            pageSizeDefault={30}
            loading={servicesQuery.isLoading}
            emptyMessage={
              statusFilter === "archived"
                ? "No archived services found."
                : statusFilter === "deleted"
                  ? "No deleted services found."
                  : "No services yet."
            }
          />

          <div className="ui-archived-footer">
            <button
              type="button"
              className="ui-view-archived-btn"
              onClick={() => setStatusFilter((prev) => (prev === "deleted" ? "all" : "deleted"))}
            >
              {statusFilter === "deleted"
                ? "View Active Services"
                : `View Deleted Services${serviceCounts.deleted > 0 ? ` (${serviceCounts.deleted})` : ""}`}
            </button>
          </div>
        </>
      )}

      {/* Import Items CSV Modal */}
      {showImportModal && (
        <ImportItemsCsvModal
          onClose={() => setShowImportModal(false)}
          onImport={async (rows) => {
            let imported = 0;
            const errors: string[] = [];
            for (const row of rows) {
              try {
                await createItem.mutateAsync({
                  name: row.name,
                  title: row.name,
                  description: row.description,
                  sku: row.sku,
                  inventory: row.stock || null,
                  qty: row.stock || "1",
                  amount: moneyString(row.rate),
                  currencyCode: row.currency || defaultCurrency(),
                  vis_state: VIS_ACTIVE,
                });
                imported++;
              } catch (e) {
                errors.push(`${row.name}: ${errMsg(e)}`);
              }
            }
            if (imported) toast(`Imported ${imported} item(s) from CSV`, "success");
            if (errors.length) {
              toast(`${errors.length} row(s) failed. First error: ${errors[0]}`, "error");
              return;
            }
            setShowImportModal(false);
          }}
        />
      )}

      {/* New / Edit Service Modal (persists to /api/resources/services AND /api/resources/serviceRates) */}
      {serviceModalState && (
        <ServiceFormModal
          mode={serviceModalState.mode}
          service={serviceModalState.service}
          initialRate={serviceModalState.currentRate}
          initialCurrency={serviceModalState.currentCurrency}
          rateSourceId={serviceModalState.rateSourceId}
          taxOptions={Array.from(taxMap.entries()).map(([id, t]) => ({
            value: id,
            label: t.label,
          }))}
          onClose={() => setServiceModalState(null)}
          onSave={async (values) => {
            const rate = moneyString(values.rate);
            try {
              if (serviceModalState.mode === "create") {
                // The server assigns the id and creates the service's rate in the same call.
                await createService.mutateAsync({
                  name: values.name,
                  title: values.name,
                  description: values.description,
                  billable: values.billable,
                  tax1: values.tax1,
                  rate,
                  currencyCode: values.currency,
                });
                toast(`Service "${values.name}" created`, "success");
              } else if (serviceModalState.service) {
                // Sending rate + currency updates the service's rate in the same request.
                await updateService.mutateAsync({
                  sourceId: serviceModalState.service.sourceId,
                  body: {
                    name: values.name,
                    title: values.name,
                    description: values.description,
                    billable: values.billable,
                    tax1: values.tax1,
                    rate,
                    currencyCode: values.currency,
                  },
                });
                toast(`Service "${values.name}" updated`, "success");
              }
              setServiceModalState(null);
            } catch (e) {
              toast(`Couldn't save service: ${errMsg(e)}`, "error");
            }
          }}
        />
      )}
    </>
  );
}

function ServiceFormModal({
  mode,
  service,
  initialRate = "0.00",
  initialCurrency = defaultCurrency(),
  taxOptions,
  onClose,
  onSave,
}: {
  mode: "create" | "edit";
  service?: ServiceRecord;
  initialRate?: string;
  initialCurrency?: string;
  rateSourceId?: string;
  taxOptions: Option[];
  onClose: () => void;
  onSave: (values: {
    name: string;
    description: string;
    rate: string;
    currency: string;
    billable: boolean;
    tax1: string;
  }) => Promise<void>;
}) {
  const toast = useToast();
  const raw = (service?.rawJson ?? {}) as Raw;
  const [name, setName] = useState(String(service?.name ?? raw.name ?? service?.title ?? ""));
  const [description, setDescription] = useState(String(raw.description ?? ""));
  const [rate, setRate] = useState(initialRate);
  const [currency, setCurrency] = useState(initialCurrency);
  const [billable, setBillable] = useState(
    service?.billable !== undefined && service?.billable !== null
      ? Boolean(service.billable)
      : raw.billable !== undefined
        ? Boolean(raw.billable)
        : true,
  );
  const [tax1, setTax1] = useState(String(raw.tax1 ?? ""));
  const [saving, setSaving] = useState(false);

  const handleSubmit = async () => {
    if (!name.trim()) {
      toast("Please enter a service name", "error");
      return;
    }
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        description: description.trim(),
        rate: rate || "0.00",
        currency,
        billable,
        tax1,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={mode === "create" ? "New Service" : `Edit Service — ${name || "Service"}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={handleSubmit}>
            {saving ? "Saving…" : mode === "create" ? "Create Service" : "Save Service"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <TextField
          label="Service Name"
          value={name}
          onChange={setName}
          required
          full
          placeholder="e.g. Web Development"
        />
        <TextField
          label="Description"
          value={description}
          onChange={setDescription}
          full
          placeholder="Optional description shown on invoices & time entries"
        />
        <Field label="Hourly Rate">
          <MoneyInput value={rate} onChange={setRate} currency={currency} />
        </Field>
        <Field label="Currency">
          <Select
            value={currency}
            options={currencyOptions(currency)}
            onChange={setCurrency}
            searchable
          />
        </Field>
        <Field label="Default Tax" full>
          <Select
            value={tax1}
            options={[{ value: "", label: "No Tax" }, ...taxOptions]}
            onChange={setTax1}
          />
        </Field>
        <Field label="Billable Service" full>
          <Toggle
            checked={billable}
            onChange={setBillable}
            label="Mark hours tracked against this service as billable to clients"
          />
        </Field>
      </div>
    </Modal>
  );
}

function ImportItemsCsvModal({
  onClose,
  onImport,
}: {
  onClose: () => void;
  onImport: (
    rows: Array<{
      name: string;
      description: string;
      sku: string;
      stock: string;
      rate: string;
      currency: string;
    }>,
  ) => Promise<void>;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [csvText, setCsvText] = useState("");
  const [importing, setImporting] = useState(false);

  const parsedRows = useMemo(() => {
    const lines = csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length <= 1) return [];
    return lines.slice(1).map((line) => {
      const cols = line
        .split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/)
        .map((c) => c.replaceAll(/^"|"$/g, "").trim());
      return {
        name: cols[0] || "Imported Item",
        description: cols[1] || "",
        sku: cols[2] || "",
        stock: cols[3] || "",
        rate: cols[4] || "0.00",
        currency: cols[5] || defaultCurrency(),
      };
    });
  }, [csvText]);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") setCsvText(reader.result);
    };
    reader.readAsText(file);
  };

  return (
    <Modal
      title="Import Items from CSV"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={importing || parsedRows.length === 0}
            onClick={async () => {
              setImporting(true);
              try {
                await onImport(parsedRows);
              } finally {
                setImporting(false);
              }
            }}
          >
            {importing ? "Importing…" : `Import ${parsedRows.length} Item(s)`}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 14px",
            background: "#f8fafc",
            border: "1px dashed #94a3b8",
            borderRadius: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <FileSpreadsheet size={20} style={{ color: "var(--accent)" }} />
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                Upload a CSV file or edit rows below
              </div>
              <div className="muted" style={{ fontSize: 12 }}>
                Columns: Name, Description, SKU, Stock, Rate, Currency
              </div>
            </div>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,text/csv"
            style={{ display: "none" }}
            onChange={handleFileChange}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                const blob = new Blob([`Name,Description,SKU,Stock,Rate,Currency\n`], {
                  type: "text/csv",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "freshbos-items-template.csv";
                a.click();
                URL.revokeObjectURL(url);
              }}
            >
              <Download size={14} /> Template
            </button>
            <button type="button" className="btn sm" onClick={() => fileInputRef.current?.click()}>
              <Upload size={14} /> Choose CSV File
            </button>
          </div>
        </div>

        <Field label="CSV Content" full>
          <textarea
            className="input"
            style={{ minHeight: 110, fontFamily: "monospace", fontSize: 12.5, padding: 10 }}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            placeholder={`Name,Description,SKU,Stock,Rate,Currency\n"Sample Service","Example description",SKU-001,10,100.00,${defaultCurrency()}`}
          />
        </Field>

        {parsedRows.length > 0 && (
          <div>
            <div
              style={{ fontSize: 12, fontWeight: 700, color: "var(--text-muted)", marginBottom: 6 }}
            >
              Preview ({parsedRows.length} items ready to import)
            </div>
            <div style={{ border: "1px solid var(--border)", borderRadius: 6, overflow: "hidden" }}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>SKU</th>
                    <th className="num">Stock</th>
                    <th className="num">Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedRows.slice(0, 5).map((r, i) => (
                    <tr key={i}>
                      <td style={{ fontWeight: 600 }}>{r.name}</td>
                      <td className="muted">{r.sku || "—"}</td>
                      <td className="num">{r.stock || "—"}</td>
                      <td className="num">{money(r.rate, r.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

// ============================================================================
// 2. Team Members Page (/team-members)
// ============================================================================

type TeamMemberPermissions = {
  role: string;
  roleLabel: string;
  level: number;
  modules: Record<string, boolean>;
  capabilities: Record<string, boolean>;
  customOverrides?: {
    modules?: Record<string, boolean>;
    capabilities?: Record<string, boolean>;
  };
};

type TeamMemberRow = {
  sourceId: string;
  userSourceId?: string;
  membershipSourceId?: string;
  username: string;
  firstName: string;
  lastName: string;
  fullName: string;
  jobTitle: string;
  role: string;
  roleKey: string;
  level: number;
  email: string;
  phone?: string;
  billableRate: number;
  status: string;
  avatarBg: string;
  avatarColor: string;
  avatarBorder: string;
  visibilityState: number;
  permissions: TeamMemberPermissions;
  isBackedByMembership?: boolean;
  /** False until the member has accepted their invite and set a password. */
  hasPassword: boolean;
  /** Which clients they can see (Client Access). */
  clientAccess: ClientAccess;
  rawJson?: Raw;
};

/**
 * Role presets keyed by label ("Admin"), straight from the server's role definitions
 * (src/shared/roles.ts), so what the invite form shows is what the server grants.
 */
const ROLE_PRESETS: Record<
  string,
  {
    key: RoleName;
    label: string;
    level: number;
    description: string;
    modules: Record<string, boolean>;
    capabilities: Record<string, boolean>;
  }
> = Object.fromEntries(
  Object.values(ROLE_DEFINITIONS).map((r) => [
    r.label,
    {
      key: r.role,
      label: r.label,
      level: r.level,
      description: r.description,
      modules: { ...r.modules },
      capabilities: { ...r.capabilities },
    },
  ]),
);

const MODULE_LABELS: Array<{ key: string; label: string }> = [
  { key: "dashboard", label: "Dashboard & KPIs" },
  { key: "clients", label: "Clients & Contacts" },
  { key: "invoices", label: "Invoices, Recurring & Retainers" },
  { key: "estimates", label: "Estimates & Proposals" },
  { key: "payments", label: "Payments & Checkout Links" },
  { key: "expenses", label: "Expenses & Receipts" },
  { key: "bills", label: "Bills" },
  { key: "vendors", label: "Vendors" },
  { key: "projects", label: "Projects" },
  { key: "timeTracking", label: "Time Tracking" },
  { key: "accounting", label: "Accounting & Journal Entries" },
  { key: "reports", label: "Financial & Tax Reports" },
  { key: "itemsAndServices", label: "Items and Services" },
  { key: "teamMembers", label: "Team Members" },
  { key: "banking", label: "Bank Connections" },
  { key: "apps", label: "Apps & Integrations" },
  { key: "settings", label: "Business Settings" },
];

const CAPABILITY_LABELS: Array<{ key: string; label: string }> = [
  { key: "canCreateInvoices", label: "Create & Send Invoices" },
  { key: "canPostJournalEntries", label: "Post Manual Journal Entries" },
  { key: "canViewAllReports", label: "View All Financial Reports" },
  { key: "canManageBankConnections", label: "Manage Bank Connections" },
  { key: "canApproveTimeAndExpenses", label: "Approve Time & Expenses" },
  { key: "canViewAllTimeEntries", label: "View All Team Time Entries" },
  { key: "canInviteTeamMembers", label: "Invite Team Members" },
  { key: "canEditTeamRoles", label: "Edit Team Roles & Permissions" },
  { key: "canDeleteTeamMembers", label: "Remove Team Members" },
  { key: "canDeleteRecords", label: "Delete Financial Records" },
  { key: "canManageMultipleBusinesses", label: "Switch & Manage Multiple Businesses" },
  { key: "canCreateBusiness", label: "Create New Business Entities" },
  { key: "canManageBilling", label: "Manage Subscription & Billing" },
];

const AVATAR_PALETTES = [
  { bg: "#dbeafe", color: "#1e40af", border: "#93c5fd" },
  { bg: "#fce7f3", color: "#9d174d", border: "#f48fb1" },
  { bg: "#ffedd5", color: "#9a3412", border: "#fdba74" },
  { bg: "#dcfce7", color: "#166534", border: "#86efac" },
  { bg: "#ede9fe", color: "#5b21b6", border: "#c4b5fd" },
];

/** Stable avatar colours derived from a hash of the member id/name. */
function getAvatarStyle(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return AVATAR_PALETTES[Math.abs(h) % AVATAR_PALETTES.length];
}

type InviteResult = { inviteUrl?: string; emailSent?: boolean; emailError?: string | null };

/** Shows an invite link the admin can copy when the invite email couldn't be sent. */
function InviteLinkModal({
  name,
  invite,
  onClose,
}: {
  name: string;
  invite: InviteResult;
  onClose: () => void;
}) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(invite.inviteUrl ?? "");
      toast("Invite link copied", "success");
    } catch {
      toast("Couldn't copy the link. Select it and copy it manually.", "error");
    }
  };
  return (
    <Modal
      title={`Invite link for ${name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Done
          </button>
          <button type="button" className="btn primary" onClick={copy}>
            Copy Link
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0 }}>
        {invite.emailError
          ? `The invite email wasn't sent: ${invite.emailError}`
          : "The invite email wasn't sent."}{" "}
        Share this link with {name} yourself. It works once and expires in 7 days.
      </p>
      <input
        className="input"
        readOnly
        value={invite.inviteUrl ?? ""}
        onFocus={(e) => e.currentTarget.select()}
        style={{ width: "100%" }}
      />
    </Modal>
  );
}

export function TeamMembersPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const { state: session } = useSession();
  const canInvite = session?.permissions.capabilities.canInviteTeamMembers === true;
  const [inviteLink, setInviteLink] = useState<{ name: string; invite: InviteResult } | null>(null);

  const teamApiQuery = useQuery({
    queryKey: ["team-members"],
    queryFn: async () => {
      const resp = await fetch("/api/team-members");
      if (!resp.ok) throw new Error("Failed to load team members");
      return resp.json() as Promise<{
        ok: boolean;
        data: Array<any>;
      }>;
    },
  });

  const [modalState, setModalState] = useState<{
    mode: "create" | "edit";
    member?: TeamMemberRow;
    initialTab?: "profile" | "permissions";
  } | null>(null);
  const [rolesModalOpen, setRolesModalOpen] = useState(false);
  const [defaultAccessOpen, setDefaultAccessOpen] = useState(false);
  // Settings → Team: the Client Access new members get when they accept their invite.
  const canEditTeam = session?.permissions.capabilities.canEditTeamRoles === true;
  const canReadSettings = session?.permissions.modules.settings === true;
  const teamSettingsQuery = useQuery({
    queryKey: ["settings", "team"],
    enabled: canReadSettings,
    queryFn: async () => {
      const resp = await fetch("/api/settings/team");
      if (!resp.ok) throw new Error("Failed to load team settings");
      return (await resp.json()) as { defaultClientAccess?: unknown };
    },
  });
  const teamDefaultAccess = normalizeClientAccess(teamSettingsQuery.data?.defaultClientAccess);
  const saveDefaultAccess = async (next: ClientAccess) => {
    const resp = await fetch("/api/settings/team", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultClientAccess: next }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      toast(data?.error || "Couldn't save the default client access", "error");
      return;
    }
    await qc.invalidateQueries({ queryKey: ["settings", "team"] });
    toast(
      "Default client access saved. New team members get it when they accept their invite.",
      "success",
    );
    setDefaultAccessOpen(false);
  };

  const teamMembers = useMemo<TeamMemberRow[]>(() => {
    const apiRows = teamApiQuery.data?.data ?? [];
    return apiRows.map((m) => {
      const style = getAvatarStyle(String(m.sourceId ?? m.email ?? m.fullName ?? ""));
      const roleKeyRaw = String(m.role || "");
      const roleLabel = String(
        m.roleLabel ||
          m.permissions?.roleLabel ||
          (roleKeyRaw ? roleKeyRaw[0].toUpperCase() + roleKeyRaw.slice(1) : "Employee"),
      );
      const preset = ROLE_PRESETS[roleLabel] || ROLE_PRESETS.Employee;
      return {
        sourceId: String(m.sourceId),
        userSourceId: String(m.userSourceId || m.sourceId),
        membershipSourceId: String(m.membershipSourceId || m.sourceId),
        username: String(m.username || String(m.email || "").split("@")[0] || "member"),
        firstName: String(m.firstName || "Team"),
        lastName: String(m.lastName || ""),
        fullName: String(m.fullName || m.name || `${m.firstName || ""} ${m.lastName || ""}`.trim()),
        jobTitle: String(m.jobTitle || roleLabel),
        role: roleLabel,
        roleKey: String(m.roleKey || preset.key),
        level: Number(m.level ?? m.permissions?.level ?? preset.level),
        email: String(m.email || ""),
        phone: String(m.phone || ""),
        billableRate: parseNum(m.billableRate ?? 0),
        status: String(m.status || "Active"),
        avatarBg: style.bg,
        avatarColor: style.color,
        avatarBorder: style.border,
        visibilityState: Number(m.visibilityState ?? 0),
        permissions: m.permissions || {
          role: preset.key,
          roleLabel: preset.label,
          level: preset.level,
          modules: { ...preset.modules },
          capabilities: { ...preset.capabilities },
        },
        isBackedByMembership: true,
        hasPassword: m.hasPassword === true,
        clientAccess: normalizeClientAccess(m.clientAccess),
        rawJson: m.rawJson,
      };
    });
  }, [teamApiQuery.data]);

  const refreshTeamQueries = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["team-members"] }),
      qc.invalidateQueries({ queryKey: ["resource", "users"] }),
      qc.invalidateQueries({ queryKey: ["resource", "businessMemberships"] }),
    ]);
  };

  const handleSaveMember = async (values: {
    username: string;
    firstName: string;
    lastName: string;
    email: string;
    role: string;
    jobTitle: string;
    billableRate: string;
    status: string;
    modules: Record<string, boolean>;
    capabilities: Record<string, boolean>;
    clientAccess: ClientAccess;
  }) => {
    const fullName = `${values.firstName} ${values.lastName}`.trim();
    const roleKey = (ROLE_PRESETS[values.role] ?? ROLE_PRESETS.Employee).key;
    // Save the role, plus only the toggles the inviter changed from that role's defaults.
    const overrides = permissionOverrides(roleKey, values.modules, values.capabilities);
    const existing = modalState?.member;
    const existingOverrides = existing
      ? permissionOverrides(
          (ROLE_PRESETS[existing.role] ?? ROLE_PRESETS.Employee).key,
          existing.permissions.modules,
          existing.permissions.capabilities,
        )
      : null;
    const permissionsChanged =
      !existing ||
      existing.role !== values.role ||
      JSON.stringify(overrides) !== JSON.stringify(existingOverrides);
    const payload = {
      username: values.username.trim().toLowerCase(),
      firstName: values.firstName.trim(),
      lastName: values.lastName.trim(),
      name: fullName,
      email: values.email.trim(),
      role: roleKey,
      jobTitle: values.jobTitle.trim(),
      billableRate: parseNum(values.billableRate),
      ...(modalState?.mode === "create" ? {} : { status: values.status || "Active" }),
      // Invites without changes carry no custom set; edits send it only when access changed
      // (null puts the member back on their role's defaults).
      ...(permissionsChanged && (overrides || existing) ? { customPermissions: overrides } : {}),
      // Client Access: sent for invites that limit it, and for edits that change it. Owners see every client.
      ...(roleKey !== "owner" &&
      JSON.stringify(values.clientAccess) !==
        JSON.stringify(existing?.clientAccess ?? teamDefaultAccess)
        ? { clientAccess: values.clientAccess }
        : {}),
    };

    try {
      if (modalState?.mode === "create") {
        const resp = await fetch("/api/team-members", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await resp.json().catch(() => ({}))) as InviteResult & {
          ok?: boolean;
          error?: string;
        };
        if (!resp.ok || data?.ok === false) {
          toast(data?.error || "Failed to add team member", "error");
          return;
        }
        if (data.emailSent) {
          toast(`Invited ${fullName}. They'll get an email to set their password.`, "success");
        } else if (data.inviteUrl) {
          setInviteLink({ name: fullName || values.email, invite: data });
        } else {
          toast(`Added ${fullName}`, "success");
        }
      } else if (modalState?.member) {
        const targetId = modalState.member.sourceId;
        const resp = await fetch(`/api/team-members/${encodeURIComponent(targetId)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data?.ok === false) {
          toast(data?.error || "Failed to update team member", "error");
          return;
        }
        toast(`Updated team member ${fullName} (${values.role})`, "success");
      }
    } catch (e) {
      toast(`Couldn't save team member: ${errMsg(e)}`, "error");
      return;
    }
    await refreshTeamQueries();
    setModalState(null);
  };

  const handleResendInvite = async (member: TeamMemberRow) => {
    try {
      const resp = await fetch(`/api/team-members/${encodeURIComponent(member.sourceId)}/invite`, {
        method: "POST",
      });
      const data = (await resp.json().catch(() => ({}))) as InviteResult & {
        ok?: boolean;
        error?: string;
      };
      if (!resp.ok || data?.ok === false) {
        toast(data?.error || "Couldn't resend the invite", "error");
        return;
      }
      if (data.emailSent) toast(`Invite re-sent to ${member.email}`, "success");
      else setInviteLink({ name: member.fullName || member.email, invite: data });
    } catch (e) {
      toast(`Couldn't resend the invite: ${errMsg(e)}`, "error");
    }
  };

  const handleSendPasswordReset = async (member: TeamMemberRow) => {
    if (!window.confirm(`Email ${member.fullName || member.email} a link to set a new password?`))
      return;
    try {
      const resp = await fetch(
        `/api/team-members/${encodeURIComponent(member.sourceId)}/reset-password`,
        { method: "POST" },
      );
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!resp.ok || data?.ok === false) {
        toast(data?.error || "Couldn't send the password reset", "error");
        return;
      }
      toast(`Password reset link sent to ${member.email}`, "success");
    } catch (e) {
      toast(`Couldn't send the password reset: ${errMsg(e)}`, "error");
    }
  };

  /** The server keeps at least one active owner; invited or suspended owners can be removed. */
  const isLastActiveOwner = (member: TeamMemberRow) =>
    member.role === "Owner" &&
    member.status === "Active" &&
    teamMembers.filter((m) => m.role === "Owner" && m.status === "Active").length <= 1;

  const handleArchiveMember = async (member: TeamMemberRow) => {
    if (isLastActiveOwner(member)) {
      toast("The only active Owner cannot be archived", "error");
      return;
    }
    const nextVis = member.visibilityState === 0 ? 1 : 0;
    const nextStatus = nextVis === 0 ? "Active" : "Archived";
    const resp = await fetch(`/api/team-members/${encodeURIComponent(member.sourceId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status: nextStatus,
        visibilityState: nextVis,
      }),
    }).catch(() => null);
    const data = resp ? await resp.json().catch(() => ({})) : {};
    if (!resp || !resp.ok || data?.ok === false) {
      toast(
        data?.error || `Couldn't ${nextVis === 0 ? "restore" : "archive"} ${member.fullName}`,
        "error",
      );
      return;
    }
    await refreshTeamQueries();
    toast(nextVis === 0 ? `Restored ${member.fullName}` : `Archived ${member.fullName}`, "success");
  };

  const handleDeleteMember = async (member: TeamMemberRow) => {
    if (isLastActiveOwner(member)) {
      toast("The only active Owner cannot be deleted", "error");
      return;
    }
    if (
      !window.confirm(
        `Remove ${member.fullName} from this business? They will no longer be able to sign in.`,
      )
    )
      return;
    const resp = await fetch(`/api/team-members/${encodeURIComponent(member.sourceId)}`, {
      method: "DELETE",
    }).catch(() => null);
    if (!resp) {
      toast("Couldn't reach the server", "error");
      return;
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) {
      toast(data?.error || "Failed to delete team member", "error");
      return;
    }
    await refreshTeamQueries();
    toast(`Removed ${member.fullName}`, "success");
  };

  const columns: ListColumn<TeamMemberRow>[] = [
    {
      key: "name",
      header: "Name / Username",
      subHeader: "Job Title",
      sortable: true,
      width: "26%",
      sortValue: (m) => m.fullName.toLowerCase(),
      render: (m) => (
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span
            style={{
              width: 36,
              height: 36,
              borderRadius: "50%",
              background: m.avatarBg,
              color: m.avatarColor,
              border: `1.5px solid ${m.avatarBorder}`,
              display: "grid",
              placeItems: "center",
              fontWeight: 700,
              fontSize: 13,
              flex: "none",
            }}
          >
            {initials(m.fullName)}
          </span>
          <div>
            <div className="cell-main" style={{ fontWeight: 600 }}>
              {m.fullName}{" "}
              <span className="muted" style={{ fontWeight: 500, fontSize: 12 }}>
                @{m.username}
              </span>
            </div>
            <div className="cell-sub">{m.jobTitle && m.jobTitle !== "—" ? m.jobTitle : m.role}</div>
          </div>
        </div>
      ),
    },
    {
      key: "role",
      header: "Role & Level",
      sortable: true,
      width: "16%",
      sortValue: (m) => m.level,
      render: (m) => (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontWeight: 600, color: "var(--ui-navy)" }}>{m.role}</span>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              width: "fit-content",
              fontSize: 11,
              fontWeight: 700,
              padding: "1px 7px",
              borderRadius: 999,
              background: m.level >= 80 ? "#dbeafe" : m.level >= 50 ? "#ede9fe" : "#f1f5f9",
              color: m.level >= 80 ? "#1d4ed8" : m.level >= 50 ? "#6d28d9" : "#475569",
            }}
          >
            Level {m.level}
          </span>
        </div>
      ),
    },
    {
      key: "access",
      header: "Access & Permissions",
      width: "18%",
      render: (m) => {
        const enabledModules = Object.values(m.permissions?.modules || {}).filter(Boolean).length;
        const hasCustom =
          Object.keys(m.permissions?.customOverrides?.modules || {}).length > 0 ||
          Object.keys(m.permissions?.customOverrides?.capabilities || {}).length > 0;
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600, color: "#334155" }}>
              {enabledModules} / {MODULE_LABELS.length} Modules
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="btn ghost sm"
                style={{ padding: "1px 6px", fontSize: 11, height: "auto" }}
                onClick={(e) => {
                  e.stopPropagation();
                  setModalState({ mode: "edit", member: m, initialTab: "permissions" });
                }}
              >
                <ShieldCheck size={12} /> Configure Access
              </button>
              {hasCustom && (
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 700,
                    padding: "1px 5px",
                    borderRadius: 4,
                    background: "#fef3c7",
                    color: "#92400e",
                  }}
                >
                  Custom
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    {
      key: "email",
      header: "Email",
      sortable: true,
      width: "18%",
      sortValue: (m) => m.email.toLowerCase(),
      render: (m) => <span className="muted">{m.email}</span>,
    },
    {
      key: "rate",
      header: "Billable Rate",
      sortable: true,
      num: true,
      width: "11%",
      sortValue: (m) => m.billableRate,
      render: (m) =>
        m.billableRate > 0 ? (
          <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
            {money(m.billableRate)}{" "}
            <span className="muted" style={{ fontSize: 11.5 }}>
              / hr
            </span>
          </span>
        ) : (
          <span className="faint">—</span>
        ),
    },
    {
      key: "status",
      header: "Status",
      width: "11%",
      render: (m) => <StatusBadge status={m.status} />,
    },
  ];

  return (
    <>
      <PageHeader
        title="Team Members"
        actions={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="btn" onClick={() => setRolesModalOpen(true)}>
              <ShieldCheck size={15} /> View Roles & Access Matrix
            </button>
            {canEditTeam && canReadSettings ? (
              <button type="button" className="btn" onClick={() => setDefaultAccessOpen(true)}>
                Default Client Access
              </button>
            ) : null}
            {canInvite ? (
              <button
                type="button"
                className="btn primary"
                onClick={() => setModalState({ mode: "create" })}
              >
                Invite Team Member
              </button>
            ) : null}
          </div>
        }
      />

      {/* OnboardingBanner ("Teams Make Collaboration Easier") */}
      <OnboardingBanner
        headline="Teams Make Collaboration Easier"
        storageKey="team-members"
        columns={[
          {
            title: "Save Time",
            illustration: "client-magic",
            description:
              "Manage Team Member information for free. You can also assign roles to collaborate more efficiently.",
            ctaLabel: "View Roles",
            onCtaClick: () => setRolesModalOpen(true),
          },
          {
            title: "Track Everything",
            illustration: "timer-clock",
            description:
              "Tracking time is easy, everyone that's invited can track time and log billable hours.",
            ...(canInvite
              ? {
                  ctaLabel: "Invite Team Member",
                  onCtaClick: () => setModalState({ mode: "create" }),
                }
              : {}),
          },
          {
            title: "Stay in Control",
            illustration: "proposal-ribbon",
            description:
              "Control what each person can see and do with roles and per-member permissions.",
            ctaLabel: "View Roles",
            onCtaClick: () => setRolesModalOpen(true),
          },
        ]}
      />

      {teamApiQuery.isError ? (
        <div className="card pad" style={{ marginBottom: 16, color: "#b91c1c" }}>
          Couldn't load team members.{" "}
          <button type="button" className="btn sm" onClick={() => teamApiQuery.refetch()}>
            Retry
          </button>
        </div>
      ) : null}

      <RecordTable<TeamMemberRow>
        title="All Team Members"
        rows={teamMembers}
        columns={columns}
        loading={teamApiQuery.isLoading}
        emptyMessage="No team members yet. Invite your first team member to collaborate."
        rowKey={(m) => m.sourceId}
        onQuickAdd={canInvite ? () => setModalState({ mode: "create" }) : undefined}
        quickAddTitle="Invite Team Member"
        onRowClick={(m) => setModalState({ mode: "edit", member: m })}
        searchPlaceholder="Search by name, @username, email, or role"
        headerRightExtra={
          <button type="button" className="btn ghost sm" onClick={() => setRolesModalOpen(true)}>
            View Roles
          </button>
        }
        filterPredicate={(m, q) =>
          m.fullName.toLowerCase().includes(q) ||
          m.username.toLowerCase().includes(q) ||
          m.email.toLowerCase().includes(q) ||
          m.role.toLowerCase().includes(q) ||
          m.jobTitle.toLowerCase().includes(q)
        }
        filterFields={[
          {
            key: "role",
            label: "Role",
            type: "select",
            options: ["Owner", "Admin", "Manager", "Accountant", "Employee", "Contractor"],
            match: (m, val) => m.role.toLowerCase() === val.toLowerCase(),
          },
          {
            key: "status",
            label: "Status",
            type: "select",
            options: ["Active", "Suspended", "Archived"],
            match: (m, val) => m.status.toLowerCase() === val.toLowerCase(),
          },
        ]}
        onEditRow={(m) => setModalState({ mode: "edit", member: m })}
        onArchiveRow={handleArchiveMember}
        onDeleteRow={handleDeleteMember}
        resourceLabel="Team Members"
        getVisibilityState={(m) => m.visibilityState}
        showArchivedToggle={true}
        showShareFeedback={true}
      />

      {/* Add / Edit Team Member Modal */}
      {modalState && (
        <TeamMemberFormModal
          mode={modalState.mode}
          member={modalState.member}
          initialTab={modalState.initialTab}
          defaultClientAccess={teamDefaultAccess}
          onClose={() => setModalState(null)}
          onSave={handleSaveMember}
          onAccountAction={(action, member) =>
            void (action === "invite"
              ? handleResendInvite(member)
              : handleSendPasswordReset(member))
          }
        />
      )}

      {inviteLink && (
        <InviteLinkModal
          name={inviteLink.name}
          invite={inviteLink.invite}
          onClose={() => setInviteLink(null)}
        />
      )}

      {defaultAccessOpen && (
        <DefaultClientAccessModal
          initial={teamDefaultAccess}
          onClose={() => setDefaultAccessOpen(false)}
          onSave={saveDefaultAccess}
        />
      )}

      {/* View Roles & Permissions Matrix Modal */}
      {rolesModalOpen && (
        <Modal
          title="Team Member Roles, Levels & Access Matrix"
          onClose={() => setRolesModalOpen(false)}
          footer={
            <button type="button" className="btn primary" onClick={() => setRolesModalOpen(false)}>
              Got It
            </button>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {Object.values(ROLE_PRESETS).map((preset) => {
              const enabledModules = MODULE_LABELS.filter((m) => preset.modules[m.key]).map(
                (m) => m.label,
              );
              return (
                <div
                  key={preset.key}
                  style={{
                    padding: "12px 14px",
                    border: "1px solid var(--border)",
                    borderRadius: 8,
                    background: "#f8fafc",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: 4,
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "var(--ui-navy)", fontSize: 14 }}>
                      {preset.label}
                    </div>
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 700,
                        padding: "2px 8px",
                        borderRadius: 999,
                        background: "#dbeafe",
                        color: "#1e40af",
                      }}
                    >
                      Level {preset.level} · {enabledModules.length}/{MODULE_LABELS.length} Modules
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12.5, marginBottom: 6 }}>
                    {preset.description}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {enabledModules.map((modLabel) => (
                      <span
                        key={modLabel}
                        style={{
                          fontSize: 11,
                          padding: "1px 6px",
                          borderRadius: 4,
                          background: "#e2e8f0",
                          color: "#334155",
                        }}
                      >
                        {modLabel}
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}

/**
 * Client Access, as in FreshBooks: All Clients Visible (optionally hiding some), or Only Specific
 * Clients Visible. The server applies it to every client record (src/server/services/record-scope.ts).
 */
function ClientAccessPicker({
  value,
  onChange,
}: {
  value: ClientAccess;
  onChange: (next: ClientAccess) => void;
}) {
  const clientsQuery = useResourceList<GenericRow>("clients");
  const [search, setSearch] = useState("");
  const clientRows = useMemo(
    () =>
      (clientsQuery.data ?? [])
        .map((c) => {
          const r = c as Raw;
          const name =
            String(r.organization ?? "").trim() ||
            [r.firstName, r.lastName].filter(Boolean).join(" ").trim() ||
            String(r.email ?? "") ||
            String(r.sourceId);
          return { id: String(r.sourceId), name };
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    [clientsQuery.data],
  );
  const shown = clientRows.filter((c) => c.name.toLowerCase().includes(search.toLowerCase()));
  const picked = new Set(value.clientIds);
  const toggle = (id: string, on: boolean) =>
    onChange({
      mode: value.mode,
      clientIds: on ? [...value.clientIds, id] : value.clientIds.filter((x) => x !== id),
    });
  const specific = value.mode === "specific";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        Choose which clients this team member can see. It applies to the clients and everything tied
        to them: invoices, estimates, payments, projects, time, expenses and reports.
      </p>
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
        <input
          type="radio"
          name="client-access-mode"
          checked={!specific}
          onChange={() => onChange({ mode: "all", clientIds: [] })}
        />
        <span>
          <strong>All Clients Visible</strong>
          <span className="muted"> (tick any clients to hide)</span>
        </span>
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13.5 }}>
        <input
          type="radio"
          name="client-access-mode"
          checked={specific}
          onChange={() => onChange({ mode: "specific", clientIds: [] })}
        />
        <strong>Only Specific Clients Visible</strong>
      </label>
      <input
        className="input"
        placeholder="Search clients"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div
        style={{
          maxHeight: 240,
          overflowY: "auto",
          padding: 8,
          border: "1px solid var(--border)",
          borderRadius: 6,
          display: "grid",
          gap: 6,
        }}
      >
        {clientsQuery.isLoading ? (
          <span className="muted">Loading clients…</span>
        ) : shown.length === 0 ? (
          <span className="muted">No clients found.</span>
        ) : (
          shown.map((c) => (
            <label
              key={c.id}
              style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}
            >
              <input
                type="checkbox"
                checked={picked.has(c.id)}
                onChange={(e) => toggle(c.id, e.target.checked)}
              />
              <span>{c.name}</span>
              {!specific && picked.has(c.id) ? <span className="muted">(hidden)</span> : null}
            </label>
          ))
        )}
      </div>
      <div className="muted" style={{ fontSize: 12.5 }}>
        {specific
          ? `${value.clientIds.length} client${value.clientIds.length === 1 ? "" : "s"} visible.`
          : value.clientIds.length
            ? `Every client except ${value.clientIds.length} visible.`
            : "Every client visible."}
      </div>
    </div>
  );
}

/** Settings → Team: the Client Access new team members get, like FreshBooks' default for Team Members. */
function DefaultClientAccessModal({
  initial,
  onClose,
  onSave,
}: {
  initial: ClientAccess;
  onClose: () => void;
  onSave: (next: ClientAccess) => Promise<void>;
}) {
  const [value, setValue] = useState<ClientAccess>(initial);
  const [saving, setSaving] = useState(false);
  return (
    <Modal
      title="Default Client Access"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={saving}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave(value);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? "Saving…" : "Save Default"}
          </button>
        </>
      }
    >
      <p style={{ marginTop: 0, fontSize: 13 }}>
        New team members get this when they accept their invite, unless you set their client access
        on the invite. Existing team members keep theirs.
      </p>
      <ClientAccessPicker value={value} onChange={setValue} />
    </Modal>
  );
}

function TeamMemberFormModal({
  mode,
  member,
  initialTab = "profile",
  onClose,
  onSave,
  onAccountAction,
  defaultClientAccess = DEFAULT_CLIENT_ACCESS,
}: {
  mode: "create" | "edit";
  member?: TeamMemberRow;
  initialTab?: "profile" | "permissions";
  /** Settings → Team default: what an invite starts with. */
  defaultClientAccess?: ClientAccess;
  onClose: () => void;
  onAccountAction?: (action: "invite" | "reset", member: TeamMemberRow) => void;
  onSave: (values: {
    username: string;
    firstName: string;
    lastName: string;
    email: string;
    role: string;
    jobTitle: string;
    billableRate: string;
    status: string;
    modules: Record<string, boolean>;
    capabilities: Record<string, boolean>;
    clientAccess: ClientAccess;
  }) => Promise<void>;
}) {
  const toast = useToast();
  const { state: session } = useSession();
  const [activeTab, setActiveTab] = useState<"profile" | "permissions" | "clients">(initialTab);
  const [clientAccess, setClientAccess] = useState<ClientAccess>(
    member?.clientAccess ?? defaultClientAccess,
  );
  const isSelf = Boolean(member && session?.user?.id === member.userSourceId);
  const [firstName, setFirstName] = useState(member?.firstName ?? "");
  const [lastName, setLastName] = useState(member?.lastName ?? "");
  const [username, setUsername] = useState(member?.username ?? "");
  const [email, setEmail] = useState(member?.email ?? "");
  const { currency: businessCurrency } = useBusinessProfile();
  const [role, setRole] = useState(member?.role ?? "Employee");
  const [status, setStatus] = useState(member?.status ?? "Active");
  const [jobTitle, setJobTitle] = useState(
    member?.jobTitle && member.jobTitle !== "—" ? member.jobTitle : "",
  );
  const [billableRate, setBillableRate] = useState(
    member?.billableRate ? String(member.billableRate) : "",
  );

  const initialPreset = ROLE_PRESETS[member?.role ?? "Employee"] || ROLE_PRESETS.Employee;
  const [modules, setModules] = useState<Record<string, boolean>>(() => ({
    ...initialPreset.modules,
    ...(member?.permissions?.modules || {}),
  }));
  const [capabilities, setCapabilities] = useState<Record<string, boolean>>(() => ({
    ...initialPreset.capabilities,
    ...(member?.permissions?.capabilities || {}),
  }));
  const [saving, setSaving] = useState(false);

  const ROLE_OPTIONS: Option[] = [
    { value: "Owner", label: "Owner (Level 100)", sublabel: "Full access to everything" },
    {
      value: "Admin",
      label: "Admin (Level 80)",
      sublabel: "Manage business, clients, billing & team",
    },
    {
      value: "Manager",
      label: "Manager (Level 60)",
      sublabel: "Clients, projects, invoices & expenses",
    },
    {
      value: "Accountant",
      label: "Accountant (Level 50)",
      sublabel: "Accounting, journal entries & reports",
    },
    {
      value: "Employee",
      label: "Employee (Level 30)",
      sublabel: "Time tracking, projects & expenses",
    },
    {
      value: "Contractor",
      label: "Contractor (Level 10)",
      sublabel: "Time tracking & assigned projects",
    },
  ];

  const STATUS_OPTIONS: Option[] = [
    ...(member?.status === "Invited"
      ? [{ value: "Invited", label: "Invited", sublabel: "Hasn't set a password yet" }]
      : []),
    { value: "Active", label: "Active", sublabel: "Can sign in and access permitted modules" },
    { value: "Suspended", label: "Suspended", sublabel: "Sign-in and API access blocked" },
  ];

  const handleRoleChange = (nextRole: string) => {
    setRole(nextRole);
    const preset = ROLE_PRESETS[nextRole] || ROLE_PRESETS.Employee;
    setModules({ ...preset.modules });
    setCapabilities({ ...preset.capabilities });
  };

  const handleResetPermissionsToRole = () => {
    const preset = ROLE_PRESETS[role] || ROLE_PRESETS.Employee;
    setModules({ ...preset.modules });
    setCapabilities({ ...preset.capabilities });
    toast(`Reset permissions to ${preset.label} (Level ${preset.level}) defaults`, "success");
  };

  const handleSubmit = async () => {
    if (!firstName.trim()) {
      toast("First Name is required", "error");
      return;
    }
    if (!email.trim()) {
      toast("Email is required", "error");
      return;
    }
    const resolvedUsername =
      username.trim().toLowerCase() ||
      email.trim().split("@")[0]?.toLowerCase() ||
      firstName.trim().toLowerCase();
    setSaving(true);
    try {
      await onSave({
        username: resolvedUsername,
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim(),
        role,
        jobTitle: jobTitle.trim(),
        billableRate,
        status,
        modules,
        capabilities,
        clientAccess,
      });
    } finally {
      setSaving(false);
    }
  };

  const currentPreset = ROLE_PRESETS[role] || ROLE_PRESETS.Employee;

  return (
    <Modal
      title={mode === "create" ? "Invite Team Member" : `Edit ${member?.fullName ?? "Team Member"}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={saving} onClick={handleSubmit}>
            {saving ? "Saving…" : mode === "create" ? "Send Invite" : "Save Changes"}
          </button>
        </>
      }
    >
      <div
        style={{
          display: "flex",
          gap: 8,
          borderBottom: "1px solid var(--border)",
          marginBottom: 14,
          paddingBottom: 8,
        }}
      >
        <button
          type="button"
          className={`btn sm ${activeTab === "profile" ? "primary" : "ghost"}`}
          onClick={() => setActiveTab("profile")}
        >
          Profile & Role
        </button>
        <button
          type="button"
          className={`btn sm ${activeTab === "permissions" ? "primary" : "ghost"}`}
          onClick={() => setActiveTab("permissions")}
        >
          <ShieldCheck size={14} /> Module Access & Capabilities (
          {Object.values(modules).filter(Boolean).length}/{MODULE_LABELS.length})
        </button>
        {role !== "Owner" && !isSelf ? (
          <button
            type="button"
            className={`btn sm ${activeTab === "clients" ? "primary" : "ghost"}`}
            onClick={() => setActiveTab("clients")}
          >
            Client Access
          </button>
        ) : null}
      </div>

      {activeTab === "clients" && role !== "Owner" && !isSelf ? (
        <>
          {mode === "create" ? (
            <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
              Left as is, they get the team's default client access when they accept the invite.
            </p>
          ) : null}
          <ClientAccessPicker value={clientAccess} onChange={setClientAccess} />
        </>
      ) : activeTab === "profile" || activeTab === "clients" ? (
        <div className="form-grid">
          <TextField
            label="First Name"
            value={firstName}
            onChange={setFirstName}
            required
            placeholder="e.g. Sarah"
          />
          <TextField
            label="Last Name"
            value={lastName}
            onChange={setLastName}
            required
            placeholder="e.g. Jenkins"
          />
          <TextField
            label="Username"
            value={username}
            onChange={setUsername}
            placeholder="e.g. sarah"
          />
          <TextField
            label="Email Address"
            value={email}
            onChange={setEmail}
            type="email"
            required
            placeholder="sarah@example.com"
          />
          {mode === "create" ? (
            <p className="muted" style={{ gridColumn: "1 / -1", margin: 0, fontSize: 13 }}>
              They'll get an email with a link to set their own password. If email isn't set up,
              you'll get a link to share with them instead.
            </p>
          ) : member && onAccountAction ? (
            <Field label="Sign-in">
              {member.hasPassword ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onAccountAction("reset", member)}
                >
                  Email a password reset link
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onAccountAction("invite", member)}
                >
                  Resend invite
                </button>
              )}
            </Field>
          ) : null}
          {mode === "edit" ? (
            <Field label="Account Status">
              <Select value={status} options={STATUS_OPTIONS} onChange={setStatus} />
            </Field>
          ) : null}
          <Field label="Role & Access Level">
            <Select value={role} options={ROLE_OPTIONS} onChange={handleRoleChange} />
          </Field>
          <Field label={`Billable Rate (${businessCurrency} per hour, optional)`}>
            <MoneyInput
              value={billableRate}
              onChange={setBillableRate}
              currency={businessCurrency}
            />
          </Field>
          <TextField
            label="Job Title"
            value={jobTitle}
            onChange={setJobTitle}
            full
            placeholder="e.g. Senior Developer, CPA Accountant"
          />
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "10px 12px",
              background: "#f0f7ff",
              border: "1px solid #bfdbfe",
              borderRadius: 8,
              fontSize: 12.5,
            }}
          >
            <div>
              <strong>
                {currentPreset.label} (Level {currentPreset.level})
              </strong>{" "}
              — Customize individual module visibility and action capabilities below.
            </div>
            <button type="button" className="btn ghost sm" onClick={handleResetPermissionsToRole}>
              Reset to Role Defaults
            </button>
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, color: "#0f172a" }}>
              Module Access ({MODULE_LABELS.length} Modules)
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 6,
                maxHeight: 210,
                overflowY: "auto",
                padding: 8,
                border: "1px solid var(--border)",
                borderRadius: 6,
                background: "#f8fafc",
              }}
            >
              {MODULE_LABELS.map((mod) => (
                <label
                  key={mod.key}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12.5,
                    cursor: role === "Owner" ? "not-allowed" : "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(modules[mod.key])}
                    disabled={role === "Owner"}
                    onChange={(e) =>
                      setModules((prev) => ({ ...prev, [mod.key]: e.target.checked }))
                    }
                  />
                  <span>{mod.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 8, color: "#0f172a" }}>
              Action Capabilities ({CAPABILITY_LABELS.length} Capabilities)
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 6,
                maxHeight: 180,
                overflowY: "auto",
                padding: 8,
                border: "1px solid var(--border)",
                borderRadius: 6,
                background: "#f8fafc",
              }}
            >
              {CAPABILITY_LABELS.map((cap) => (
                <label
                  key={cap.key}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 12.5,
                    cursor: role === "Owner" ? "not-allowed" : "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(capabilities[cap.key])}
                    disabled={role === "Owner"}
                    onChange={(e) =>
                      setCapabilities((prev) => ({ ...prev, [cap.key]: e.target.checked }))
                    }
                  />
                  <span>{cap.label}</span>
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
