import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  DollarSign,
  Edit2,
  MoreHorizontal,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { EmptyState, Loading, StatusBadge } from "../ui";
import { defaultCurrency, money } from "../../lib/format";
import { useToast } from "../toast";
import { FEEDBACK_URL } from "../../../shared/app-info";

/** Primitive top-level values of a row (rawJson and nested objects excluded), lower-cased for matching. */
function rowSearchText(row: unknown): string {
  if (!row || typeof row !== "object") return String(row ?? "").toLowerCase();
  const parts: string[] = [];
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    if (k === "rawJson" || v === null || v === undefined) continue;
    if (typeof v === "string" || typeof v === "number") parts.push(String(v));
  }
  return parts.join(" \u0000 ").toLowerCase();
}

// ---------- Cell Helpers ----------

export function StackedCell({
  primary,
  secondary,
  primaryHref,
  accentBarColor,
}: {
  primary: ReactNode;
  secondary?: ReactNode;
  primaryHref?: boolean;
  accentBarColor?: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "stretch", gap: 10 }}>
      {accentBarColor && (
        <span
          style={{
            width: 3,
            borderRadius: 2,
            background: accentBarColor,
            flex: "none",
          }}
        />
      )}
      <div style={{ minWidth: 0 }}>
        <div className="cell-main" style={primaryHref ? { color: "var(--accent)" } : undefined}>
          {primary}
        </div>
        {secondary !== undefined && secondary !== null && secondary !== "" && (
          <div className="cell-sub">{secondary}</div>
        )}
      </div>
    </div>
  );
}

export function AmountStatusCell({
  amount,
  currency,
  status,
  subtext,
  hasAttachment,
}: {
  amount: number | string | null | undefined;
  currency?: string | null;
  status?: string | null;
  subtext?: ReactNode;
  hasAttachment?: boolean;
}) {
  const cur = currency || undefined;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
        {hasAttachment && <Paperclip size={13} style={{ color: "#64748b" }} />}
        <span style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
          {money(amount, cur)}
        </span>
        <span style={{ fontSize: 11.5, color: "var(--text-muted)", textTransform: "uppercase" }}>
          {cur}
        </span>
      </div>
      {status && <StatusBadge status={status} />}
      {subtext && <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{subtext}</div>}
    </div>
  );
}

// ---------- Filter & Column Types ----------

export type FilterField = {
  key: string;
  label: string;
  type?: "select" | "text" | "date";
  options?: Array<{ value: string; label: string } | string>;
  placeholder?: string;
  match?: (row: any, filterVal: string) => boolean;
};

export type ListColumn<T> = {
  key: string;
  header: ReactNode;
  subHeader?: ReactNode;
  secondaryHeader?: ReactNode;
  num?: boolean;
  sortable?: boolean;
  width?: string | number;
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
  secondarySortValue?: (row: T) => string | number;
};

export type RowAction<T> = {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onClick: (row: T) => void;
  /** Show the action only for rows where this returns true (e.g. Restore only on archived rows). */
  isVisible?: (row: T) => boolean;
};

export type BulkAction<T> = {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onClick: (selectedRows: T[], clearSelection: () => void) => void;
};

export interface ListTableProps<T> {
  title: string;
  rows: T[];
  columns: ListColumn<T>[];
  rowKey: (row: T, index: number) => string;
  onRowClick?: (row: T) => void;
  /** Shows the square 26x26px green [+] button next to the section title */
  onQuickAdd?: () => void;
  quickAddTitle?: string;
  /** Optional dashed "+ New Expense" / "+ New Entry" full-width button row above table body */
  dashedAddRow?: { label: string; onClick: () => void };
  /** Optional banner row inside table header (e.g. duplicate expense notice) */
  noticeBanner?: ReactNode;
  /** Search & Advanced Search */
  searchPlaceholder?: string;
  showSearch?: boolean;
  advancedLabel?: string;
  filterPredicate?: (row: T, query: string) => boolean;
  filterFields?: FilterField[];
  advancedSearchContent?: ReactNode;
  headerRightExtra?: ReactNode;
  /** Checkboxes & bulk actions */
  selectable?: boolean;
  bulkActions?: BulkAction<T>[];
  onBulkArchive?: (rows: T[]) => void;
  onBulkDelete?: (rows: T[]) => void;
  onBulkMarkPaid?: (rows: T[]) => void;
  onBulkMarkSent?: (rows: T[]) => void;
  /** Floating hover action pill on rows */
  onEditRow?: (row: T) => void;
  onDuplicateRow?: (row: T) => void;
  onAddPaymentRow?: (row: T) => void;
  onArchiveRow?: (row: T) => void;
  onDeleteRow?: (row: T) => void;
  onSendEmailRow?: (row: T) => void;
  moreRowActions?: RowAction<T>[];
  /** Archived & Deleted toggle + Feedback footer */
  resourceLabel?: string;
  getVisibilityState?: (row: T) => number | null | undefined;
  showArchivedToggle?: boolean;
  showShareFeedback?: boolean;
  pageSizeDefault?: number;
  loading?: boolean;
  emptyMessage?: string;
  /** Ask before deleting rows (default true). Turn off only when the handler confirms itself. */
  confirmDelete?: boolean;
}

export function ListTable<T>({
  title,
  rows,
  columns,
  rowKey,
  onRowClick,
  onQuickAdd,
  quickAddTitle = "Create New",
  dashedAddRow,
  noticeBanner,
  searchPlaceholder = "Search",
  showSearch = true,
  advancedLabel,
  filterPredicate,
  filterFields,
  advancedSearchContent,
  headerRightExtra,
  selectable = true,
  bulkActions,
  onBulkArchive,
  onBulkDelete,
  onBulkMarkPaid,
  onBulkMarkSent,
  onEditRow,
  onDuplicateRow,
  onAddPaymentRow,
  onArchiveRow,
  onDeleteRow,
  onSendEmailRow,
  moreRowActions,
  resourceLabel,
  getVisibilityState,
  showArchivedToggle = true,
  showShareFeedback = false,
  pageSizeDefault = 30,
  loading = false,
  emptyMessage = "No matching records found.",
  confirmDelete = true,
}: ListTableProps<T>) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const [advOpen, setAdvOpen] = useState(false);
  const [draftFilters, setDraftFilters] = useState<Record<string, string>>({});
  const [appliedFilters, setAppliedFilters] = useState<Record<string, string>>({});
  const [sortKey, setSortKey] = useState<string | null>(() => {
    const firstSortable = columns.find((c) => c.sortable);
    return firstSortable?.key ?? null;
  });
  const [sortDir, setSortDir] = useState<1 | -1>(-1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [openMoreRowKey, setOpenMoreRowKey] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"active" | "archived" | "deleted">("active");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(pageSizeDefault);

  const defaultVisibilityExtractor = (row: any): number => {
    if (getVisibilityState) {
      const v = getVisibilityState(row);
      if (typeof v === "number") return v;
    }
    const v =
      row?.visibilityState ??
      row?.visibility_state ??
      row?.rawJson?.vis_state ??
      row?.rawJson?.visibility_state ??
      0;
    return Number(v) || 0;
  };

  // Filter by active / archived / deleted visibilityState, search text, and advanced filters
  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      const vis = defaultVisibilityExtractor(row);
      if (viewMode === "active" && vis !== 0) return false;
      if (viewMode === "archived" && vis !== 1) return false;
      if (viewMode === "deleted" && vis !== 2) return false;

      // Default matching looks at the row's own top-level values plus each column's sort value,
      // never at rawJson or key names (so "paid" doesn't match every row with a paid* field).
      let text: string | null = null;
      const searchText = () => {
        if (text === null) {
          const colVals = columns
            .map((c) => (c.sortValue ? String(c.sortValue(row)) : ""))
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          text = `${rowSearchText(row)} ${colVals}`;
        }
        return text;
      };

      if (q) {
        if (filterPredicate) {
          if (!filterPredicate(row, q)) return false;
        } else if (!searchText().includes(q)) {
          return false;
        }
      }

      if (filterFields) {
        for (const field of filterFields) {
          const val = appliedFilters[field.key];
          if (!val) continue;
          if (field.match) {
            if (!field.match(row, val)) return false;
          } else {
            if (!searchText().includes(val.toLowerCase())) return false;
          }
        }
      }
      return true;
    });
  }, [rows, columns, search, viewMode, appliedFilters, filterPredicate, filterFields]);

  // Sort rows
  const sortedRows = useMemo(() => {
    if (!sortKey) return filteredRows;
    const col = columns.find((c) => c.key === sortKey);
    if (!col?.sortValue) return filteredRows;
    return [...filteredRows].sort((a, b) => {
      const av = col.sortValue!(a);
      const bv = col.sortValue!(b);
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      return 0;
    });
  }, [filteredRows, sortKey, sortDir, columns]);

  const total = sortedRows.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const startIdx = (safePage - 1) * pageSize;
  const pageRows = sortedRows.slice(startIdx, startIdx + pageSize);

  const pageRowKeys = pageRows.map((r, i) => rowKey(r, startIdx + i));
  const allPageSelected = pageRowKeys.length > 0 && pageRowKeys.every((k) => selectedIds.has(k));

  const toggleSelectAllPage = () => {
    const next = new Set(selectedIds);
    if (allPageSelected) {
      for (const k of pageRowKeys) next.delete(k);
    } else {
      for (const k of pageRowKeys) next.add(k);
    }
    setSelectedIds(next);
  };

  const toggleSelectRow = (k: string) => {
    const next = new Set(selectedIds);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setSelectedIds(next);
  };

  const selectedRows = useMemo(
    () => sortedRows.filter((r, i) => selectedIds.has(rowKey(r, i))),
    [sortedRows, selectedIds, rowKey],
  );

  const clearSelection = () => setSelectedIds(new Set());

  /** Run a (possibly async) handler and surface failures instead of leaving an unhandled rejection. */
  const runSafely = (fn: () => unknown) => {
    try {
      const result = fn();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).catch((err: unknown) =>
          toast(err instanceof Error ? err.message : "Something went wrong", "error"),
        );
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Something went wrong", "error");
    }
  };

  const confirmed = (count: number) =>
    !confirmDelete ||
    window.confirm(
      count === 1
        ? "Delete this item? This can't be undone."
        : `Delete ${count} items? This can't be undone.`,
    );

  const deleteOne = (row: T) => {
    if (!onDeleteRow || !confirmed(1)) return;
    runSafely(() => onDeleteRow(row));
  };

  const canArchive = Boolean(onBulkArchive || onArchiveRow);

  // Currency filter options come from the records themselves (plus the business currency), never a fixed list.
  const rowCurrencies = useMemo(() => {
    const set = new Set<string>();
    const base = defaultCurrency();
    if (base) set.add(base);
    for (const r of rows as Array<Record<string, unknown>>) {
      const code = r?.currencyCode ?? r?.currency_code ?? r?.currency;
      if (typeof code === "string" && code) set.add(code.toUpperCase());
    }
    return Array.from(set).sort();
  }, [rows]);

  const activeFilterEntries = Object.entries(appliedFilters).filter(([, v]) => Boolean(v));

  const hasRowHoverActions = Boolean(
    onEditRow ||
    onDuplicateRow ||
    onAddPaymentRow ||
    onArchiveRow ||
    onDeleteRow ||
    onSendEmailRow ||
    (moreRowActions && moreRowActions.length > 0),
  );

  const effectiveResourceLabel = resourceLabel || title.replace(/^All\s+/i, "").trim() || "Items";

  return (
    <section className="ui-table-section">
      {/* Archived/Deleted Mode Banner */}
      {viewMode !== "active" && (
        <div
          className="notice mb"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>
            Viewing <strong>{viewMode}</strong> {effectiveResourceLabel.toLowerCase()}.
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setViewMode("active");
              setPage(1);
            }}
          >
            Back to Active {effectiveResourceLabel}
          </button>
        </div>
      )}

      {/* Title Bar + Combined Search / Advanced Search Pill */}
      <div className="ui-table-titlebar">
        <div className="ui-table-title-left">
          <h2>{title}</h2>
          {onQuickAdd && (
            <button
              type="button"
              className="ui-quick-add-btn"
              title={quickAddTitle}
              aria-label={quickAddTitle}
              onClick={onQuickAdd}
            >
              <Plus />
            </button>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          {headerRightExtra}
          {showSearch && (
            <search className="ui-search-pill">
              <div className="ui-search-pill-input">
                <Search />
                <input
                  type="search"
                  placeholder={searchPlaceholder}
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                />
                {search && (
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: "transparent",
                      padding: 0,
                      cursor: "pointer",
                      color: "var(--text-faint)",
                      display: "grid",
                    }}
                    onClick={() => {
                      setSearch("");
                      setPage(1);
                    }}
                    aria-label="Clear search"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`ui-search-pill-btn ${advOpen || activeFilterEntries.length > 0 ? "active" : ""}`}
                onClick={() => setAdvOpen((v) => !v)}
                title="Advanced Search"
              >
                <SlidersHorizontal size={14} />
                {advancedLabel && <span>{advancedLabel}</span>}
                <ChevronDown size={13} />
              </button>
            </search>
          )}
        </div>
      </div>

      {/* Active Filter Chips */}
      {activeFilterEntries.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
          <span style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
            Filters:
          </span>
          {activeFilterEntries.map(([k, v]) => {
            const fDef = filterFields?.find((f) => f.key === k);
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
                {fDef?.label ?? k}: {v}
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
                    const next = { ...appliedFilters };
                    delete next[k];
                    setAppliedFilters(next);
                    setDraftFilters(next);
                    setPage(1);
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
              setAppliedFilters({});
              setDraftFilters({});
              setPage(1);
            }}
          >
            Clear All
          </button>
        </div>
      )}

      {/* Collapsible Advanced Search Multi-Field Panel */}
      {advOpen && (
        <div className="adv-panel">
          {advancedSearchContent ? (
            advancedSearchContent
          ) : (
            <>
              <div className="adv-grid">
                {(
                  filterFields ?? [
                    {
                      key: "status",
                      label: "Status",
                      type: "select",
                      options: [
                        "Draft",
                        "Sent",
                        "Viewed",
                        "Paid",
                        "Overdue",
                        "Accepted",
                        "Invoiced",
                      ],
                    },
                    {
                      key: "currency",
                      label: "Currency",
                      type: "select",
                      options: rowCurrencies,
                    },
                    {
                      key: "date",
                      label: "Date / Year",
                      type: "text",
                      placeholder: `e.g. ${new Date().getFullYear()}`,
                    },
                  ]
                ).map((field) => (
                  <div className="field" key={field.key}>
                    <label>{field.label}</label>
                    {field.type === "select" || field.options ? (
                      <select
                        className="select"
                        value={draftFilters[field.key] ?? ""}
                        onChange={(e) =>
                          setDraftFilters((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      >
                        <option value="">All {field.label}s</option>
                        {(field.options ?? []).map((opt) => {
                          const o = typeof opt === "string" ? { value: opt, label: opt } : opt;
                          return (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          );
                        })}
                      </select>
                    ) : (
                      <input
                        className="input"
                        type={field.type === "date" ? "date" : "text"}
                        placeholder={field.placeholder ?? `Filter by ${field.label.toLowerCase()}…`}
                        value={draftFilters[field.key] ?? ""}
                        onChange={(e) =>
                          setDraftFilters((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setDraftFilters({});
                    setAppliedFilters({});
                    setAdvOpen(false);
                    setPage(1);
                  }}
                >
                  Reset
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => {
                    setAppliedFilters({ ...draftFilters });
                    setAdvOpen(false);
                    setPage(1);
                  }}
                >
                  Apply
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Contextual Bulk Action Bar when rows are selected */}
      {selectable && selectedRows.length > 0 && (
        <div className="ui-bulk-bar">
          <span className="ui-bulk-count">Selected: {selectedRows.length}</span>
          {bulkActions ? (
            bulkActions.map((ba) => (
              <button
                key={ba.label}
                type="button"
                className={`btn sm ${ba.danger ? "danger" : ""}`}
                onClick={() => ba.onClick(selectedRows, clearSelection)}
              >
                {ba.icon}
                {ba.label}
              </button>
            ))
          ) : (
            <>
              {onEditRow && selectedRows.length === 1 && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    onEditRow(selectedRows[0]);
                    clearSelection();
                  }}
                >
                  <Edit2 size={13} /> Edit
                </button>
              )}
              {onBulkMarkPaid && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    onBulkMarkPaid(selectedRows);
                    clearSelection();
                  }}
                >
                  <CheckCircle2 size={13} /> Mark as Paid
                </button>
              )}
              {onBulkMarkSent && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    onBulkMarkSent(selectedRows);
                    clearSelection();
                  }}
                >
                  <Send size={13} /> Mark as Sent
                </button>
              )}
              {canArchive && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    const rowsToArchive = selectedRows;
                    if (onBulkArchive) runSafely(() => onBulkArchive(rowsToArchive));
                    else if (onArchiveRow)
                      rowsToArchive.forEach((r) => runSafely(() => onArchiveRow(r)));
                    clearSelection();
                  }}
                >
                  <Archive size={13} /> Archive
                </button>
              )}
              {(onBulkDelete || onDeleteRow) && (
                <button
                  type="button"
                  className="btn sm danger"
                  onClick={() => {
                    const rowsToDelete = selectedRows;
                    if (!confirmed(rowsToDelete.length)) return;
                    if (onBulkDelete) runSafely(() => onBulkDelete(rowsToDelete));
                    else if (onDeleteRow)
                      rowsToDelete.forEach((r) => runSafely(() => onDeleteRow(r)));
                    clearSelection();
                  }}
                >
                  <Trash2 size={13} /> Delete
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={clearSelection}
          >
            Clear
          </button>
        </div>
      )}

      {/* Table */}
      <div className="table-wrap">
        <table className="tbl ui-table">
          <thead>
            <tr>
              {selectable && (
                <th style={{ width: 36, paddingRight: 4 }}>
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={allPageSelected}
                    onChange={toggleSelectAllPage}
                    aria-label="Select all rows on page"
                  />
                </th>
              )}
              {columns.map((c) => {
                const isSorted = sortKey === c.key;
                const rawSub = c.subHeader ?? c.secondaryHeader;
                const cleanHeader =
                  typeof c.header === "string" && rawSub
                    ? c.header.replace(/\s*\/\s*$/, "")
                    : c.header;
                const cleanSub =
                  typeof rawSub === "string" ? rawSub.replace(/^\s*\/\s*/, "") : rawSub;
                return (
                  <th
                    key={c.key}
                    style={c.width ? { width: c.width } : undefined}
                    className={`${c.num ? "num" : ""} ${c.sortable ? "sortable" : ""}`}
                    onClick={() => {
                      if (!c.sortable) return;
                      if (sortKey === c.key) setSortDir((d) => (d === 1 ? -1 : 1));
                      else {
                        setSortKey(c.key);
                        setSortDir(-1);
                      }
                    }}
                  >
                    <span className={isSorted ? "th-active" : ""}>
                      {cleanHeader}
                      {c.sortable && isSorted && (
                        <span className="arrow">{sortDir === 1 ? "▲" : "▼"}</span>
                      )}
                    </span>
                    {cleanSub && (
                      <>
                        {" / "}
                        <div style={{ fontWeight: 400, color: "var(--text-muted)", marginTop: 1 }}>
                          {cleanSub}
                        </div>
                      </>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          {(noticeBanner || dashedAddRow) && (
            <tbody>
              <tr style={{ cursor: "default", background: "transparent" }}>
                <td
                  colSpan={columns.length + (selectable ? 1 : 0)}
                  style={{ padding: "6px 0 4px", borderBottom: 0 }}
                >
                  {noticeBanner && <div style={{ margin: "2px 0 6px" }}>{noticeBanner}</div>}
                  {dashedAddRow && (
                    <button
                      type="button"
                      className="ui-dashed-add-row"
                      onClick={dashedAddRow.onClick}
                    >
                      <Plus size={16} />
                      <span>{dashedAddRow.label}</span>
                    </button>
                  )}
                </td>
              </tr>
            </tbody>
          )}

          {!loading && pageRows.length > 0 && (
            <tbody>
              {pageRows.map((row, idx) => {
                const rk = rowKey(row, startIdx + idx);
                const isSel = selectedIds.has(rk);
                return (
                  <tr
                    key={rk}
                    className={isSel ? "selected" : ""}
                    onClick={() => onRowClick?.(row)}
                  >
                    {selectable && (
                      <td
                        style={{ width: 36, paddingRight: 4, verticalAlign: "middle" }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          className="ui-checkbox"
                          checked={isSel}
                          onChange={() => toggleSelectRow(rk)}
                          aria-label={`Select row ${idx + 1}`}
                        />
                      </td>
                    )}
                    {columns.map((c, colIdx) => {
                      const isLastCol = colIdx === columns.length - 1;
                      return (
                        <td
                          key={c.key}
                          style={c.width ? { width: c.width } : undefined}
                          className={`${c.num ? "num" : ""} ${isLastCol && hasRowHoverActions ? "ui-row-hover-cell" : ""}`}
                        >
                          {c.render(row)}
                          {isLastCol && hasRowHoverActions && (
                            <div className="ui-row-hover-pill" onClick={(e) => e.stopPropagation()}>
                              {onEditRow && (
                                <button
                                  type="button"
                                  className="ui-row-hover-btn"
                                  title="Edit"
                                  onClick={() => onEditRow(row)}
                                >
                                  <Edit2 />
                                </button>
                              )}
                              {onDuplicateRow && (
                                <button
                                  type="button"
                                  className="ui-row-hover-btn"
                                  title="Duplicate"
                                  onClick={() => onDuplicateRow(row)}
                                >
                                  <Copy />
                                </button>
                              )}
                              {onAddPaymentRow && (
                                <button
                                  type="button"
                                  className="ui-row-hover-btn"
                                  title="Add Payment"
                                  onClick={() => onAddPaymentRow(row)}
                                >
                                  <DollarSign />
                                </button>
                              )}
                              {onArchiveRow && (
                                <button
                                  type="button"
                                  className="ui-row-hover-btn"
                                  title="Archive"
                                  onClick={() => onArchiveRow(row)}
                                >
                                  <Archive />
                                </button>
                              )}
                              {onDeleteRow && !moreRowActions && !onSendEmailRow && (
                                <button
                                  type="button"
                                  className="ui-row-hover-btn"
                                  title="Delete"
                                  onClick={() => deleteOne(row)}
                                >
                                  <Trash2 />
                                </button>
                              )}
                              {(moreRowActions ||
                                onSendEmailRow ||
                                (onDeleteRow && (moreRowActions || onSendEmailRow))) && (
                                <div style={{ position: "relative" }}>
                                  <button
                                    type="button"
                                    className="ui-row-hover-btn"
                                    title="More Actions"
                                    onClick={() => setOpenMoreRowKey((k) => (k === rk ? null : rk))}
                                  >
                                    <MoreHorizontal />
                                  </button>
                                  {openMoreRowKey === rk && (
                                    <div
                                      className="menu"
                                      style={{ right: 0, top: "calc(100% + 4px)", minWidth: 180 }}
                                      onClick={() => setOpenMoreRowKey(null)}
                                    >
                                      {onSendEmailRow && (
                                        <button type="button" onClick={() => onSendEmailRow(row)}>
                                          <Send size={14} /> Send by Email
                                        </button>
                                      )}
                                      {(moreRowActions ?? [])
                                        .filter((act) => !act.isVisible || act.isVisible(row))
                                        .map((act) => (
                                          <button
                                            key={act.label}
                                            type="button"
                                            style={act.danger ? { color: "var(--red)" } : undefined}
                                            onClick={() => act.onClick(row)}
                                          >
                                            {act.icon}
                                            {act.label}
                                          </button>
                                        ))}
                                      {onDeleteRow && (
                                        <button
                                          type="button"
                                          style={{ color: "var(--red)" }}
                                          onClick={() => deleteOne(row)}
                                        >
                                          <Trash2 size={14} /> Delete
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          )}
        </table>

        {loading && <Loading />}
        {!loading && pageRows.length === 0 && <EmptyState message={emptyMessage} />}
      </div>

      {/* Pagination Footer (1-30 of 610 with page-range select dropdown) */}
      {total > 0 && (
        <div className="pagination">
          {pageCount > 1 ? (
            <>
              <select
                className="select"
                style={{ height: 30, padding: "0 8px", fontWeight: 700 }}
                value={safePage}
                onChange={(e) => setPage(Number(e.target.value))}
                aria-label="Page range"
              >
                {Array.from({ length: pageCount }, (_, i) => {
                  const s = i * pageSize + 1;
                  const e = Math.min(total, (i + 1) * pageSize);
                  return (
                    <option key={i + 1} value={i + 1}>
                      {s}–{e}
                    </option>
                  );
                })}
              </select>
              <span>
                of <strong>{total}</strong>
              </span>
            </>
          ) : (
            <span>
              <strong>1–{total}</strong> of <strong>{total}</strong>
            </span>
          )}
          <div className="spacer" />
          {total > 15 && (
            <>
              <span className="muted" style={{ fontSize: 12.5 }}>
                Per page:
              </span>
              <select
                className="select"
                style={{ height: 30, padding: "0 8px" }}
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
              >
                {[15, 30, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </>
          )}
          {pageCount > 1 && (
            <>
              <button
                type="button"
                className="page-btn"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
                aria-label="Previous page"
              >
                <ChevronLeft size={15} />
              </button>
              <button
                type="button"
                className="page-btn"
                disabled={safePage >= pageCount}
                onClick={() => setPage(safePage + 1)}
                aria-label="Next page"
              >
                <ChevronRight size={15} />
              </button>
            </>
          )}
        </div>
      )}

      {/* Centered "View Archived <Resource>" button + "or deleted" below */}
      {showArchivedToggle && (
        <div className="ui-archived-footer">
          <button
            type="button"
            className="ui-view-archived-btn"
            onClick={() => {
              setViewMode((m) => (m === "archived" ? "active" : "archived"));
              setPage(1);
            }}
          >
            {viewMode === "archived" ? (
              <>
                <RotateCcw size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                View Active {effectiveResourceLabel}
              </>
            ) : (
              `View Archived ${effectiveResourceLabel}`
            )}
          </button>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            or{" "}
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                padding: 0,
                color: "var(--text-muted)",
                textDecoration: "underline",
                cursor: "pointer",
                font: "inherit",
              }}
              onClick={() => {
                setViewMode((m) => (m === "deleted" ? "active" : "deleted"));
                setPage(1);
              }}
            >
              {viewMode === "deleted" ? "active" : "deleted"}
            </button>
          </div>
        </div>
      )}

      {/* Feedback footer: opens the project's issue tracker */}
      {showShareFeedback && (
        <div className="ui-share-feedback">
          We’d like to hear your thoughts on how we can make {effectiveResourceLabel} better.{" "}
          <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
            Share Feedback
          </a>
        </div>
      )}
    </section>
  );
}
