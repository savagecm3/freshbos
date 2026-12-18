import { useEffect, useMemo, useRef, useState } from "react";
import { RecordChangeHistory } from "./documents/record-change-history";
import { LockedSettingsNote } from "../components/locked-settings-note";
import type { ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  Trash2,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  FileText,
  Image as ImageIcon,
  Info,
  Paperclip,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Tag,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  ApiError,
  apiGet,
  apiSend,
  clientNameMap,
  useCreateResource,
  useDeleteResource,
  useExpenses,
  useResourceList,
  useSaveSettings,
  useSettingsSection,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, ExpenseRow, GenericRow } from "../lib/api";
import {
  CategoryIcon,
  ListTable as DataTable,
  OnboardingBanner,
  RecentCardsSection,
  RecentReceiptCard,
} from "../components/kit";
import type { ListColumn } from "../components/kit";
import { Dropdown, PageHeader, StatusBadge } from "../components/ui";
import { CameraCaptureButton } from "../components/camera-capture";
import { useToast } from "../components/toast";
import { exportCsv, parseCsv, readFileText } from "../lib/csv";
import { defaultCurrency, formatDate, money } from "../lib/format";
import { useToday } from "../lib/business";
import { fromMinor, toMinor } from "../../shared/business";
import {
  RECEIPT_ACCEPT,
  currencyOptions,
  parseAmount,
  uploadFile,
  useBaseCurrency,
} from "./ops/shared";
import { SafePdfFrame } from "./ops/FilePreview";
import { ExpensesSubTabs } from "./recurring-expenses";
import { useAccountMappingOptions } from "./reporting/chart-of-accounts";
import { BulkEditExpensesModal, bulkUpdateExpenses, MAX_BULK_EXPENSES } from "./expense-bulk-edit";
import type { BulkEditMode } from "./expense-bulk-edit";

// ─── Local Types & Hooks for Expenses / Files ────────────────────────────────

export type FileRow = {
  id?: number;
  source_id: string;
  original_filename?: string | null;
  local_path?: string | null;
  media_type?: string | null;
  byte_length?: number | null;
  sha256?: string | null;
  storage_status?: string | null;
  downloaded_at?: string | null;
  entity_type?: string | null;
  entity_source_id?: string | null;
  relation?: string | null;
  raw_json?: unknown;
};

type ExpenseDetailResponse = {
  data: {
    expense: ExpenseRow & Record<string, unknown>;
    category: (GenericRow & Record<string, unknown>) | null;
    taxes: Array<Record<string, unknown>>;
    attachments: Array<Record<string, unknown>>;
  };
};

function useExpenseDetail(sourceId: string | null) {
  return useQuery({
    enabled: Boolean(sourceId),
    queryKey: ["expense-detail", sourceId],
    queryFn: () =>
      apiGet<ExpenseDetailResponse>(`/api/expenses/${encodeURIComponent(sourceId ?? "")}`).then(
        (r) => r.data,
      ),
  });
}

function useUpdateExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sourceId, patch }: { sourceId: string; patch: Record<string, unknown> }) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "PUT", patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

function useDeleteExpenseItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sourceId: string) =>
      apiSend(`/api/expenses/${encodeURIComponent(sourceId)}`, "DELETE"),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["expense-detail"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}

function useDownloadedFiles() {
  return useQuery({
    queryKey: ["files"],
    queryFn: () => apiGet<{ data: FileRow[] }>("/api/files").then((r) => r.data ?? []),
  });
}

// ─── Local Modal Component ───────────────────────────────────────────────────

function LocalModal({
  title,
  onClose,
  wide,
  footer,
  children,
}: {
  title: string;
  onClose: () => void;
  wide?: boolean;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        style={wide ? { maxWidth: 820, width: "94vw" } : { maxWidth: 520, width: "92vw" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "#0f172a" }}>{title}</h3>
          <button type="button" className="btn ghost sm" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div style={{ padding: 20 }}>{children}</div>
        {footer && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: 8,
              padding: "12px 20px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
            }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Helper Functions ────────────────────────────────────────────────────────

function parseRaw(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== "object") return {};
  const r = row as Record<string, unknown>;
  const raw = r.raw_json ?? r.rawJson;
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function expId(e: ExpenseRow): string {
  return String(e.source_id ?? e.sourceId ?? e.id ?? "");
}

function expCurrency(e: ExpenseRow): string {
  return String(e.currency_code || e.currencyCode || defaultCurrency());
}

function expCategoryName(e: ExpenseRow, catMap: Map<string, string>): string {
  if (e.category_name) return String(e.category_name);
  const raw = parseRaw(e);
  if (raw.category_name) return String(raw.category_name);
  const cid = String(e.category_source_id ?? e.categorySourceId ?? raw.categoryid ?? "");
  return catMap.get(cid) ?? "Uncategorized";
}

function expTaxAmount(e: ExpenseRow): number {
  const raw = parseRaw(e);
  let total = 0;
  const t1 = raw.taxAmount1 as { amount?: string | number } | undefined;
  const t2 = raw.taxAmount2 as { amount?: string | number } | undefined;
  if (t1 && t1.amount != null) total += Number(t1.amount) || 0;
  if (t2 && t2.amount != null) total += Number(t2.amount) || 0;
  if (raw.taxAmount != null && total === 0) total += Number(raw.taxAmount) || 0;
  return total;
}

function expTaxLabel(e: ExpenseRow): string | undefined {
  const tax = expTaxAmount(e);
  if (tax <= 0) return undefined;
  return `${money(tax, expCurrency(e))} tax`;
}

/** Where an expense came from: the bank or file it was imported from, or the member who logged it. */
function expSourceLabel(e: ExpenseRow): string {
  const r = e as Record<string, unknown>;
  const raw = parseRaw(e);
  const fromBulk = Boolean(r.from_bulk_import ?? raw.from_bulk_import);
  const bankName = String(r.bank_name ?? raw.bank_name ?? "").trim();
  if (bankName) return `Imported from ${bankName}`;
  if (fromBulk) return "Imported from File";
  const author = String(r.staff_name ?? raw.staff_name ?? raw.author_name ?? "").trim();
  return author || "Manual entry";
}

/** The recurring expense (FreshBooks expense profile) that created this expense, if any. */
function expRecurringId(e: ExpenseRow): string | null {
  const r = e as Record<string, unknown>;
  const id = r.profile_source_id ?? r.profileSourceId ?? parseRaw(e).profileid;
  return id === null || id === undefined || id === "" || id === 0 ? null : String(id);
}

function expHasReceipt(e: ExpenseRow): boolean {
  const r = e as Record<string, unknown>;
  const raw = parseRaw(e);
  return Boolean(
    e.has_receipt ||
    e.hasReceipt ||
    r.attachment_source_id ||
    r.original_filename ||
    raw.has_receipt ||
    (Array.isArray(raw.attachment) && raw.attachment.length > 0),
  );
}

function expFileSourceId(e: ExpenseRow): string | null {
  const r = e as Record<string, unknown>;
  if (r.file_source_id) return String(r.file_source_id);
  if (r.attachment_source_id) return `expense-attachment:${String(r.attachment_source_id)}`;
  const raw = parseRaw(e);
  if (raw.attachment && typeof raw.attachment === "object") {
    const att = raw.attachment as Record<string, unknown>;
    if (att.id || att.attachmentid) {
      return `expense-attachment:${String(att.id ?? att.attachmentid)}`;
    }
  }
  return null;
}

function clientDisplayLabel(c: ClientRow): string {
  return (
    c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || c.sourceId
  );
}

function formatBytes(bytes: number | null | undefined): string {
  const b = Number(bytes ?? 0);
  if (!b || b <= 0) return "—";
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function categoryAccentColor(category: string): string {
  const c = category.toLowerCase();
  if (
    c.includes("subscription") ||
    c.includes("software") ||
    c.includes("hosting") ||
    c.includes("online")
  )
    return "var(--blue)";
  if (
    c.includes("meal") ||
    c.includes("entertainment") ||
    c.includes("food") ||
    c.includes("coffee")
  )
    return "#f97316";
  if (
    c.includes("hardware") ||
    c.includes("equipment") ||
    c.includes("office") ||
    c.includes("supplies")
  )
    return "#0d9488";
  if (
    c.includes("shipping") ||
    c.includes("postage") ||
    c.includes("courier") ||
    c.includes("delivery")
  )
    return "#eab308";
  if (
    c.includes("car") ||
    c.includes("truck") ||
    c.includes("gas") ||
    c.includes("travel") ||
    c.includes("vehicle")
  )
    return "#6366f1";
  if (
    c.includes("rent") ||
    c.includes("utilities") ||
    c.includes("phone") ||
    c.includes("internet")
  )
    return "#8b5cf6";
  if (c.includes("fee") || c.includes("bank") || c.includes("stripe") || c.includes("accounting"))
    return "#ec4899";
  return "var(--blue)";
}

/** Add days to a YYYY-MM-DD date without timezone drift. */
function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// ─── Bill helpers (outstanding/overdue per currency) ─────────────────────────

type BillCols = {
  vendorSourceId?: string | null;
  outstandingAmount?: string | null;
  paidAmount?: string | null;
};

function billCurrency(b: GenericRow): string {
  const raw = parseRaw(b);
  return String(b.currencyCode || raw.currency || raw.currency_code || defaultCurrency());
}

/** The bill a bill payment belongs to (column, or raw billid from imports). */
function billPaymentBillId(p: GenericRow): string {
  const raw = parseRaw(p);
  return String(
    (p as unknown as { billSourceId?: string | null }).billSourceId ??
      raw.billid ??
      raw.bill_source_id ??
      "",
  );
}

/** Amount still owed on a bill, in cents. */
function billOutstandingCents(b: GenericRow): number {
  const raw = parseRaw(b);
  const st = String(b.status ?? "").toLowerCase();
  if (st === "paid" || st === "archived" || st === "deleted") return 0;
  const cols = b as unknown as BillCols;
  const stored = cols.outstandingAmount ?? b.balance;
  if (stored !== null && stored !== undefined && stored !== "") return Math.max(0, toMinor(stored));
  const total = toMinor(b.amount ?? (raw.amount as string | number | undefined) ?? 0);
  const paid = toMinor(cols.paidAmount ?? (raw.amount_paid as string | number | undefined) ?? 0);
  return Math.max(0, total - paid);
}

function billDueDate(b: GenericRow): string {
  const raw = parseRaw(b);
  return String(b.dueDate ?? raw.due_date ?? "");
}

function billVendorMatches(b: GenericRow, vendor: GenericRow): boolean {
  const cols = b as unknown as BillCols;
  const raw = parseRaw(b);
  const vraw = parseRaw(vendor);
  if (cols.vendorSourceId && cols.vendorSourceId === vendor.sourceId) return true;
  const billVendorName = String(raw.vendor ?? raw.vendor_name ?? "")
    .trim()
    .toLowerCase();
  const vendorName = String(vendor.title ?? vraw.vendor_name ?? "")
    .trim()
    .toLowerCase();
  return Boolean(billVendorName && vendorName && billVendorName === vendorName);
}

/** Sum open bills per currency: { outstanding, overdue } in cents. */
function billTotalsByCurrency(bills: GenericRow[], today: string) {
  const outstanding = new Map<string, number>();
  const overdue = new Map<string, number>();
  for (const b of bills) {
    const due = billOutstandingCents(b);
    if (due <= 0) continue;
    const cur = billCurrency(b);
    outstanding.set(cur, (outstanding.get(cur) ?? 0) + due);
    const dueDt = billDueDate(b);
    if (dueDt && dueDt < today) overdue.set(cur, (overdue.get(cur) ?? 0) + due);
  }
  return { outstanding, overdue };
}

/** Format a per-currency cents map, e.g. "$1,200.00 + €40.00". Shows zero in the base currency when empty. */
function formatCurrencyTotals(totals: Map<string, number>, baseCurrency: string): string {
  const entries = Array.from(totals.entries()).filter(([, c]) => c !== 0);
  if (entries.length === 0) return money(0, baseCurrency);
  return entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cur, cents]) => money(fromMinor(cents), cur))
    .join(" + ");
}

interface DuplicateGroup {
  key: string;
  /** Sorted expense IDs in the group; what "Keep all" stores. */
  signature: string;
  date: string;
  amount: number;
  currency: string;
  items: ExpenseRow[];
}

/** Generic starter categories offered (never auto-created) when the user has none. */
const STARTER_EXPENSE_CATEGORIES = [
  "Advertising & Marketing",
  "Bank & Payment Fees",
  "Contractors",
  "Equipment",
  "Insurance",
  "Meals",
  "Office Supplies",
  "Professional Services",
  "Rent",
  "Software & Subscriptions",
  "Telephone & Internet",
  "Travel",
  "Utilities",
] as const;

function duplicateSignature(items: ExpenseRow[]): string {
  return items
    .map((e) => expId(e))
    .sort()
    .join(",");
}

// ─── 1. EXPENSES PAGE (/expenses) ──────────────────────────

/** FreshBooks vis_state: 0 active, 1 deleted, 2 archived. */
const VIS_DELETED = 1;
const VIS_ARCHIVED = 2;

/** The list table's view: 0 active, 1 archived, 2 deleted (the server's 1 and 2 are the other way round). */
function expenseTableVisibility(e: ExpenseRow): number {
  const v = Number(e.visibility_state ?? 0);
  if (v === VIS_ARCHIVED) return 1;
  if (v === VIS_DELETED) return 2;
  return 0;
}

/**
 * The Expenses list. `openExpenseId` (from /expenses/:id) opens that expense's drawer; closing it
 * goes back to /expenses.
 */
export function ExpensesPage({ openExpenseId }: { openExpenseId?: string } = {}) {
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();

  const expensesQuery = useExpenses({ includeArchived: true });
  const deleteExpenseItem = useDeleteExpenseItem();
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const clientsQuery = useResourceList<ClientRow>("clients");
  const projectsQuery = useResourceList<GenericRow>("projects");
  const taxesQuery = useResourceList<GenericRow & { name?: string | null; amount?: string | null }>(
    "taxes",
  );
  const createExpense = useCreateResource("expenses");
  const updateExpense = useUpdateExpenseItem();

  // UI State
  const [showOnboarding, setShowOnboarding] = useState(true);
  const [showDuplicateAlert, setShowDuplicateAlert] = useState(true);
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  // "Keep both" decisions are saved in settings so reviewed groups stay dismissed after reload.
  const duplicateSettings = useSettingsSection<{ ignoredGroups?: string[] }>("expenseDuplicates");
  const saveDuplicateSettings = useSaveSettings("expenseDuplicates");
  const ignoredDuplicateGroups = useMemo(
    () =>
      new Set(
        Array.isArray(duplicateSettings.data?.ignoredGroups)
          ? duplicateSettings.data.ignoredGroups
          : [],
      ),
    [duplicateSettings.data],
  );

  const [showInlineNew, setShowInlineNew] = useState(false);
  const [activeExpenseId, setActiveExpenseId] = useState<string | null>(openExpenseId ?? null);
  useEffect(() => {
    if (openExpenseId) setActiveExpenseId(openExpenseId);
  }, [openExpenseId]);
  const [showCategoriesModal, setShowCategoriesModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  // `/expenses?receipt=1` (the installed app's "Snap a receipt" shortcut) opens Upload Receipt.
  const [showUploadReceiptModal, setShowUploadReceiptModal] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("receipt") === "1",
  );
  const [reviewDraft, setReviewDraft] = useState<ExpenseDraft | null>(null);
  const [bulkEdit, setBulkEdit] = useState<{
    mode: BulkEditMode;
    rows: ExpenseRow[];
    clear: () => void;
  } | null>(null);
  const [newCategoryName, setNewCategoryName] = useState("");
  const createCategory = useCreateResource("expenseCategories");
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  // Advanced Filter State
  const [filterCategory, setFilterCategory] = useState("");
  const [filterClient, setFilterClient] = useState("");
  const [filterBillable, setFilterBillable] = useState("");
  const [filterReceipt, setFilterReceipt] = useState("");
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");

  // Inline New Expense state
  const [newVendor, setNewVendor] = useState("");
  const [newCategorySourceId, setNewCategorySourceId] = useState("");
  const [newCategoryLabel, setNewCategoryLabel] = useState("");
  const [newDate, setNewDate] = useState("");
  const [newClientId, setNewClientId] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newAmount, setNewAmount] = useState("");
  const [newTaxAmount, setNewTaxAmount] = useState("");
  const [newTaxId, setNewTaxId] = useState("");
  // Whether the entered amount is the total paid (tax included) or the pre-tax amount.
  const [newTaxInclusive, setNewTaxInclusive] = useState(true);
  const [newCurrency, setNewCurrency] = useState("");
  const [newBillable, setNewBillable] = useState(false);
  const [newReceiptFile, setNewReceiptFile] = useState<File | null>(null);
  const inlineFileInputRef = useRef<HTMLInputElement | null>(null);

  // Maps
  const clientMap = useMemo(() => clientNameMap(clientsQuery.data), [clientsQuery.data]);
  const categoryMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const id = String(c.sourceId ?? raw.categoryid ?? raw.id ?? "");
      const name = String(c.title ?? raw.category ?? raw.name ?? "");
      if (id && name) m.set(id, name);
    }
    return m;
  }, [categoriesQuery.data]);

  const categoryOptions = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const id = String(c.sourceId ?? raw.categoryid ?? raw.id ?? "");
      const name = String(c.title ?? raw.category ?? raw.name ?? "");
      // Only real categories with real IDs: never use a name as an ID.
      if (id && name && !seen.has(name)) {
        seen.add(name);
        list.push({ id, name });
      }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [categoriesQuery.data]);

  // How many (not deleted) expenses use each category, for the Manage Categories rules.
  const categoryUsage = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of expensesQuery.data ?? []) {
      if (Number(e.visibility_state ?? 0) === VIS_DELETED) continue;
      const id = String(e.category_source_id ?? "");
      if (id) m.set(id, (m.get(id) ?? 0) + 1);
    }
    return m;
  }, [expensesQuery.data]);

  // The user's configured tax rates (Settings -> Taxes). Never assume a built-in rate.
  const taxOptions = useMemo(
    () =>
      (taxesQuery.data ?? [])
        .map((t) => ({
          id: String(t.sourceId),
          name: String(t.name ?? t.title ?? "").trim(),
          percent: parseAmount(t.amount ?? (t as { rate?: string | null }).rate ?? null),
        }))
        .filter((t) => t.name),
    [taxesQuery.data],
  );

  const allRows = expensesQuery.data ?? [];
  const activeRows = useMemo(
    () => allRows.filter((e) => Number(e.visibility_state ?? 0) === 0),
    [allRows],
  );

  // Duplicate groups: same date, amount, currency and merchant. A group the user chose to keep
  // stays dismissed until its membership changes (e.g. another matching expense is added).
  const duplicateGroups = useMemo<DuplicateGroup[]>(() => {
    const byKey = new Map<string, ExpenseRow[]>();
    for (const e of activeRows) {
      const cents = toMinor(e.amount ?? 0);
      if (!e.date || cents <= 0) continue;
      const cur = expCurrency(e);
      const vendor = String(e.vendor ?? "")
        .trim()
        .toLowerCase();
      const key = `${e.date}|${cents}|${cur}|${vendor}`;
      const list = byKey.get(key) ?? [];
      list.push(e);
      byKey.set(key, list);
    }
    const groups: DuplicateGroup[] = [];
    for (const [key, items] of byKey.entries()) {
      if (items.length < 2) continue;
      const signature = duplicateSignature(items);
      if (ignoredDuplicateGroups.has(signature)) continue;
      groups.push({
        key,
        signature,
        date: String(items[0].date ?? ""),
        amount: Number(items[0].amount ?? 0),
        currency: expCurrency(items[0]),
        items,
      });
    }
    return groups.sort((a, b) => b.date.localeCompare(a.date));
  }, [activeRows, ignoredDuplicateGroups]);

  const duplicateCount = duplicateGroups.length;

  // Filtered rows
  const filteredRows = useMemo(() => {
    return allRows.filter((e) => {
      const cat = expCategoryName(e, categoryMap);
      if (filterCategory && cat !== filterCategory) return false;
      if (filterClient && String(e.client_source_id ?? "") !== filterClient) return false;
      if (filterBillable === "billable" && !e.billable) return false;
      if (filterBillable === "non-billable" && Boolean(e.billable)) return false;
      if (filterReceipt === "with-receipt" && !expHasReceipt(e)) return false;
      if (filterReceipt === "no-receipt" && expHasReceipt(e)) return false;
      if (filterDateFrom && String(e.date ?? "") < filterDateFrom) return false;
      if (filterDateTo && String(e.date ?? "") > filterDateTo) return false;
      return true;
    });
  }, [
    allRows,
    filterCategory,
    filterClient,
    filterBillable,
    filterReceipt,
    filterDateFrom,
    filterDateTo,
    categoryMap,
  ]);

  const recentExpenses = useMemo(() => activeRows.slice(0, 4), [activeRows]);

  // Save Inline New Expense
  async function handleCreateInlineExpense() {
    const amountNum = parseAmount(newAmount);
    const taxNum = newTaxAmount.trim() ? parseAmount(newTaxAmount) : 0;
    if (!newVendor.trim() || amountNum === null || amountNum <= 0) {
      toast("Please enter a merchant and an amount greater than zero", "error");
      return;
    }
    if (taxNum === null || taxNum < 0) {
      toast("Tax must be a number (or left blank)", "error");
      return;
    }
    const currency = newCurrency || baseCurrency;
    const catObj = categoryOptions.find((c) => c.id === newCategorySourceId);
    const taxObj = taxOptions.find((t) => t.id === newTaxId);
    let createdId = "";
    try {
      const res = (await createExpense.mutateAsync({
        vendor: newVendor.trim(),
        title: newVendor.trim(),
        ...(catObj
          ? {
              category_name: catObj.name,
              categorySourceId: catObj.id,
              category_source_id: catObj.id,
            }
          : {}),
        date: newDate || today,
        client_source_id: newClientId || null,
        clientSourceId: newClientId || null,
        notes: newNotes.trim(),
        amount: amountNum,
        currency_code: currency,
        currencyCode: currency,
        billable: newBillable ? 1 : 0,
        ...(taxObj
          ? {
              taxName1: taxObj.name,
              ...(taxObj.percent !== null ? { taxPercent1: String(taxObj.percent) } : {}),
            }
          : {}),
        // An explicit amount wins; with a rate and no amount the server derives it from the rate.
        ...(taxNum > 0 ? { taxAmount1: taxNum.toFixed(2) } : {}),
        // Pre-tax entry: the server adds the tax on top of the entered amount.
        ...(taxObj || taxNum > 0 ? { taxInclusive: newTaxInclusive } : {}),
      })) as { data?: { sourceId?: string; source_id?: string } };
      createdId = String(res?.data?.sourceId ?? res?.data?.source_id ?? "");
    } catch (err) {
      toast(`Could not save expense: ${(err as Error).message}`, "error");
      return;
    }

    // Upload the receipt and link it to the new expense (this sets has_receipt server-side).
    let receiptError: string | null = null;
    if (newReceiptFile) {
      if (!createdId) {
        receiptError = "the new expense ID was not returned";
      } else {
        try {
          await uploadFile(newReceiptFile, {
            entityType: "expense",
            entitySourceId: createdId,
            relation: "receipt",
          });
        } catch (err) {
          receiptError = (err as Error).message;
        }
      }
    }
    await qc.invalidateQueries({ queryKey: ["expenses"] });
    if (receiptError) {
      toast(
        `Saved expense for ${newVendor.trim()}, but the receipt upload failed: ${receiptError}`,
        "error",
      );
    } else {
      toast(`Saved expense for ${newVendor.trim()}`, "success");
    }
    setNewVendor("");
    setNewNotes("");
    setNewAmount("");
    setNewTaxAmount("");
    setNewTaxId("");
    setNewTaxInclusive(true);
    setNewReceiptFile(null);
    setShowInlineNew(false);
  }

  /** Opens a bulk edit for the selected expenses (FreshBooks: up to 50 at a time). */
  function openBulkEdit(mode: BulkEditMode, rows: ExpenseRow[], clear: () => void) {
    if (rows.length > MAX_BULK_EXPENSES) {
      toast(`Select up to ${MAX_BULK_EXPENSES} expenses at a time`, "error");
      return;
    }
    setBulkEdit({ mode, rows, clear });
  }

  async function bulkSetBillable(rows: ExpenseRow[], clear: () => void, billable: boolean) {
    try {
      const n = await bulkUpdateExpenses(rows, { billable });
      clear();
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast(`Marked ${n} expense(s) ${billable ? "billable" : "not billable"}`, "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  // Table Columns
  const columns: ListColumn<ExpenseRow>[] = [
    {
      key: "merchant",
      header: "Merchant / Category",
      width: "26%",
      sortable: true,
      sortValue: (e) => String(e.vendor ?? "").toLowerCase(),
      render: (e) => {
        const cat = expCategoryName(e, categoryMap);
        return (
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
            <div style={{ marginTop: 2 }}>
              <CategoryIcon category={cat} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="ui-cell-primary">
                {e.vendor || "—"}
                {parseRaw(e).receiptReview ? (
                  <span
                    title="Created from an emailed receipt. Check it, then save it to mark it reviewed."
                    style={{ ...REVIEW_BADGE_STYLE, marginLeft: 6 }}
                  >
                    Review
                  </span>
                ) : null}
              </div>
              <div className="ui-cell-sub">{cat}</div>
            </div>
          </div>
        );
      },
    },
    {
      key: "date",
      header: "Date / Source",
      width: "18%",
      sortable: true,
      sortValue: (e) => String(e.date ?? ""),
      render: (e) => (
        <div>
          <div
            className="ui-cell-primary"
            style={{ fontWeight: 500, display: "flex", alignItems: "center", gap: 5 }}
          >
            {formatDate(e.date)}
            {expRecurringId(e) ? (
              <span title="Created by a recurring expense" style={{ display: "inline-flex" }}>
                <RefreshCw size={12} aria-label="Recurring" style={{ color: "var(--accent)" }} />
              </span>
            ) : null}
          </div>
          <div className="ui-cell-sub">{expSourceLabel(e)}</div>
        </div>
      ),
    },
    {
      key: "description",
      header: "Client / Project / Description",
      width: "34%",
      render: (e) => {
        const clientName = clientMap.get(String(e.client_source_id ?? ""));
        const notes = String(e.notes ?? "").trim();
        return (
          <div style={{ minWidth: 0 }}>
            {clientName ? (
              <div className="ui-cell-primary" style={{ fontWeight: 600 }}>
                {clientName}
              </div>
            ) : null}
            <div
              className={clientName ? "ui-cell-sub" : "ui-cell-primary"}
              style={{
                fontWeight: 400,
                color: notes ? "#364758" : "#94a3b8",
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }}
            >
              {notes || ""}
            </div>
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Tax / Status",
      width: "22%",
      num: true,
      sortable: true,
      sortValue: (e) => Number(e.amount ?? 0),
      render: (e) => {
        const hasRec = expHasReceipt(e);
        const taxLbl = expTaxLabel(e);
        const billable = Boolean(e.billable);
        return (
          <div
            style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10 }}
          >
            {hasRec && (
              <button
                type="button"
                title="View Receipt Attachment"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setActiveExpenseId(expId(e));
                }}
                style={{
                  background: "none",
                  border: "none",
                  padding: 4,
                  cursor: "pointer",
                  color: "#61758a",
                  display: "inline-flex",
                  alignItems: "center",
                }}
              >
                <Paperclip size={15} />
              </button>
            )}
            <div style={{ textAlign: "right" }}>
              <div className="ui-cell-amount">
                {money(e.amount, expCurrency(e))} {expCurrency(e)}
              </div>
              {taxLbl && <div className="ui-cell-sub">{taxLbl}</div>}
              {billable && (
                <div style={{ marginTop: 2 }}>
                  <StatusBadge status="Billable" />
                </div>
              )}
            </div>
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Expenses"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => setShowImportModal(true)}>
                Import Expenses
              </button>
              <button
                type="button"
                onClick={() => {
                  exportCsv(
                    "expenses",
                    filteredRows
                      .filter((e) => expenseTableVisibility(e) === 0)
                      .map((e) => ({
                        date: e.date,
                        merchant: e.vendor,
                        category: expCategoryName(e, categoryMap),
                        description: e.notes,
                        amount: e.amount,
                        tax: expTaxAmount(e).toFixed(2),
                        currency: expCurrency(e),
                        source: expSourceLabel(e),
                        has_receipt: expHasReceipt(e) ? "yes" : "no",
                      })),
                  );
                  toast(
                    `Exported ${filteredRows.filter((e) => expenseTableVisibility(e) === 0).length} expenses to CSV`,
                    "success",
                  );
                }}
              >
                Export Expenses
              </button>
              <button type="button" onClick={() => setShowCategoriesModal(true)}>
                Manage Categories{categoriesQuery.data ? ` (${categoriesQuery.data.length})` : ""}
              </button>
            </Dropdown>

            <Dropdown
              label={
                <>
                  <Plus size={15} /> New Expense
                </>
              }
            >
              <button
                type="button"
                onClick={() => {
                  setShowInlineNew(true);
                  window.scrollTo({ top: 280, behavior: "smooth" });
                }}
              >
                Single Expense (Inline)
              </button>
              <button type="button" onClick={() => navigate({ to: "/expenses/new" })}>
                Full Expense Form
              </button>
              <button type="button" onClick={() => setShowUploadReceiptModal(true)}>
                Upload Receipt
              </button>
              <button
                type="button"
                onClick={() =>
                  navigate({ to: "/expenses/new", search: { recurring: "1" } as never })
                }
              >
                Recurring Expense
              </button>
            </Dropdown>
          </>
        }
      />

      {/* Top Onboarding Banner */}
      {showOnboarding && (
        <OnboardingBanner
          storageKey="fb-onboard-expenses-v2"
          headline="Save Time with Expenses that Organize Themselves"
          onDismiss={() => setShowOnboarding(false)}
          columns={[
            {
              title: "Track Your Spending",
              description:
                "Record every business expense and keep the receipt with it for tax time.",
              ctaLabel: "New Expense",
              onCtaClick: () => navigate({ to: "/expenses/new" }),
              illustration: "expense-receipt",
            },
            {
              title: "Connect Your Bank",
              description:
                "Bring in transactions from a connected bank or credit card account in Banking.",
              ctaLabel: "Go to Banking",
              onCtaClick: () => navigate({ to: "/banking" }),
              illustration: "expense-bank",
            },
            {
              title: "Manage Expense Categories",
              description: "Add, rename and organize the categories you file expenses under.",
              ctaLabel: "Manage Categories",
              onCtaClick: () => setShowCategoriesModal(true),
              illustration: "expense-categories",
            },
          ]}
        />
      )}

      {/* Recently Updated 4 Sawtooth Receipt Cards */}
      {recentExpenses.length > 0 && (
        <RecentCardsSection title="Recently Updated" storageKey="fb-recent-expenses-v2" allowHide>
          {recentExpenses.map((e, idx) => {
            const cat = expCategoryName(e, categoryMap);
            return (
              <RecentReceiptCard
                key={expId(e)}
                index={idx}
                category={cat}
                merchant={String(e.vendor ?? "Unknown Merchant")}
                date={formatDate(e.date)}
                amountFormatted={`${money(e.amount, expCurrency(e))} ${expCurrency(e)}`}
                taxFormatted={expTaxLabel(e)}
                hasReceipt={expHasReceipt(e)}
                accentColor={categoryAccentColor(cat)}
                onClick={() => setActiveExpenseId(expId(e))}
              />
            );
          })}
        </RecentCardsSection>
      )}

      <ExpensesSubTabs value="all" />

      <ExpenseDraftsPanel onReview={setReviewDraft} />

      {/* Inline Expense Entry Panel (when opened via + New Expense) */}
      {showInlineNew && (
        <div
          className="card"
          style={{
            padding: 16,
            marginBottom: 16,
            border: "2px solid var(--accent)",
            background: "#f8fbff",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <strong
              style={{
                fontSize: 14,
                color: "#0f172a",
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Receipt size={16} style={{ color: "var(--accent)" }} /> New Expense (Inline Entry)
            </strong>
            <button type="button" className="btn sm ghost" onClick={() => setShowInlineNew(false)}>
              <X size={15} />
            </button>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1.3fr 1.2fr 0.9fr 1.1fr 0.8fr 0.7fr 0.6fr",
              gap: 10,
              alignItems: "end",
            }}
          >
            <div className="field">
              <label>Merchant *</label>
              <input
                className="input"
                placeholder="e.g. Acme Supplies"
                value={newVendor}
                onChange={(e) => setNewVendor(e.target.value)}
                autoFocus
              />
            </div>

            <div className="field">
              <label>Category</label>
              <select
                className="select"
                value={newCategorySourceId}
                onChange={(e) => {
                  setNewCategorySourceId(e.target.value);
                  setNewCategoryLabel(
                    categoryOptions.find((c) => c.id === e.target.value)?.name ?? "",
                  );
                }}
              >
                <option value="">
                  {categoryOptions.length === 0
                    ? "No categories yet (Manage Categories)"
                    : "Uncategorized"}
                </option>
                {categoryOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Date</label>
              <input
                type="date"
                className="input"
                value={newDate || today}
                onChange={(e) => setNewDate(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Description</label>
              <input
                className="input"
                placeholder="Description or notes..."
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Amount *</label>
              <input
                type="number"
                step="0.01"
                className="input"
                placeholder="0.00"
                value={newAmount}
                onChange={(e) => setNewAmount(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Tax</label>
              {taxOptions.length > 0 && (
                <select
                  className="select"
                  style={{ marginBottom: 4 }}
                  value={newTaxId}
                  onChange={(e) => setNewTaxId(e.target.value)}
                  aria-label="Tax rate"
                >
                  <option value="">No tax rate</option>
                  {taxOptions.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.percent !== null ? ` (${t.percent}%)` : ""}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="number"
                step="0.01"
                className="input"
                placeholder={(() => {
                  const t = taxOptions.find((x) => x.id === newTaxId);
                  const amt = parseAmount(newAmount);
                  if (!t || t.percent === null || amt === null) return "0.00";
                  // Tax-inclusive: tax = amount * rate / (100 + rate). Pre-tax: tax = amount * rate / 100.
                  const divisor = newTaxInclusive ? 100 + t.percent : 100;
                  return fromMinor(Math.round((toMinor(amt) * t.percent) / divisor)).toFixed(2);
                })()}
                value={newTaxAmount}
                onChange={(e) => setNewTaxAmount(e.target.value)}
              />
              {newTaxId || newTaxAmount.trim() ? (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    fontSize: 12.5,
                    marginTop: 4,
                    fontWeight: 400,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={newTaxInclusive}
                    onChange={(e) => setNewTaxInclusive(e.target.checked)}
                  />
                  Amount includes tax
                </label>
              ) : null}
            </div>

            <div className="field">
              <label>Currency</label>
              <select
                className="select"
                value={newCurrency || baseCurrency}
                onChange={(e) => setNewCurrency(e.target.value)}
              >
                {currencyOptions(newCurrency, baseCurrency).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginTop: 12,
              paddingTop: 10,
              borderTop: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <select
                className="select"
                style={{ width: 210 }}
                value={newClientId}
                onChange={(e) => setNewClientId(e.target.value)}
              >
                <option value="">Assign to Client (optional)</option>
                {(clientsQuery.data ?? []).map((c) => (
                  <option key={c.sourceId} value={c.sourceId}>
                    {clientDisplayLabel(c)}
                  </option>
                ))}
              </select>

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
                  checked={newBillable}
                  onChange={(e) => setNewBillable(e.target.checked)}
                />
                Billable to client
              </label>

              <input
                ref={inlineFileInputRef}
                type="file"
                accept={RECEIPT_ACCEPT}
                style={{ display: "none" }}
                onChange={(e) => setNewReceiptFile(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => inlineFileInputRef.current?.click()}
              >
                <Paperclip size={14} />{" "}
                {newReceiptFile ? newReceiptFile.name : "Attach Receipt Image/PDF"}
              </button>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button type="button" className="btn" onClick={() => setShowInlineNew(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={createExpense.isPending}
                onClick={handleCreateInlineExpense}
              >
                <Check size={15} /> {createExpense.isPending ? "Saving..." : "Save Expense"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Expenses Table */}
      <DataTable<ExpenseRow>
        title="All Expenses"
        onQuickAdd={() => setShowInlineNew(true)}
        quickAddTitle="New Expense"
        dashedAddRow={
          !showInlineNew
            ? { label: "+ New Expense", onClick: () => setShowInlineNew(true) }
            : undefined
        }
        noticeBanner={
          showDuplicateAlert && duplicateCount > 0 ? (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                background: "#fffbeb",
                border: "1px solid #fde68a",
                borderLeft: "4px solid #f59e0b",
                borderRadius: 6,
                padding: "10px 14px",
                marginBottom: 12,
                fontSize: 13.5,
                color: "#78350f",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Info size={17} style={{ color: "#d97706", flexShrink: 0 }} />
                <span>
                  You have <strong>{duplicateCount}</strong> potential duplicate expenses.{" "}
                  <button
                    type="button"
                    onClick={() => setShowDuplicateModal(true)}
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "var(--accent)",
                      fontWeight: 600,
                      textDecoration: "underline",
                      cursor: "pointer",
                      fontSize: 13.5,
                    }}
                  >
                    Review All
                  </button>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowDuplicateAlert(false)}
                aria-label="Dismiss duplicate alert"
                style={{
                  background: "none",
                  border: "none",
                  cursor: "pointer",
                  color: "#92400e",
                  padding: 2,
                }}
              >
                <X size={16} />
              </button>
            </div>
          ) : undefined
        }
        rows={filteredRows}
        columns={columns}
        rowKey={(e) => expId(e)}
        onRowClick={(e) => setActiveExpenseId(expId(e))}
        selectable
        bulkActions={[
          {
            label: "Change Category",
            icon: <Tag size={13} />,
            onClick: (rows, clear) => openBulkEdit("category", rows, clear),
          },
          {
            label: "Change Merchant",
            onClick: (rows, clear) => openBulkEdit("merchant", rows, clear),
          },
          {
            label: "Change Client/Project",
            onClick: (rows, clear) => openBulkEdit("client", rows, clear),
          },
          {
            label: "Change Taxes",
            onClick: (rows, clear) => openBulkEdit("taxes", rows, clear),
          },
          {
            label: "Mark Billable",
            onClick: (rows, clear) => bulkSetBillable(rows, clear, true),
          },
          {
            label: "Mark Not Billable",
            onClick: (rows, clear) => bulkSetBillable(rows, clear, false),
          },
        ]}
        onBulkArchive={async (rows) => {
          const results = await Promise.allSettled(
            rows.map((r) =>
              updateExpense.mutateAsync({
                sourceId: expId(r),
                patch: { visibilityState: VIS_ARCHIVED },
              }),
            ),
          );
          const failed = results.filter((r) => r.status === "rejected").length;
          if (failed)
            toast(`Archived ${rows.length - failed} expense(s); ${failed} failed`, "error");
          else toast(`Archived ${rows.length} expense(s)`, "success");
        }}
        searchPlaceholder="Search"
        filterPredicate={(e, q) => {
          const cat = expCategoryName(e, categoryMap);
          const clientName = clientMap.get(String(e.client_source_id ?? "")) ?? "";
          const hay =
            `${e.vendor ?? ""} ${cat} ${e.notes ?? ""} ${clientName} ${e.date ?? ""} ${e.amount ?? ""}`.toLowerCase();
          return hay.includes(q.toLowerCase());
        }}
        advancedSearchContent={
          <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 12 }}>
            <div className="field">
              <label>Category</label>
              <select
                className="select"
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
              >
                <option value="">All Categories ({categoryOptions.length})</option>
                {categoryOptions.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Client</label>
              <select
                className="select"
                value={filterClient}
                onChange={(e) => setFilterClient(e.target.value)}
              >
                <option value="">All Clients</option>
                {(clientsQuery.data ?? []).map((c) => (
                  <option key={c.sourceId} value={c.sourceId}>
                    {clientDisplayLabel(c)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Receipt Attachment</label>
              <select
                className="select"
                value={filterReceipt}
                onChange={(e) => setFilterReceipt(e.target.value)}
              >
                <option value="">All Expenses</option>
                <option value="with-receipt">Has Receipt Attachment (📎)</option>
                <option value="no-receipt">Missing Receipt</option>
              </select>
            </div>

            <div className="field">
              <label>Date From</label>
              <input
                type="date"
                className="input"
                value={filterDateFrom}
                onChange={(e) => setFilterDateFrom(e.target.value)}
              />
            </div>

            <div className="field">
              <label>Date To</label>
              <input
                type="date"
                className="input"
                value={filterDateTo}
                onChange={(e) => setFilterDateTo(e.target.value)}
              />
            </div>

            <div
              style={{
                gridColumn: "1 / -1",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <select
                className="select"
                style={{ width: 180 }}
                value={filterBillable}
                onChange={(e) => setFilterBillable(e.target.value)}
              >
                <option value="">All Statuses</option>
                <option value="billable">Billable</option>
                <option value="non-billable">Non-Billable</option>
              </select>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setFilterCategory("");
                  setFilterClient("");
                  setFilterReceipt("");
                  setFilterBillable("");
                  setFilterDateFrom("");
                  setFilterDateTo("");
                }}
              >
                Reset Filters
              </button>
            </div>
          </div>
        }
        onEditRow={(e) => setActiveExpenseId(expId(e))}
        onDuplicateRow={async (e) => {
          await createExpense.mutateAsync({
            vendor: e.vendor,
            category_name: expCategoryName(e, categoryMap),
            category_source_id: e.category_source_id,
            date: today,
            notes: e.notes,
            amount: Number(e.amount ?? 0),
            currency_code: expCurrency(e),
          });
          await qc.invalidateQueries({ queryKey: ["expenses"] });
          toast("Duplicated expense", "success");
        }}
        onArchiveRow={async (e) => {
          const isArchived = expenseTableVisibility(e) !== 0;
          try {
            await updateExpense.mutateAsync({
              sourceId: expId(e),
              patch: { visibilityState: isArchived ? 0 : VIS_ARCHIVED },
            });
            toast(
              isArchived
                ? "Expense restored"
                : "Expense archived. Find it under View Archived Expenses.",
              "success",
            );
          } catch (err) {
            toast(
              `Could not ${isArchived ? "restore" : "archive"} expense: ${(err as Error).message}`,
              "error",
            );
          }
        }}
        onDeleteRow={async (e) => {
          try {
            await deleteExpenseItem.mutateAsync(expId(e));
            toast("Expense deleted. You can restore it from the deleted expenses list.", "success");
          } catch (err) {
            toast(`Could not delete expense: ${(err as Error).message}`, "error");
          }
        }}
        confirmDelete={false}
        moreRowActions={[
          {
            label: "Restore",
            isVisible: (e) => expenseTableVisibility(e) !== 0,
            onClick: async (e) => {
              try {
                await updateExpense.mutateAsync({
                  sourceId: expId(e),
                  patch: { visibilityState: 0 },
                });
                toast("Expense restored", "success");
              } catch (err) {
                toast(`Could not restore expense: ${(err as Error).message}`, "error");
              }
            },
          },
        ]}
        resourceLabel="Expenses"
        getVisibilityState={expenseTableVisibility}
        showArchivedToggle
        pageSizeDefault={30}
        loading={expensesQuery.isLoading}
        emptyMessage="No matching expenses found."
      />

      {/* Live Expense & Receipt Attachment Viewer Drawer */}
      {activeExpenseId && (
        <ExpenseDetailReceiptDrawer
          sourceId={activeExpenseId}
          fallbackRow={allRows.find((r) => expId(r) === activeExpenseId)}
          categoryOptions={categoryOptions}
          clients={clientsQuery.data ?? []}
          projects={projectsQuery.data ?? []}
          onClose={() => {
            setActiveExpenseId(null);
            if (openExpenseId) navigate({ to: "/expenses" });
          }}
        />
      )}

      {/* Duplicate Expenses Reviewer Modal */}
      {showDuplicateModal && (
        <DuplicateExpensesModal
          groups={duplicateGroups}
          categoryMap={categoryMap}
          onKeepAll={async (group) => {
            const next = Array.from(new Set([...ignoredDuplicateGroups, group.signature]));
            try {
              await saveDuplicateSettings.mutateAsync({ ignoredGroups: next });
              toast("Kept all expenses in this group", "success");
            } catch (err) {
              toast(`Could not save your choice: ${(err as Error).message}`, "error");
            }
          }}
          onArchiveDuplicate={async (duplicateItem) => {
            try {
              await updateExpense.mutateAsync({
                sourceId: expId(duplicateItem),
                patch: { visibilityState: VIS_ARCHIVED },
              });
              toast(
                `Archived duplicate expense (${duplicateItem.vendor || "no merchant"})`,
                "success",
              );
            } catch (err) {
              toast((err as Error).message, "error");
            }
          }}
          onClose={() => setShowDuplicateModal(false)}
        />
      )}

      {/* Manage Expense Categories Modal */}
      {showCategoriesModal && (
        <LocalModal
          title={`Manage Expense Categories (${categoryOptions.length})`}
          onClose={() => setShowCategoriesModal(false)}
          wide
          footer={
            <button className="btn primary" onClick={() => setShowCategoriesModal(false)}>
              Done
            </button>
          }
        >
          <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
            <input
              className="input"
              placeholder="Create a custom expense category..."
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
            />
            <button
              type="button"
              className="btn primary"
              disabled={!newCategoryName.trim() || createCategory.isPending}
              onClick={async () => {
                const name = newCategoryName.trim();
                if (categoryOptions.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
                  toast(`"${name}" already exists`, "error");
                  return;
                }
                try {
                  await createCategory.mutateAsync({
                    title: name,
                    category: name,
                    status: "active",
                  });
                  setNewCategoryName("");
                  toast("Category created", "success");
                } catch (err) {
                  toast(`Could not create category: ${(err as Error).message}`, "error");
                }
              }}
            >
              <Plus size={14} /> Add Category
            </button>
          </div>
          {categoryOptions.length === 0 && (
            <div
              style={{
                padding: 14,
                marginBottom: 14,
                border: "1px dashed #cbd5e1",
                borderRadius: 8,
                background: "#f8fafc",
                fontSize: 13.5,
                color: "#475569",
              }}
            >
              <p style={{ margin: "0 0 10px" }}>
                You don&apos;t have any expense categories yet. Add your own above, or start with a
                common set you can rename or extend later.
              </p>
              <button
                type="button"
                className="btn"
                disabled={createCategory.isPending}
                onClick={async () => {
                  let created = 0;
                  for (const name of STARTER_EXPENSE_CATEGORIES) {
                    try {
                      await createCategory.mutateAsync({
                        title: name,
                        category: name,
                        status: "active",
                      });
                      created++;
                    } catch (err) {
                      toast(
                        `Added ${created} categories, then failed: ${(err as Error).message}`,
                        "error",
                      );
                      return;
                    }
                  }
                  toast(`Added ${created} starter categories`, "success");
                }}
              >
                <Plus size={14} /> Add starter categories
              </button>
            </div>
          )}
          <ManageCategoryList
            usage={categoryUsage}
            onFilter={(name) => {
              setFilterCategory(name);
              setShowCategoriesModal(false);
            }}
          />
        </LocalModal>
      )}

      {/* Bulk edit: category, merchant, client/project or taxes */}
      {bulkEdit && (
        <BulkEditExpensesModal
          mode={bulkEdit.mode}
          rows={bulkEdit.rows}
          categories={categoryOptions}
          clients={clientMap}
          projects={projectsQuery.data ?? []}
          taxes={taxOptions}
          onClose={() => setBulkEdit(null)}
          onDone={() => {
            bulkEdit.clear();
            setBulkEdit(null);
          }}
        />
      )}

      {/* Import CSV Modal */}
      {showImportModal && (
        <ImportExpensesCsvModal
          onClose={() => setShowImportModal(false)}
          onImported={async (count) => {
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            toast(`Imported ${count} expense(s) from CSV`, "success");
            setShowImportModal(false);
          }}
        />
      )}

      {/* Review an emailed receipt (a draft, not yet in the books) */}
      {reviewDraft && (
        <UploadReceiptToExpenseModal
          key={reviewDraft.sourceId}
          categoryOptions={categoryOptions}
          draft={reviewDraft}
          onClose={() => setReviewDraft(null)}
          onCreated={() => setReviewDraft(null)}
        />
      )}

      {/* Upload Receipt Modal */}
      {showUploadReceiptModal && (
        <UploadReceiptToExpenseModal
          categoryOptions={categoryOptions}
          onClose={() => {
            setShowUploadReceiptModal(false);
            clearReceiptParam();
          }}
          onCreated={async () => {
            clearReceiptParam();
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            await qc.invalidateQueries({ queryKey: ["files"] });
            setShowUploadReceiptModal(false);
          }}
        />
      )}
    </>
  );
}

// ─── Live Expense & Receipt Attachment Viewer Drawer ─────────────────────────

function ExpenseDetailReceiptDrawer({
  sourceId,
  fallbackRow,
  categoryOptions,
  clients,
  projects,
  onClose,
}: {
  sourceId: string;
  fallbackRow?: ExpenseRow;
  categoryOptions: Array<{ id: string; name: string }>;
  clients: ClientRow[];
  projects: GenericRow[];
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const detailQuery = useExpenseDetail(sourceId);
  const updateExpense = useUpdateExpenseItem();
  const deleteExpense = useDeleteExpenseItem();

  const detail = detailQuery.data;
  const exp = (detail?.expense ?? fallbackRow ?? {}) as ExpenseRow & Record<string, unknown>;
  const attachments = (detail?.attachments ?? []) as Array<Record<string, unknown>>;
  const taxes = (detail?.taxes ?? []) as Array<Record<string, unknown>>;

  const [vendor, setVendor] = useState(String(exp.vendor ?? ""));
  const [date, setDate] = useState(String(exp.date ?? ""));
  const [amount, setAmount] = useState(String(exp.amount ?? ""));
  const [currency, setCurrency] = useState(expCurrency(exp));
  const [notes, setNotes] = useState(String(exp.notes ?? ""));
  const [categorySourceId, setCategorySourceId] = useState(String(exp.category_source_id ?? ""));
  const [clientSourceId, setClientSourceId] = useState(String(exp.client_source_id ?? ""));
  const [projectSourceId, setProjectSourceId] = useState(String(exp.project_source_id ?? ""));
  const [zoom, setZoom] = useState(1);
  const [uploadedPreviewUrl, setUploadedPreviewUrl] = useState<string | null>(null);
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedFileMime, setUploadedFileMime] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (detail?.expense) {
      const e = detail.expense;
      setVendor(String(e.vendor ?? ""));
      setDate(String(e.date ?? ""));
      setAmount(String(e.amount ?? ""));
      setCurrency(expCurrency(e));
      setNotes(String(e.notes ?? ""));
      setCategorySourceId(String(e.category_source_id ?? ""));
      setClientSourceId(String(e.client_source_id ?? ""));
      setProjectSourceId(String(e.project_source_id ?? ""));
    }
  }, [detail]);

  const primaryAttachment = attachments[0];
  const fileSourceId = useMemo(() => {
    if (primaryAttachment) {
      if (primaryAttachment.file_source_id) return String(primaryAttachment.file_source_id);
      if (primaryAttachment.source_id)
        return `expense-attachment:${String(primaryAttachment.source_id)}`;
    }
    return expFileSourceId(exp);
  }, [primaryAttachment, exp]);

  const mediaType = String(
    uploadedFileMime ??
      primaryAttachment?.file_media_type ??
      primaryAttachment?.media_type ??
      exp.media_type ??
      "",
  ).toLowerCase();

  const originalFilename = String(
    uploadedFileName ??
      primaryAttachment?.original_filename ??
      exp.original_filename ??
      (fileSourceId ? `receipt-${sourceId}` : ""),
  );

  const previewUrl =
    uploadedPreviewUrl ??
    (fileSourceId ? `/api/files/${encodeURIComponent(fileSourceId)}/content` : null);

  const isPdf = mediaType.includes("pdf") || originalFilename.toLowerCase().endsWith(".pdf");

  async function handleSave() {
    const total = parseAmount(amount);
    if (total === null || total <= 0) {
      toast("Enter a total amount greater than zero", "error");
      return;
    }
    try {
      await updateExpense.mutateAsync({
        sourceId,
        patch: {
          vendor,
          date,
          amount: total.toFixed(2),
          currencyCode: currency,
          notes,
          categorySourceId: categorySourceId || null,
          clientSourceId: clientSourceId || null,
          projectSourceId: projectSourceId || null,
        },
      });
      toast("Expense updated", "success");
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function handleRemoveReceipt() {
    if (!window.confirm("Remove the receipt from this expense? The file stays in Uploads.")) return;
    try {
      await updateExpense.mutateAsync({ sourceId, patch: { receiptFileSourceId: null } });
      setUploadedPreviewUrl(null);
      setUploadedFileName(null);
      setUploadedFileMime(null);
      await qc.invalidateQueries({ queryKey: ["files"] });
      toast("Receipt removed", "success");
    } catch (err) {
      toast(`Could not remove the receipt: ${(err as Error).message}`, "error");
    }
  }

  async function handleReplaceReceipt(file: File) {
    try {
      const uploaded = await uploadFile(file, {
        entityType: "expense",
        entitySourceId: sourceId,
        relation: "receipt",
      });
      // Preview the stored copy from the server, never an unsaved local blob.
      if (uploaded.sourceId) {
        setUploadedPreviewUrl(`/api/files/${encodeURIComponent(uploaded.sourceId)}/content`);
        setUploadedFileName(file.name);
        setUploadedFileMime(file.type);
      }
      await qc.invalidateQueries({ queryKey: ["expense-detail", sourceId] });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      toast(`Attached ${file.name}`, "success");
    } catch (err) {
      toast(`Could not upload ${file.name}: ${(err as Error).message}`, "error");
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={onClose}
      style={{
        display: "flex",
        justifyContent: "flex-end",
        alignItems: "stretch",
        padding: 0,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(1140px, 95vw)",
          height: "100vh",
          background: "#ffffff",
          display: "flex",
          flexDirection: "column",
          boxShadow: "-12px 0 36px rgba(15, 23, 42, 0.22)",
        }}
      >
        {/* Top Drawer Bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 24px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <CategoryIcon
              category={String(detail?.category?.title ?? exp.category_name ?? "Uncategorized")}
            />
            <div>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "#0f172a" }}>
                {vendor || "Expense Details"}
              </h2>
              <div style={{ fontSize: 12.5, color: "#64748b" }}>
                Expense #{sourceId} · {expSourceLabel(exp)}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                const isHidden = Number(exp.visibility_state ?? 0) !== 0;
                try {
                  await updateExpense.mutateAsync({
                    sourceId,
                    patch: { visibilityState: isHidden ? 0 : 2 },
                  });
                  toast(
                    isHidden
                      ? "Expense restored"
                      : "Expense archived. Find it under View Archived Expenses.",
                    "success",
                  );
                  onClose();
                } catch (err) {
                  toast(
                    `Could not ${isHidden ? "restore" : "archive"} expense: ${(err as Error).message}`,
                    "error",
                  );
                }
              }}
            >
              <Archive size={14} />{" "}
              {Number(exp.visibility_state ?? 0) !== 0 ? "Restore" : "Archive"}
            </button>
            {Number(exp.visibility_state ?? 0) !== 1 && (
              <button
                type="button"
                className="btn danger"
                onClick={async () => {
                  if (
                    !window.confirm(
                      "Delete this expense? It leaves your lists and reports. You can restore it from the deleted expenses list.",
                    )
                  )
                    return;
                  try {
                    await deleteExpense.mutateAsync(sourceId);
                    toast("Expense deleted", "success");
                    onClose();
                  } catch (err) {
                    toast(`Could not delete expense: ${(err as Error).message}`, "error");
                  }
                }}
              >
                <Trash2 size={14} /> Delete
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={updateExpense.isPending}
              onClick={handleSave}
            >
              <Check size={15} /> {updateExpense.isPending ? "Saving..." : "Save Changes"}
            </button>
            <button type="button" className="btn ghost" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Split Body: Left = Editable Expense Fields, Right = Live Receipt Binary Viewer */}
        <div
          style={{
            flex: 1,
            display: "grid",
            gridTemplateColumns: "440px 1fr",
            overflow: "hidden",
          }}
        >
          {/* Left Pane: Editable Expense Metadata */}
          <div
            style={{
              padding: 24,
              overflowY: "auto",
              borderRight: "1px solid #e2e8f0",
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div className="field">
              <label>Merchant / Vendor</label>
              <input className="input" value={vendor} onChange={(e) => setVendor(e.target.value)} />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field">
                <label>Date</label>
                <input
                  type="date"
                  className="input"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </div>

              <div className="field">
                <label>Category</label>
                <select
                  className="select"
                  value={categorySourceId}
                  onChange={(e) => setCategorySourceId(e.target.value)}
                >
                  <option value="">
                    {String(detail?.category?.title ?? exp.category_name ?? "Select Category")}
                  </option>
                  {categoryOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1.3fr 0.7fr", gap: 12 }}>
              <div className="field">
                <label>Total Amount</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                >
                  {currencyOptions(currency, defaultCurrency()).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Tax Breakdown Card */}
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: 6,
                padding: 12,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 700, color: "#475569", marginBottom: 6 }}>
                TAX BREAKDOWN
              </div>
              {taxes.length > 0 ? (
                taxes.map((t, idx) => (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: 13,
                      padding: "3px 0",
                    }}
                  >
                    <span>
                      {String(t.tax_name ?? "Tax")}
                      {t.tax_percent !== null && t.tax_percent !== undefined && t.tax_percent !== ""
                        ? ` (${String(t.tax_percent)}%)`
                        : ""}
                    </span>
                    <strong>
                      {money(Number(t.tax_amount ?? 0), String(t.currency_code ?? currency))}{" "}
                      {String(t.currency_code ?? currency)}
                    </strong>
                  </div>
                ))
              ) : expTaxAmount(exp) > 0 ? (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                  <span>Tax</span>
                  <strong>
                    {money(expTaxAmount(exp), currency)} {currency}
                  </strong>
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "#94a3b8" }}>
                  No tax recorded on this expense
                </div>
              )}
            </div>

            <div className="field">
              <label>Description / Notes</label>
              <textarea
                className="textarea"
                rows={4}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Itemized notes or receipt memo..."
              />
            </div>

            <div className="field">
              <label>Assigned Client</label>
              <select
                className="select"
                value={clientSourceId}
                onChange={(e) => setClientSourceId(e.target.value)}
              >
                <option value="">Not assigned to a client</option>
                {clients.map((c) => (
                  <option key={c.sourceId} value={c.sourceId}>
                    {clientDisplayLabel(c)}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Assigned Project</label>
              <select
                className="select"
                value={projectSourceId}
                onChange={(e) => setProjectSourceId(e.target.value)}
              >
                <option value="">No project</option>
                {projects.map((p) => (
                  <option key={String(p.sourceId)} value={String(p.sourceId)}>
                    {String(p.title ?? p.sourceId)}
                  </option>
                ))}
              </select>
            </div>

            <RecordChangeHistory resource="expenses" sourceId={sourceId} version={detail ?? null} />

            {primaryAttachment && (
              <div
                style={{
                  marginTop: "auto",
                  padding: 12,
                  background: "#f0fdf4",
                  border: "1px solid #bbf7d0",
                  borderRadius: 6,
                  fontSize: 12,
                  color: "#166534",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                  <ShieldCheck size={15} /> Verified Local Receipt Binary
                </div>
                <div style={{ marginTop: 4, wordBreak: "break-all" }}>
                  File: <strong>{originalFilename}</strong> (
                  {formatBytes(Number(primaryAttachment.byte_length ?? 0))})
                </div>
                {primaryAttachment.sha256 ? (
                  <div
                    style={{
                      marginTop: 2,
                      fontFamily: "monospace",
                      fontSize: 11,
                      opacity: 0.85,
                    }}
                  >
                    SHA-256: {String(primaryAttachment.sha256).slice(0, 24)}…
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Right Pane: Live Receipt Attachment Binary Viewer */}
          <div
            style={{
              background: "#1e293b",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "10px 16px",
                background: "#0f172a",
                color: "#f8fafc",
                fontSize: 13,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <Paperclip size={15} style={{ color: "#38bdf8" }} />
                <span
                  style={{
                    fontWeight: 600,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {previewUrl ? originalFilename || "Receipt Attachment" : "No Receipt Attached"}
                </span>
                {mediaType && (
                  <span
                    style={{
                      background: "#334155",
                      color: "#e2e8f0",
                      padding: "2px 8px",
                      borderRadius: 4,
                      fontSize: 11,
                      textTransform: "uppercase",
                    }}
                  >
                    {isPdf ? "PDF" : mediaType.replace("image/", "")}
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {!isPdf && previewUrl && (
                  <>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}
                      title="Zoom Out"
                    >
                      <ZoomOut size={14} />
                    </button>
                    <span style={{ fontSize: 12, minWidth: 44, textAlign: "center" }}>
                      {Math.round(zoom * 100)}%
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
                      title="Zoom In"
                    >
                      <ZoomIn size={14} />
                    </button>
                  </>
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  accept={RECEIPT_ACCEPT}
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleReplaceReceipt(f);
                  }}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} /> {previewUrl ? "Replace Receipt" : "Upload Receipt"}
                </button>
                {previewUrl && (
                  <button type="button" className="btn sm" onClick={handleRemoveReceipt}>
                    <Trash2 size={13} /> Remove
                  </button>
                )}

                {previewUrl && (
                  <a
                    href={previewUrl}
                    download={originalFilename || `receipt-${sourceId}`}
                    className="btn sm primary"
                    style={{ textDecoration: "none" }}
                  >
                    <Download size={13} /> Download Original
                  </a>
                )}
              </div>
            </div>

            <div
              style={{
                flex: 1,
                overflow: "auto",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: isPdf ? 0 : 24,
              }}
            >
              {previewUrl ? (
                isPdf ? (
                  <SafePdfFrame
                    src={previewUrl}
                    title={originalFilename || "Receipt PDF"}
                    style={{
                      width: "100%",
                      height: "100%",
                      border: "none",
                      background: "#ffffff",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      transform: `scale(${zoom})`,
                      transformOrigin: "top center",
                      transition: "transform 0.15s ease",
                    }}
                  >
                    <img
                      src={previewUrl}
                      alt={originalFilename || "Receipt image"}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "82vh",
                        borderRadius: 6,
                        boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
                        background: "#ffffff",
                      }}
                    />
                  </div>
                )
              ) : (
                <div
                  style={{
                    textAlign: "center",
                    color: "#94a3b8",
                    maxWidth: 340,
                    padding: 32,
                    border: "2px dashed #475569",
                    borderRadius: 12,
                  }}
                >
                  <Receipt size={42} style={{ marginBottom: 10, opacity: 0.6 }} />
                  <div style={{ fontSize: 15, fontWeight: 600, color: "#e2e8f0", marginBottom: 6 }}>
                    No Receipt Attached Yet
                  </div>
                  <div style={{ fontSize: 13, marginBottom: 16 }}>
                    Attach a receipt image (JPEG/PNG) or PDF invoice to keep your tax audit trail
                    complete.
                  </div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={14} /> Upload Receipt File
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Duplicate Expense Reviewer Modal ────────────────────────────────────────

function DuplicateExpensesModal({
  groups,
  categoryMap,
  onKeepAll,
  onArchiveDuplicate,
  onClose,
}: {
  groups: DuplicateGroup[];
  categoryMap: Map<string, string>;
  onKeepAll: (group: DuplicateGroup) => void;
  onArchiveDuplicate: (duplicateItem: ExpenseRow) => void;
  onClose: () => void;
}) {
  return (
    <LocalModal
      title={`Review Potential Duplicate Expenses (${groups.length} group${groups.length === 1 ? "" : "s"})`}
      onClose={onClose}
      wide
      footer={
        <button className="btn primary" onClick={onClose}>
          Done Reviewing
        </button>
      }
    >
      <p style={{ margin: "0 0 14px", fontSize: 13.5, color: "#475569" }}>
        These expenses share the same date, amount, currency and merchant. Archive the copies you
        don&apos;t need, or keep them all.
      </p>

      <div
        style={{
          maxHeight: 480,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {groups.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center", color: "#64748b" }}>
            All potential duplicates have been reviewed.
          </div>
        ) : (
          groups.map((group) => (
            <div
              key={group.signature}
              style={{
                border: "1px solid #e2e8f0",
                borderRadius: 8,
                padding: 14,
                background: "#f8fafc",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 10,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700, color: "#0f172a" }}>
                  {formatDate(group.date)} · {money(group.amount, group.currency)} {group.currency}{" "}
                  · {group.items.length} expenses
                </div>
                <button type="button" className="btn sm" onClick={() => onKeepAll(group)}>
                  Keep All
                </button>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                {group.items.map((item, idx) => (
                  <div
                    key={expId(item)}
                    style={{
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: 6,
                      padding: 10,
                      fontSize: 12.5,
                    }}
                  >
                    <div
                      style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}
                    >
                      <span>{item.vendor || "Unknown Merchant"}</span>
                      <span>{expHasReceipt(item) ? "📎 Has Receipt" : "No Receipt"}</span>
                    </div>
                    <div style={{ color: "#64748b", marginTop: 2 }}>
                      {expCategoryName(item, categoryMap)} · {expSourceLabel(item)}
                    </div>
                    {item.notes && (
                      <div style={{ color: "#334155", marginTop: 4, fontSize: 12 }}>
                        {item.notes}
                      </div>
                    )}
                    <div style={{ marginTop: 8 }}>
                      <button
                        type="button"
                        className="btn sm danger"
                        onClick={() => onArchiveDuplicate(item)}
                        title={idx === 0 ? "Archive this copy" : "Archive this duplicate"}
                      >
                        <Archive size={13} /> Archive
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </LocalModal>
  );
}

// ─── Import Expenses CSV Modal ───────────────────────────────────────────────

function ImportExpensesCsvModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (count: number) => void;
}) {
  const createExpense = useCreateResource("expenses");
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const today = useToday();
  const baseCurrency = useBaseCurrency();
  const [csvText, setCsvText] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);

  const categoryIdByName = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of categoriesQuery.data ?? []) {
      const raw = parseRaw(c);
      const name = String(c.title ?? raw.category ?? raw.name ?? "")
        .trim()
        .toLowerCase();
      if (name && c.sourceId) m.set(name, String(c.sourceId));
    }
    return m;
  }, [categoriesQuery.data]);

  async function handleImport() {
    // Columns are matched by header name, and quoted values may contain commas.
    let rows: Array<Record<string, string>>;
    try {
      rows = parseCsv(csvText).map((r) => {
        const lower: Record<string, string> = {};
        for (const [k, v] of Object.entries(r)) lower[k.trim().toLowerCase()] = v;
        return lower;
      });
    } catch (e) {
      setErrors([`Couldn't read the CSV: ${e instanceof Error ? e.message : String(e)}`]);
      return;
    }
    if (rows.length === 0) {
      setErrors(["Add a header row and at least one expense row."]);
      return;
    }
    // Validate everything before creating anything.
    const problems: string[] = [];
    const valid: Array<Record<string, unknown>> = [];
    rows.forEach((r, i) => {
      const line = i + 2;
      const vendor = (r.vendor ?? r.merchant ?? "").trim();
      const amount = parseAmount(r.amount);
      const date = (r.date ?? "").trim() || today;
      const currency = (r.currency ?? "").trim().toUpperCase() || baseCurrency;
      if (!vendor) problems.push(`Line ${line}: missing vendor`);
      if (amount === null || amount <= 0)
        problems.push(`Line ${line}: amount must be a positive number`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`Line ${line}: date must be YYYY-MM-DD`);
      if (!/^[A-Z]{3}$/.test(currency))
        problems.push(`Line ${line}: currency must be a 3-letter code`);
      const catName = (r.category ?? "").trim();
      const catId = catName ? categoryIdByName.get(catName.toLowerCase()) : undefined;
      if (catName && !catId) problems.push(`Line ${line}: unknown category "${catName}"`);
      valid.push({
        date,
        vendor,
        title: vendor,
        ...(catId
          ? { categorySourceId: catId, category_source_id: catId, category_name: catName }
          : {}),
        amount,
        currency_code: currency,
        currencyCode: currency,
        notes: (r.notes ?? r.description ?? "").trim(),
        from_bulk_import: 1,
      });
    });
    if (problems.length > 0) {
      setErrors(problems);
      return;
    }
    setErrors([]);
    setBusy(true);
    let count = 0;
    try {
      for (const body of valid) {
        await createExpense.mutateAsync(body);
        count++;
      }
      onImported(count);
    } catch (err) {
      setErrors([
        `Stopped after importing ${count} of ${valid.length} rows: ${(err as Error).message}`,
      ]);
      if (count > 0) onImported(count);
    } finally {
      setBusy(false);
    }
  }

  return (
    <LocalModal
      title="Import Expenses from CSV"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !csvText.trim()} onClick={handleImport}>
            {busy ? "Importing..." : "Import CSV Rows"}
          </button>
        </>
      }
    >
      <div className="field">
        <label>
          Upload CSV File or Paste Rows (columns: date, vendor, category, amount, currency, notes)
        </label>
        <input
          type="file"
          accept=".csv,text/csv"
          className="input"
          style={{ marginBottom: 10 }}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            try {
              setCsvText(await readFileText(f));
            } catch (err) {
              setErrors([
                `Couldn't read "${f.name}": ${err instanceof Error ? err.message : String(err)}`,
              ]);
            }
          }}
        />
        <textarea
          className="textarea"
          rows={7}
          value={csvText}
          placeholder={
            "date,vendor,category,amount,currency,notes\nYYYY-MM-DD,Acme Inc.,Office Expenses,25.00," +
            baseCurrency +
            ",Monthly plan"
          }
          onChange={(e) => setCsvText(e.target.value)}
          style={{ fontFamily: "monospace", fontSize: 12.5 }}
        />
        {errors.length > 0 && (
          <ul
            style={{
              color: "var(--red, #b91c1c)",
              fontSize: 12.5,
              margin: "8px 0 0",
              paddingLeft: 18,
            }}
          >
            {errors.slice(0, 20).map((er) => (
              <li key={er}>{er}</li>
            ))}
            {errors.length > 20 && <li>…and {errors.length - 20} more</li>}
          </ul>
        )}
      </div>
    </LocalModal>
  );
}

// ─── Manage Categories: rename, hide/show, delete ────────────────────────────

/**
 * Every category with Rename, Hide and Delete. A hidden category isn't offered for new expenses
 * but keeps its expenses; a category can only be deleted once no expense uses it.
 */
function ManageCategoryList({
  usage,
  onFilter,
}: {
  usage: Map<string, number>;
  onFilter: (name: string) => void;
}) {
  const toast = useToast();
  const all = useResourceList<
    GenericRow & {
      category?: string | null;
      visibilityState?: number | null;
      accountSourceId?: string | null;
    }
  >("expenseCategories", undefined, {
    list: { includeArchived: true },
  });
  // Expense accounts a category can post to (empty without access to the Chart of Accounts).
  const accountOptions = useAccountMappingOptions("expense", "Expenses");
  const update = useUpdateResource("expenseCategories");
  const remove = useDeleteResource("expenseCategories");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const rows = useMemo(
    () =>
      (all.data ?? [])
        .map((c) => ({
          id: c.sourceId,
          name: String(c.category ?? c.title ?? ""),
          hidden: Number(c.visibilityState ?? 0) === 2,
          accountSourceId: String(c.accountSourceId ?? ""),
        }))
        .filter((c) => c.name)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [all.data],
  );
  const shown = rows.filter((c) => !c.hidden);
  const hidden = rows.filter((c) => c.hidden);

  async function save(id: string, body: Record<string, unknown>, done: string) {
    try {
      await update.mutateAsync({ sourceId: id, body });
      toast(done, "success");
      return true;
    } catch (err) {
      toast((err as Error).message, "error");
      return false;
    }
  }

  const row = (cat: { id: string; name: string; hidden: boolean; accountSourceId: string }) => {
    const count = usage.get(cat.id) ?? 0;
    const isEditing = editing?.id === cat.id;
    return (
      <div key={cat.id} className="category-manage-row">
        {isEditing ? (
          <form
            style={{ display: "flex", gap: 6, flex: 1 }}
            onSubmit={async (e) => {
              e.preventDefault();
              const name = editing.name.trim();
              if (!name) return toast("Enter a category name", "error");
              if (await save(cat.id, { category: name }, `Renamed to "${name}"`)) setEditing(null);
            }}
          >
            <input
              className="input"
              aria-label={`New name for ${cat.name}`}
              value={editing.name}
              autoFocus
              onChange={(e) => setEditing({ id: cat.id, name: e.target.value })}
            />
            <button type="submit" className="btn sm primary" disabled={update.isPending}>
              Save
            </button>
            <button type="button" className="btn sm ghost" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
              <CategoryIcon category={cat.name} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 500, color: "#1e293b" }}>{cat.name}</div>
                <div style={{ fontSize: 12, color: "#64748b" }}>
                  {count === 0 ? "No expenses" : `${count} expense${count === 1 ? "" : "s"}`}
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 2, flexShrink: 0, alignItems: "center" }}>
              {accountOptions.length > 0 && (
                <select
                  className="select"
                  style={{ width: 200, height: 30, fontSize: 12.5 }}
                  aria-label={`Account for ${cat.name}`}
                  title="The expense account this category posts to"
                  value={cat.accountSourceId}
                  onChange={(e) => {
                    const option = accountOptions.find((o) => o.value === e.target.value);
                    void save(
                      cat.id,
                      { accountSourceId: e.target.value || null },
                      `"${cat.name}" posts to ${option?.label ?? "the default account"}`,
                    );
                  }}
                >
                  {accountOptions.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              )}
              {!cat.hidden && count > 0 && (
                <button type="button" className="btn sm ghost" onClick={() => onFilter(cat.name)}>
                  Filter
                </button>
              )}
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => setEditing({ id: cat.id, name: cat.name })}
              >
                Rename
              </button>
              <button
                type="button"
                className="btn sm ghost"
                onClick={() =>
                  save(
                    cat.id,
                    { visibilityState: cat.hidden ? 0 : 2 },
                    cat.hidden
                      ? `"${cat.name}" is shown again`
                      : `"${cat.name}" is hidden from new expenses`,
                  )
                }
              >
                {cat.hidden ? "Show" : "Hide"}
              </button>
              <button
                type="button"
                className="btn sm ghost"
                style={{ color: count > 0 ? undefined : "var(--red)" }}
                title={
                  count > 0 ? "Move its expenses to another category first, or hide it" : undefined
                }
                onClick={async () => {
                  if (count > 0) {
                    toast(
                      `${count} expense${count === 1 ? " uses" : "s use"} "${cat.name}". Move ${count === 1 ? "it" : "them"} to another category first, or hide the category instead.`,
                      "error",
                    );
                    return;
                  }
                  if (!window.confirm(`Delete the "${cat.name}" category?`)) return;
                  try {
                    await remove.mutateAsync(cat.id);
                    toast(`Deleted "${cat.name}"`, "success");
                  } catch (err) {
                    toast((err as Error).message, "error");
                  }
                }}
              >
                Delete
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div style={{ maxHeight: 420, overflowY: "auto" }}>
      <LockedSettingsNote style={{ marginBottom: 12 }} />
      <div className="category-manage-grid">{shown.map(row)}</div>
      {hidden.length > 0 && (
        <>
          <h4 style={{ margin: "16px 0 8px", fontSize: 13, color: "#475569" }}>
            Hidden categories ({hidden.length}): not offered for new expenses
          </h4>
          <div className="category-manage-grid">{hidden.map(row)}</div>
        </>
      )}
    </div>
  );
}

// ─── Upload Receipt -> Create Expense Modal ──────────────────────────────────

/** Uploads a vendor's bill for scanning (POST /api/bills/uploads); attached once the bill is saved. */
async function uploadBillDocument(file: File): Promise<{ sourceId: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/bills/uploads", {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  const body = (await res.json().catch(() => ({}))) as {
    error?: string;
    data?: { sourceId?: string };
  };
  if (!res.ok) throw new Error(body.error ?? `Upload failed (${res.status})`);
  return { sourceId: String(body.data?.sourceId ?? "") };
}

/** The documents attached to a bill, each opening in a new tab (Bills permission). */
function BillDocuments({ billSourceId }: { billSourceId: string }) {
  const docs = useQuery({
    queryKey: ["bill-files", billSourceId],
    queryFn: () =>
      apiGet<{ data: Array<{ fileSourceId: string; filename: string }> }>(
        `/api/bills/${encodeURIComponent(billSourceId)}/files`,
      ),
  });
  const list = docs.data?.data ?? [];
  if (list.length === 0) return null;
  return (
    <div>
      <h4 style={{ margin: "0 0 6px", fontSize: 14 }}>Documents</h4>
      <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
        {list.map((d) => (
          <li key={d.fileSourceId}>
            <a
              href={`/api/bills/${encodeURIComponent(billSourceId)}/files/${encodeURIComponent(d.fileSourceId)}`}
              target="_blank"
              rel="noreferrer"
            >
              {d.filename}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

type BillScanResponse =
  | {
      scanned: true;
      fields: {
        vendor: string | null;
        billNumber: string | null;
        date: string | null;
        dueDate: string | null;
        total: string | null;
        tax: string | null;
        currency: string | null;
      };
    }
  | { scanned: false; reason: string };

type ReceiptScanResponse =
  | {
      scanned: true;
      fields: {
        vendor: string | null;
        date: string | null;
        total: string | null;
        tax: string | null;
        taxName: string | null;
        currency: string | null;
      };
      category: { categorySourceId: string; categoryName: string } | null;
    }
  | { scanned: false; reason: string };

/** An emailed receipt waiting for review (GET /api/expenses/drafts). Not an expense yet. */
type ExpenseDraft = {
  sourceId: string;
  staffName: string | null;
  fileSourceId: string | null;
  originalFilename: string | null;
  mediaType: string | null;
  fields: Record<string, unknown>;
  createdAt: string;
};

function useExpenseDrafts() {
  return useQuery({
    queryKey: ["expenses", "drafts"],
    queryFn: () => apiGet<{ data: ExpenseDraft[] }>("/api/expenses/drafts"),
    select: (res) => res.data ?? [],
  });
}

function draftText(draft: ExpenseDraft | undefined, key: string): string {
  const value = draft?.fields[key];
  return value === null || value === undefined ? "" : String(value);
}

/**
 * Emailed receipts waiting for review. They aren't expenses yet, so they're not in the list, the
 * reports or the books until someone reviews and saves them (or discards them).
 */
function ExpenseDraftsPanel({ onReview }: { onReview: (draft: ExpenseDraft) => void }) {
  const drafts = useExpenseDrafts();
  const rows = drafts.data ?? [];
  if (!rows.length) return null;
  return (
    <div className="card" style={{ padding: 16, marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
        <strong style={{ fontSize: 14 }}>Receipts to review ({rows.length})</strong>
      </div>
      <div className="muted" style={{ fontSize: 12.5, marginBottom: 10 }}>
        Emailed receipts aren't in your books until you review and save them.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {rows.map((d) => {
          const currency = draftText(d, "currencyCode") || defaultCurrency();
          return (
            <div
              key={d.sourceId}
              style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13.5 }}
            >
              <span style={REVIEW_BADGE_STYLE}>Review</span>
              <span style={{ fontWeight: 600 }}>{draftText(d, "vendor") || "Emailed receipt"}</span>
              <span className="muted">
                {draftText(d, "date") ? formatDate(draftText(d, "date")) : "No date"}
                {d.staffName ? ` · from ${d.staffName}` : ""}
              </span>
              <span style={{ marginLeft: "auto" }}>
                {money(draftText(d, "amount") || "0", currency)} {currency}
              </span>
              <button type="button" className="btn sm" onClick={() => onReview(d)}>
                Review
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const REVIEW_BADGE_STYLE = {
  padding: "1px 6px",
  borderRadius: 4,
  fontSize: 11,
  fontWeight: 600,
  background: "#fff7ed",
  color: "#c2410c",
  border: "1px solid #fed7aa",
} as const;

function UploadReceiptToExpenseModal({
  categoryOptions,
  onClose,
  onCreated,
  initialFile,
  draft,
}: {
  categoryOptions: Array<{ id: string; name: string }>;
  onClose: () => void;
  onCreated: () => void;
  initialFile?: { name: string; sourceId?: string; mediaType?: string };
  /** An emailed receipt to review: the form starts from what was read, and saving posts it. */
  draft?: ExpenseDraft;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const createExpense = useCreateResource("expenses");
  const today = useToday();
  const [file, setFile] = useState<File | null>(null);
  const [vendor, setVendor] = useState(() =>
    draft
      ? draftText(draft, "vendor")
      : initialFile?.name
        ? initialFile.name.replace(/\.[^.]+$/, "").replaceAll(/[-_]/g, " ")
        : "",
  );
  const [category, setCategory] = useState(() => draftText(draft, "categorySourceId"));
  const [date, setDate] = useState(() => draftText(draft, "date"));
  const [amount, setAmount] = useState(() => draftText(draft, "amount"));
  const [currency, setCurrency] = useState(
    () => draftText(draft, "currencyCode") || defaultCurrency(),
  );
  const [notes, setNotes] = useState(() => draftText(draft, "notes"));
  const [busy, setBusy] = useState(false);
  // Receipt scanning (Settings → AI): the picked file is uploaded right away and read, and the
  // fields below are filled in from it for review. Without it, everything is typed in as before.
  const scanStatus = useQuery({
    queryKey: ["receipt-scan-status"],
    queryFn: () =>
      apiGet<{ available: boolean; reason: string | null }>("/api/expenses/scan-receipt"),
    staleTime: 60_000,
  });
  const scanAvailable = scanStatus.data?.available === true;
  const [uploadedId, setUploadedId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanNote, setScanNote] = useState<string | null>(null);
  const [tax, setTax] = useState<{ name: string; amount: string } | null>(() =>
    draftText(draft, "taxAmount1")
      ? { name: draftText(draft, "taxName1") || "Tax", amount: draftText(draft, "taxAmount1") }
      : null,
  );
  const scannedFor = useRef<string | null>(null);

  async function scan(fileSourceId: string) {
    if (scannedFor.current === fileSourceId) return;
    scannedFor.current = fileSourceId;
    setScanning(true);
    setScanNote(null);
    try {
      const res = await apiSend<ReceiptScanResponse>("/api/expenses/scan-receipt", "POST", {
        fileSourceId,
      });
      if (!res.scanned) {
        setScanNote(res.reason);
        return;
      }
      const f = res.fields;
      if (f.vendor) setVendor(f.vendor);
      if (f.date) setDate(f.date);
      if (f.total) setAmount(f.total);
      if (f.currency) setCurrency(f.currency);
      if (res.category && categoryOptions.some((c) => c.id === res.category?.categorySourceId))
        setCategory(res.category.categorySourceId);
      setTax(f.tax ? { name: f.taxName || "Tax", amount: f.tax } : null);
      setScanNote(
        f.total
          ? "Filled in from the receipt. Check the details before creating the expense."
          : "The total couldn't be read from this receipt. Enter it below.",
      );
    } catch (err) {
      setScanNote(`The receipt couldn't be read: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  // A document picked from Uploads is read as soon as scanning is known to be available.
  useEffect(() => {
    if (!draft && scanAvailable && initialFile?.sourceId) void scan(initialFile.sourceId);
  }, [scanAvailable, initialFile?.sourceId, draft]);

  /** Saves the reviewed draft: the expense is created now, and the lock date is checked now. */
  async function saveDraft(d: ExpenseDraft, amountNum: number) {
    setBusy(true);
    try {
      await apiSend(`/api/expenses/drafts/${encodeURIComponent(d.sourceId)}`, "POST", {
        vendor: vendor.trim(),
        categorySourceId: category || null,
        date: date || today,
        amount: amountNum,
        currencyCode: currency,
        notes,
        taxName1: tax ? tax.name : null,
        taxAmount1: tax ? tax.amount : null,
        taxInclusive: true,
      });
      toast(`Saved expense for ${vendor}`, "success");
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      onCreated();
    } catch (err) {
      toast(`Could not save expense: ${(err as Error).message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function discardDraft(d: ExpenseDraft) {
    if (
      !window.confirm(
        "Discard this receipt? It won't become an expense. The file stays in Uploads.",
      )
    )
      return;
    setBusy(true);
    try {
      await apiSend(`/api/expenses/drafts/${encodeURIComponent(d.sourceId)}`, "DELETE");
      toast("Receipt discarded", "success");
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      onCreated();
    } catch (err) {
      toast(`Could not discard the receipt: ${(err as Error).message}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function pickFile(f: File | null) {
    setFile(f);
    setUploadedId(null);
    setTax(null);
    setScanNote(null);
    if (f && !vendor) setVendor(f.name.replace(/\.[^.]+$/, "").replaceAll(/[-_]/g, " "));
    if (!f || !scanAvailable) return;
    setScanning(true);
    try {
      const uploaded = await uploadFile(f, { entityType: "expense", relation: "receipt" });
      setUploadedId(uploaded.sourceId);
      await scan(uploaded.sourceId);
    } catch (err) {
      setScanNote(`The receipt couldn't be uploaded: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  }

  async function handleSave() {
    const amountNum = parseAmount(amount);
    if (!vendor.trim()) {
      toast("Enter a merchant name", "error");
      return;
    }
    if (amountNum === null || amountNum <= 0) {
      toast("Enter an amount greater than zero", "error");
      return;
    }
    if (draft) {
      await saveDraft(draft, amountNum);
      return;
    }
    if (!file && !initialFile?.sourceId) {
      toast("Choose a receipt file", "error");
      return;
    }
    setBusy(true);
    try {
      const cat = categoryOptions.find((c) => c.id === category);
      // A document already in Uploads is linked as it is; only a newly picked file is uploaded.
      // A file already uploaded for scanning is linked too, not uploaded a second time.
      const existingFileId =
        uploadedId ?? (!file && initialFile?.sourceId ? initialFile.sourceId : null);
      let createdId = "";
      try {
        const res = (await createExpense.mutateAsync({
          vendor: vendor.trim(),
          title: vendor.trim(),
          ...(cat
            ? { categorySourceId: cat.id, category_source_id: cat.id, category_name: cat.name }
            : {}),
          date: date || today,
          amount: amountNum,
          currency_code: currency,
          currencyCode: currency,
          notes,
          ...(tax ? { taxName1: tax.name, taxAmount1: tax.amount, taxInclusive: true } : {}),
          ...(existingFileId ? { receiptFileSourceId: existingFileId } : {}),
        })) as { data?: { sourceId?: string; source_id?: string } };
        createdId = String(res?.data?.sourceId ?? res?.data?.source_id ?? "");
      } catch (err) {
        toast(`Could not create expense: ${(err as Error).message}`, "error");
        return;
      }

      // Attach the receipt to the new expense. The server sets has_receipt only when this succeeds.
      try {
        if (!createdId) throw new Error("the new expense ID was not returned");
        if (file && !uploadedId) {
          await uploadFile(file, {
            entityType: "expense",
            entitySourceId: createdId,
            relation: "receipt",
          });
        }
        toast(`Created expense with receipt for ${vendor}`, "success");
      } catch (err) {
        toast(
          `Expense created, but attaching the receipt failed: ${(err as Error).message}`,
          "error",
        );
      }
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["files"] });
      onCreated();
    } finally {
      setBusy(false);
    }
  }

  return (
    <LocalModal
      title={draft ? "Review Emailed Receipt" : "Create Expense from Receipt"}
      onClose={onClose}
      footer={
        <>
          {draft ? (
            <button
              className="btn"
              style={{ marginRight: "auto" }}
              disabled={busy}
              onClick={() => void discardDraft(draft)}
            >
              Discard
            </button>
          ) : null}
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || scanning} onClick={handleSave}>
            {busy ? "Saving..." : draft ? "Save Expense" : "Create Expense"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {draft ? (
          <div className="notice" role="status">
            Read from an emailed receipt
            {draft.staffName ? ` sent by ${draft.staffName}` : ""}. It isn't in your books until you
            save it.{" "}
            {draft.fileSourceId ? (
              <a
                href={`/api/files/${encodeURIComponent(draft.fileSourceId)}/content`}
                target="_blank"
                rel="noreferrer"
              >
                View receipt
              </a>
            ) : null}
          </div>
        ) : null}
        {!initialFile && !draft && (
          <div className="field">
            <CameraCaptureButton
              onFile={(f) => void pickFile(f)}
              disabled={scanning}
              label={file ? "Retake photo" : "Take a photo"}
            />
            <label htmlFor="receipt-file-input">Receipt File (PDF, JPG, PNG)</label>
            <input
              id="receipt-file-input"
              type="file"
              accept={RECEIPT_ACCEPT}
              className="input"
              onChange={(e) => void pickFile(e.target.files?.[0] ?? null)}
            />
            {file ? (
              <span className="field-hint">
                {file.name || "Photo"} ({Math.max(1, Math.round(file.size / 1024))} KB)
              </span>
            ) : null}
          </div>
        )}

        {scanning ? (
          <div className="notice" role="status">
            Reading the receipt…
          </div>
        ) : scanNote ? (
          <div className="notice" role="status">
            {scanNote}
          </div>
        ) : !scanAvailable && scanStatus.data?.reason ? (
          <div className="muted" style={{ fontSize: 12.5 }}>
            {scanStatus.data.reason}
          </div>
        ) : null}

        <div className="field">
          <label>Merchant *</label>
          <input
            className="input"
            value={vendor}
            onChange={(e) => setVendor(e.target.value)}
            placeholder="Merchant name"
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <div className="field">
            <label>Category</label>
            <select
              className="select"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">Uncategorized</option>
              {categoryOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Date</label>
            <input
              type="date"
              className="input"
              value={date || today}
              onChange={(e) => setDate(e.target.value)}
            />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 100px", gap: 10 }}>
          <div className="field">
            <label>Amount *</label>
            <input
              type="number"
              step="0.01"
              className="input"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div className="field">
            <label>Currency</label>
            <select
              className="select"
              value={currency}
              onChange={(e) => setCurrency(e.target.value)}
            >
              {currencyOptions(currency, defaultCurrency()).map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </div>
        </div>

        {tax ? (
          <div className="muted" style={{ fontSize: 13, display: "flex", gap: 8 }}>
            <span>
              Includes {tax.name}: {money(tax.amount, currency)}
            </span>
            <button
              type="button"
              className="btn btn-link"
              style={{ padding: 0, fontSize: 13 }}
              onClick={() => setTax(null)}
            >
              Remove tax
            </button>
          </div>
        ) : null}

        <div className="field">
          <label>Notes</label>
          <input
            className="input"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Optional description..."
          />
        </div>
      </div>
    </LocalModal>
  );
}

// ─── 2. BILLS PAGE (/bills) ───────────────────────────────────

export function BillsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const billsQuery = useResourceList<GenericRow>("bills");
  const vendorsQuery = useResourceList<GenericRow>("billVendors");
  const billPaymentsQuery = useResourceList<GenericRow>("billPayments");
  const createBill = useCreateResource("bills");
  const billTaxesQuery = useResourceList<GenericRow & { name?: string | null }>("taxes");
  const billTaxNames = useMemo(
    () =>
      (billTaxesQuery.data ?? [])
        .map((t) => String(t.name ?? t.title ?? "").trim())
        .filter(Boolean),
    [billTaxesQuery.data],
  );
  const qc = useQueryClient();
  const deleteBill = useDeleteResource("bills");
  const createBillPayment = useCreateResource("billPayments");
  const createVendor = useCreateResource("billVendors");
  const vendorNameById = useMemo(
    () => new Map((vendorsQuery.data ?? []).map((v) => [v.sourceId, String(v.title ?? "")])),
    [vendorsQuery.data],
  );
  const billVendorName = (b: GenericRow) =>
    vendorNameById.get(String((b as unknown as BillCols).vendorSourceId ?? "")) ||
    String(parseRaw(b).vendor ?? "") ||
    "No vendor";
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  const [showNewBillModal, setShowNewBillModal] = useState(false);
  const [activeBill, setActiveBill] = useState<GenericRow | null>(null);
  const [statusFilter, setStatusFilter] = useState("");

  // New Bill form state
  const [vendorName, setVendorName] = useState("");
  const [billNumber, setBillNumber] = useState("");
  // Blank means "default": issue date = today (business timezone), due date = issue date + 30 days.
  const [issueDateInput, setIssueDate] = useState("");
  const [dueDateInput, setDueDate] = useState("");
  const issueDate = issueDateInput || today;
  const dueDate = dueDateInput || addDaysISO(issueDate, 30);
  const [category, setCategory] = useState("");
  const [amount, setAmount] = useState("");
  const [taxAmount, setTaxAmount] = useState("");
  // Which tax the tax amount is (Settings → Taxes). Blank: the server works it out from the rate.
  const [billTaxName, setBillTaxName] = useState("");
  const [currency, setCurrency] = useState("");
  const [notes, setNotes] = useState("");

  // Scan a bill (FreshBooks: New Bill → Upload Bill): the picked PDF or photo is uploaded, read with
  // receipt scanning's provider (Settings → AI) to fill in the form, and attached to the new bill.
  const [billFileId, setBillFileId] = useState<string | null>(null);
  const [billFileName, setBillFileName] = useState("");
  const [billScanning, setBillScanning] = useState(false);
  const [billScanNote, setBillScanNote] = useState<string | null>(null);

  async function pickBillFile(f: File | null) {
    setBillFileId(null);
    setBillFileName(f?.name ?? "");
    setBillScanNote(null);
    if (!f) return;
    setBillScanning(true);
    try {
      // The Bills module is enough: bill documents have their own endpoints (not /api/files).
      const uploaded = await uploadBillDocument(f);
      setBillFileId(uploaded.sourceId);
      const res = await apiSend<BillScanResponse>("/api/bills/scan", "POST", {
        fileSourceId: uploaded.sourceId,
      });
      if (!res.scanned) {
        setBillScanNote(`${res.reason} The document will still be attached to the bill.`);
        return;
      }
      const r = res.fields;
      if (r.vendor) setVendorName(r.vendor);
      if (r.billNumber) setBillNumber(r.billNumber);
      if (r.date) setIssueDate(r.date);
      if (r.dueDate) setDueDate(r.dueDate);
      if (r.currency) setCurrency(r.currency);
      if (r.total) {
        // The form takes the amount before tax plus the tax: back the tax out of the total.
        const totalCents = toMinor(Number(r.total));
        const taxCents = r.tax ? toMinor(Number(r.tax)) : 0;
        setAmount(fromMinor(totalCents - taxCents).toFixed(2));
        setTaxAmount(taxCents ? fromMinor(taxCents).toFixed(2) : "");
      }
      setBillScanNote(
        r.total
          ? "Filled in from the bill. Check the details before saving."
          : "The total couldn't be read from this bill. Enter it below.",
      );
    } catch (err) {
      setBillScanNote(`The bill couldn't be read: ${(err as Error).message}`);
    } finally {
      setBillScanning(false);
    }
  }

  // Payment recording state
  const [payAmount, setPayAmount] = useState("");
  const [payDateInput, setPayDate] = useState("");
  const payDate = payDateInput || today;
  const [payMethod, setPayMethod] = useState("");

  const bills = useMemo(() => {
    const all = billsQuery.data ?? [];
    return all.filter((b) => {
      if (
        statusFilter &&
        String(b.status ?? "unpaid").toLowerCase() !== statusFilter.toLowerCase()
      ) {
        return false;
      }
      return true;
    });
  }, [billsQuery.data, statusFilter]);

  // Totals are kept per currency; amounts in different currencies are never added together.
  const kpis = useMemo(
    () => billTotalsByCurrency(billsQuery.data ?? [], today),
    [billsQuery.data, today],
  );

  async function handleCreateBill() {
    const subtotal = parseAmount(amount);
    const tax = taxAmount.trim() ? parseAmount(taxAmount) : 0;
    if (!vendorName.trim() || subtotal === null || subtotal <= 0) {
      toast("Please enter a vendor and a bill amount greater than zero", "error");
      return;
    }
    if (tax === null || tax < 0) {
      toast("Tax must be a number (or left blank)", "error");
      return;
    }
    // Integer cents: no float drift in the bill total.
    const totalCents = toMinor(subtotal) + toMinor(tax);
    let vendorSourceId = (vendorsQuery.data ?? []).find(
      (v) =>
        String(v.title ?? "")
          .trim()
          .toLowerCase() === vendorName.trim().toLowerCase(),
    )?.sourceId;
    let createdBillId: string | undefined;
    try {
      // A new vendor name becomes a vendor, so the bill shows up under it (and in AP aging).
      if (!vendorSourceId) {
        const created = (await createVendor.mutateAsync({ name: vendorName.trim() })) as {
          data?: { sourceId?: string };
        };
        vendorSourceId = created.data?.sourceId;
      }
      const billBody = {
        title: vendorName.trim(),
        vendorSourceId: vendorSourceId ?? null,
        bill_number: billNumber.trim() || null,
        issue_date: issueDate,
        due_date: dueDate,
        category,
        amount: fromMinor(totalCents).toFixed(2),
        subtotal: fromMinor(toMinor(subtotal)).toFixed(2),
        tax: fromMinor(toMinor(tax)).toFixed(2),
        ...(tax > 0 && billTaxName ? { taxName: billTaxName } : {}),
        currencyCode: currency || baseCurrency,
        currency: currency || baseCurrency,
        status: "unpaid",
        notes,
      };
      let createdBill: { data?: { sourceId?: string } };
      try {
        createdBill = (await createBill.mutateAsync(billBody)) as typeof createdBill;
      } catch (err) {
        // Same vendor, bill number, date and amount as a bill already saved: most likely entered
        // twice. Save a second one only when the user says so.
        const body = err instanceof ApiError ? (err.body as { code?: string } | null) : null;
        if (err instanceof ApiError && err.status === 409 && body?.code === "duplicate_bill") {
          const label = billNumber.trim() ? `Bill ${billNumber.trim()}` : "A bill";
          if (
            !window.confirm(
              `${label} for ${vendorName.trim()} with this date and amount is already saved. Save a second bill anyway?`,
            )
          )
            return;
          createdBill = (await createBill.mutateAsync({
            ...billBody,
            force: true,
          })) as typeof createdBill;
        } else throw err;
      }
      createdBillId = createdBill.data?.sourceId;
    } catch (err) {
      toast(`Could not create bill: ${(err as Error).message}`, "error");
      return;
    }
    if (billFileId && createdBillId) {
      try {
        await apiSend(
          `/api/bills/${encodeURIComponent(createdBillId)}/files/${encodeURIComponent(billFileId)}`,
          "POST",
        );
        await qc.invalidateQueries({ queryKey: ["files"] });
        await qc.invalidateQueries({ queryKey: ["bill-files", createdBillId] });
      } catch (err) {
        toast(
          `The bill was saved, but the document couldn't be attached: ${(err as Error).message}`,
          "error",
        );
      }
    }
    toast(
      `Created bill${billNumber.trim() ? ` ${billNumber.trim()}` : ""} for ${vendorName}`,
      "success",
    );
    setVendorName("");
    setBillNumber("");
    setAmount("");
    setTaxAmount("");
    setBillTaxName("");
    setNotes("");
    setBillFileId(null);
    setBillFileName("");
    setBillScanNote(null);
    setShowNewBillModal(false);
  }

  async function handleRecordBillPayment(bill: GenericRow) {
    if (!payMethod) {
      toast("Choose how the bill was paid", "error");
      return;
    }
    const outstandingCents = billOutstandingCents(bill);
    const pay = parseAmount(payAmount);
    if (pay === null || pay <= 0) {
      toast("Enter a payment amount greater than zero", "error");
      return;
    }
    const payCents = toMinor(pay);
    if (payCents > outstandingCents) {
      toast(
        `The payment is more than the ${money(fromMinor(outstandingCents), billCurrency(bill))} still owed`,
        "error",
      );
      return;
    }
    const cols = bill as unknown as BillCols;
    try {
      // The server links the payment to the bill and recomputes paid/outstanding/status from all its payments.
      await createBillPayment.mutateAsync({
        billSourceId: bill.sourceId,
        vendorSourceId: cols.vendorSourceId ?? null,
        amount: fromMinor(payCents).toFixed(2),
        currencyCode: billCurrency(bill),
        date: payDate,
        type: payMethod,
      });
    } catch (err) {
      toast(`Could not record payment: ${(err as Error).message}`, "error");
      return;
    }
    await qc.invalidateQueries({ queryKey: ["resources", "bills"] });
    toast(`Recorded ${money(fromMinor(payCents), billCurrency(bill))} payment on bill`, "success");
    setPayAmount("");
    setPayMethod("");
    setActiveBill(null);
  }

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "vendor",
      header: "Vendor / Bill Number",
      width: "28%",
      render: (b) => {
        const raw = parseRaw(b);
        return (
          <div>
            <div className="ui-cell-primary">{billVendorName(b)}</div>
            <div className="ui-cell-sub">
              {String(raw.bill_number ?? b.sourceNumber ?? b.sourceId)}
            </div>
          </div>
        );
      },
    },
    {
      key: "dates",
      header: "Issue Date / Due Date",
      width: "24%",
      render: (b) => {
        const raw = parseRaw(b);
        return (
          <div>
            <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
              {formatDate(String(raw.issue_date ?? b.issueDate ?? b.updatedAt ?? ""))}
            </div>
            <div className="ui-cell-sub">
              Due {formatDate(String(raw.due_date ?? b.dueDate ?? raw.issue_date ?? ""))}
            </div>
          </div>
        );
      },
    },
    {
      key: "category",
      header: "Category / Notes",
      width: "26%",
      render: (b) => {
        const raw = parseRaw(b);
        const cat = raw.category ? String(raw.category) : "";
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {cat ? <CategoryIcon category={cat} /> : null}
            <div>
              <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
                {cat || "—"}
              </div>
              {raw.notes ? <div className="ui-cell-sub">{String(raw.notes)}</div> : null}
            </div>
          </div>
        );
      },
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "22%",
      num: true,
      render: (b) => {
        const raw = parseRaw(b);
        const cur = billCurrency(b);
        return (
          <div style={{ textAlign: "right" }}>
            <div className="ui-cell-amount">
              {money(Number(b.amount ?? raw.amount ?? 0), cur)} {cur}
            </div>
            <div style={{ marginTop: 3 }}>
              <StatusBadge status={String(b.status ?? "unpaid")} />
            </div>
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Bills"
        actions={
          <>
            <Dropdown label="More Actions">
              <button type="button" onClick={() => navigate({ to: "/vendors" })}>
                Manage Vendors
              </button>
              <button
                type="button"
                onClick={() => {
                  exportCsv("bills", bills);
                  toast("Exported bills to CSV", "success");
                }}
              >
                Export Bills
              </button>
            </Dropdown>
            <Dropdown
              label={
                <>
                  <Plus size={15} /> New Bill
                </>
              }
            >
              <button type="button" onClick={() => setShowNewBillModal(true)}>
                Create Bill
              </button>
              <button type="button" onClick={() => setShowNewBillModal(true)}>
                Upload Bill
              </button>
            </Dropdown>
          </>
        }
      />

      {/* Top KPI Row ($0 overdue / $0 total outstanding + handwritten callout) */}
      <div
        className="card"
        style={{
          padding: "24px 32px",
          marginBottom: 18,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-around",
          position: "relative",
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 36,
            top: 16,
            color: "var(--accent)",
            fontFamily: "cursive, sans-serif",
            fontSize: 14,
            transform: "rotate(-4deg)",
          }}
        >
          Manage your unpaid Bills here ⤵
        </div>

        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(kpis.overdue, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "#64748b", marginTop: 2 }}>overdue</div>
        </div>

        <div style={{ width: 1, height: 48, background: "#e2e8f0" }} />

        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(kpis.outstanding, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "#64748b", marginTop: 2 }}>total outstanding</div>
        </div>
      </div>

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-bills-v2"
        headline="Organized Bills Make Running Your Business Easy"
        columns={[
          {
            title: "Tax Friendly Categories",
            description: "Create bills with multiple Categories and conquer tax time.",
            ctaLabel: "New Bill",
            onCtaClick: () => setShowNewBillModal(true),
            illustration: "expense-categories",
          },
          {
            title: "Vendors Made Easy",
            description: "Nurture your vendor relationships and keep them in the loop.",
            ctaLabel: "Manage Vendors",
            onCtaClick: () => navigate({ to: "/vendors" }),
            illustration: "client-magic",
          },
        ]}
      />

      {/* Bills Table */}
      <DataTable<GenericRow>
        title="All Bills"
        onQuickAdd={() => setShowNewBillModal(true)}
        rows={bills}
        columns={columns}
        rowKey={(b) => b.sourceId}
        onRowClick={(b) => {
          setActiveBill(b);
          // Default to what is still owed, not the bill total.
          const due = billOutstandingCents(b);
          setPayAmount(due > 0 ? fromMinor(due).toFixed(2) : "");
        }}
        selectable
        searchPlaceholder="Search bills"
        filterPredicate={(b, q) => {
          const raw = parseRaw(b);
          const hay =
            `${b.title ?? ""} ${billVendorName(b)} ${raw.bill_number ?? ""} ${raw.notes ?? ""}`.toLowerCase();
          return hay.includes(q.toLowerCase());
        }}
        advancedSearchContent={
          <div style={{ display: "flex", gap: 12, alignItems: "end" }}>
            <div className="field" style={{ width: 220 }}>
              <label>Bill Status</label>
              <select
                className="select"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">All Statuses</option>
                <option value="unpaid">Unpaid</option>
                <option value="partial">Partial</option>
                <option value="paid">Paid</option>
              </select>
            </div>
            <button type="button" className="btn" onClick={() => setStatusFilter("")}>
              Reset
            </button>
          </div>
        }
        onEditRow={(b) => {
          setActiveBill(b);
          const due = billOutstandingCents(b);
          setPayAmount(due > 0 ? fromMinor(due).toFixed(2) : "");
        }}
        onDeleteRow={async (b) => {
          const label = String(parseRaw(b).bill_number ?? b.title ?? "this bill");
          if (!window.confirm(`Delete ${label} and its recorded payments? This cannot be undone.`))
            return;
          try {
            await deleteBill.mutateAsync(b.sourceId);
            toast("Bill deleted", "success");
          } catch (err) {
            toast(`Could not delete bill: ${(err as Error).message}`, "error");
          }
        }}
        onBulkDelete={async (rows) => {
          if (
            !window.confirm(
              `Delete ${rows.length} bill(s) and their recorded payments? This cannot be undone.`,
            )
          )
            return;
          const results = await Promise.allSettled(
            rows.map((b) => deleteBill.mutateAsync(b.sourceId)),
          );
          const failed = results.filter((r) => r.status === "rejected").length;
          if (failed) toast(`Deleted ${rows.length - failed} bill(s); ${failed} failed`, "error");
          else toast(`Deleted ${rows.length} bill(s)`, "success");
        }}
        resourceLabel="Bills"
        showArchivedToggle
        emptyMessage="No bills found. Click '+ New Bill' to record a vendor bill."
      />

      {/* New Bill Modal */}
      {showNewBillModal && (
        <LocalModal
          title="New Bill"
          onClose={() => setShowNewBillModal(false)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setShowNewBillModal(false)}>
                Cancel
              </button>
              <button className="btn primary" onClick={handleCreateBill}>
                Save Bill
              </button>
            </>
          }
        >
          <div className="field" style={{ marginBottom: 12 }}>
            <label htmlFor="bill-scan-file">Upload a bill (PDF or photo)</label>
            <input
              id="bill-scan-file"
              type="file"
              accept={RECEIPT_ACCEPT}
              className="input"
              onChange={(e) => void pickBillFile(e.target.files?.[0] ?? null)}
            />
          </div>
          {billScanning ? (
            <div className="notice" role="status" style={{ marginBottom: 12 }}>
              Reading the bill…
            </div>
          ) : billScanNote ? (
            <div className="notice" role="status" style={{ marginBottom: 12 }}>
              {billScanNote}
            </div>
          ) : null}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="field">
              <label>Vendor *</label>
              <input
                className="input"
                list="bill-vendors-list"
                placeholder="Select or type vendor name..."
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
              />
              <datalist id="bill-vendors-list">
                {(vendorsQuery.data ?? []).map((v) => (
                  <option key={v.sourceId} value={String(v.title ?? v.sourceId)} />
                ))}
              </datalist>
            </div>
            <div className="field">
              <label>Bill Number</label>
              <input
                className="input"
                placeholder="Assigned automatically"
                value={billNumber}
                onChange={(e) => setBillNumber(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Issue Date</label>
              <input
                type="date"
                className="input"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Due Date</label>
              <input
                type="date"
                className="input"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Category</label>
              <input
                className="input"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 90px", gap: 8 }}>
              <div className="field">
                <label>Amount *</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Tax</label>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  value={taxAmount}
                  onChange={(e) => setTaxAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Tax name</label>
                <select
                  className="select"
                  value={billTaxName}
                  onChange={(e) => setBillTaxName(e.target.value)}
                  aria-label="Which tax"
                >
                  <option value="">From the rate</option>
                  {billTaxNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>Currency</label>
                <select
                  className="select"
                  value={currency || baseCurrency}
                  onChange={(e) => setCurrency(e.target.value)}
                >
                  {currencyOptions(currency, baseCurrency).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>Description / Line Item Notes</label>
              <textarea
                className="textarea"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
          </div>
        </LocalModal>
      )}

      {/* Bill Paper Preview & Record Payment Modal */}
      {activeBill && (
        <LocalModal
          title={`Bill ${String(parseRaw(activeBill).bill_number ?? activeBill.sourceId)}`}
          onClose={() => setActiveBill(null)}
          wide
          footer={
            <button className="btn" onClick={() => setActiveBill(null)}>
              Close
            </button>
          }
        >
          <div className="bill-detail-grid">
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <BillSummary bill={activeBill} vendorName={billVendorName(activeBill)} />
              <BillDocuments billSourceId={activeBill.sourceId} />
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <h4 style={{ margin: 0, fontSize: 15 }}>Record a Bill Payment</h4>
              <div className="field">
                <label>Payment Amount</label>
                <input
                  inputMode="decimal"
                  className="input"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Payment Date</label>
                <input
                  type="date"
                  className="input"
                  value={payDate}
                  onChange={(e) => setPayDate(e.target.value)}
                />
              </div>
              <div className="field">
                <label>Payment Method</label>
                <select
                  className="select"
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value)}
                >
                  <option value="">Select a method…</option>
                  <option>Bank Transfer</option>
                  <option>Credit Card</option>
                  <option>Check</option>
                  <option>Cash</option>
                </select>
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => handleRecordBillPayment(activeBill)}
              >
                <Check size={14} /> Record Payment
              </button>

              {(billPaymentsQuery.data ?? []).filter(
                (p) => billPaymentBillId(p) === activeBill.sourceId,
              ).length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: "#64748b", marginBottom: 6 }}>
                    PAYMENT HISTORY
                  </div>
                  {(billPaymentsQuery.data ?? [])
                    .filter((p) => billPaymentBillId(p) === activeBill.sourceId)
                    .map((p) => (
                      <div
                        key={p.sourceId}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          fontSize: 12.5,
                          padding: "4px 0",
                          borderBottom: "1px solid #f1f5f9",
                        }}
                      >
                        <span>{formatDate(String(parseRaw(p).date ?? p.updatedAt ?? ""))}</span>
                        <strong>{money(p.amount ?? 0, billCurrency(activeBill))}</strong>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </div>
        </LocalModal>
      )}
    </>
  );
}

/** A vendor bill at a glance: who it's from, its dates and what is paid and still owed. */
function BillSummary({ bill, vendorName }: { bill: GenericRow; vendorName: string }) {
  const raw = parseRaw(bill);
  const cur = billCurrency(bill);
  const cols = bill as unknown as BillCols;
  const total = Number(bill.amount ?? 0);
  const paid = Number(cols.paidAmount ?? raw.amount_paid ?? 0);
  const owed = fromMinor(billOutstandingCents(bill));
  const row = (label: string, value: string) => (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        gap: 12,
        padding: "6px 0",
        borderBottom: "1px solid #f1f5f9",
      }}
    >
      <span style={{ color: "#64748b" }}>{label}</span>
      <strong style={{ textAlign: "right" }}>{value}</strong>
    </div>
  );
  return (
    <div
      style={{
        border: "1px solid #e2e8f0",
        borderRadius: 8,
        padding: 18,
        background: "#fff",
        fontSize: 13.5,
      }}
    >
      <div style={{ fontSize: 12, fontWeight: 700, color: "#64748b", letterSpacing: "0.04em" }}>
        BILL FROM
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, color: "#0f172a", margin: "2px 0 14px" }}>
        {vendorName}
      </div>
      {row("Bill number", String(raw.bill_number ?? bill.sourceNumber ?? bill.sourceId))}
      {row("Issue date", formatDate(String(raw.issue_date ?? bill.issueDate ?? "")))}
      {row("Due date", formatDate(String(raw.due_date ?? bill.dueDate ?? "")))}
      {raw.category ? row("Category", String(raw.category)) : null}
      {row("Total", money(total, cur))}
      {row("Paid", money(paid, cur))}
      {row("Still owed", money(owed, cur))}
      {raw.notes ? (
        <p style={{ margin: "12px 0 0", color: "#475569", whiteSpace: "pre-wrap" }}>
          {String(raw.notes)}
        </p>
      ) : null}
    </div>
  );
}

// ─── 3. VENDORS PAGE (/vendors) ─────────────────────────────

export function VendorsPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const vendorsQuery = useResourceList<GenericRow>("billVendors");
  const billsQuery = useResourceList<GenericRow>("bills");
  const expensesQuery = useExpenses();
  const createVendor = useCreateResource("billVendors");
  const deleteVendor = useDeleteResource("billVendors");
  const today = useToday();
  const baseCurrency = useBaseCurrency();

  const [showNewVendorModal, setShowNewVendorModal] = useState(false);
  const [activeVendor, setActiveVendor] = useState<GenericRow | null>(null);

  // New Vendor fields
  const [vendorName, setVendorName] = useState("");
  const [contactFirst, setContactFirst] = useState("");
  const [contactLast, setContactLast] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [website, setWebsite] = useState("");
  const [currency, setCurrency] = useState("");

  const vendors = vendorsQuery.data ?? [];
  const vendorTotals = useMemo(
    () => billTotalsByCurrency(billsQuery.data ?? [], today),
    [billsQuery.data, today],
  );
  const vendorOutstanding = (v: GenericRow) =>
    billTotalsByCurrency(
      (billsQuery.data ?? []).filter((b) => billVendorMatches(b, v)),
      today,
    ).outstanding;

  async function handleCreateVendor() {
    if (!vendorName.trim()) {
      toast("Vendor name is required", "error");
      return;
    }
    await createVendor.mutateAsync({
      title: vendorName.trim(),
      vendor_name: vendorName.trim(),
      primary_contact_first_name: contactFirst.trim(),
      primary_contact_last_name: contactLast.trim(),
      primary_contact_email: email.trim(),
      phone: phone.trim(),
      account_number: accountNumber.trim(),
      website: website.trim(),
      currencyCode: currency || baseCurrency,
      status: "active",
    });
    toast(`Created vendor ${vendorName}`, "success");
    setVendorName("");
    setContactFirst("");
    setContactLast("");
    setEmail("");
    setPhone("");
    setAccountNumber("");
    setWebsite("");
    setShowNewVendorModal(false);
  }

  const columns: ListColumn<GenericRow>[] = [
    {
      key: "name",
      header: "Vendor / Contact",
      width: "28%",
      render: (v) => {
        const raw = parseRaw(v);
        const contact = [raw.primary_contact_first_name, raw.primary_contact_last_name]
          .filter(Boolean)
          .join(" ");
        return (
          <div>
            <div className="ui-cell-primary">{String(v.title ?? raw.vendor_name ?? "—")}</div>
            {contact ? <div className="ui-cell-sub">{contact}</div> : null}
          </div>
        );
      },
    },
    {
      key: "account",
      header: "Account Number",
      width: "18%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.account_number || "—")}</span>;
      },
    },
    {
      key: "email",
      header: "Email",
      width: "22%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.primary_contact_email || "—")}</span>;
      },
    },
    {
      key: "phone",
      header: "Phone",
      width: "14%",
      render: (v) => {
        const raw = parseRaw(v);
        return <span className="ui-cell-sub">{String(raw.phone || "—")}</span>;
      },
    },
    {
      key: "outstanding",
      header: "Total Outstanding",
      width: "18%",
      num: true,
      render: (v) => (
        <div className="ui-cell-amount">
          {formatCurrencyTotals(vendorOutstanding(v), v.currencyCode || baseCurrency)}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Vendors"
        actions={
          <>
            <Dropdown label="More Actions">
              <button
                type="button"
                onClick={() => {
                  exportCsv("vendors", vendors);
                  toast("Exported vendors", "success");
                }}
              >
                Export Vendors
              </button>
            </Dropdown>
            <button
              type="button"
              className="btn primary"
              style={{ background: "#22a722", borderColor: "#1d921d" }}
              onClick={() => setShowNewVendorModal(true)}
            >
              New Vendor
            </button>
          </>
        }
      />

      {/* Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-vendors-v2"
        headline="Manage Key Relationships With Vendors"
        columns={[
          {
            title: "It All Starts with Vendors",
            description: "Get yourself up and running with vendors.",
            ctaLabel: "New Vendor",
            onCtaClick: () => setShowNewVendorModal(true),
            illustration: "client-magic",
          },
          {
            title: "Outstanding Amounts",
            description: "Keep track of how much you owe in outstanding bills to vendors.",
            ctaLabel: "View Bills",
            onCtaClick: () => navigate({ to: "/bills" }),
            illustration: "client-revenue",
          },
          {
            title: "Everything in One Place",
            description: "See each vendor's bills and payments together on one list.",
            illustration: "client-import",
          },
        ]}
      />

      {/* KPI Summary Bar ($0 overdue / $0 total outstanding) */}
      <div
        className="card"
        style={{
          padding: "22px 32px",
          marginBottom: 18,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-around",
          position: "relative",
        }}
      >
        <div
          style={{
            position: "absolute",
            left: 36,
            top: 14,
            color: "var(--accent)",
            fontFamily: "cursive, sans-serif",
            fontSize: 14,
            transform: "rotate(-4deg)",
          }}
        >
          Keep track of your Vendors here ⤵
        </div>
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(vendorTotals.overdue, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "#64748b" }}>overdue</div>
        </div>
        <div style={{ width: 1, height: 48, background: "#e2e8f0" }} />
        <div style={{ textAlign: "center" }}>
          <div style={{ fontSize: 34, fontWeight: 700, color: "var(--accent)" }}>
            {formatCurrencyTotals(vendorTotals.outstanding, baseCurrency)}
          </div>
          <div style={{ fontSize: 13, color: "#64748b" }}>total outstanding</div>
        </div>
      </div>

      {/* Vendors Table */}
      <DataTable<GenericRow>
        title="All Vendors"
        onQuickAdd={() => setShowNewVendorModal(true)}
        rows={vendors}
        columns={columns}
        rowKey={(v) => v.sourceId}
        onRowClick={(v) => setActiveVendor(v)}
        selectable
        searchPlaceholder="Search"
        filterPredicate={(v, q) => {
          const raw = parseRaw(v);
          return `${v.title ?? ""} ${raw.primary_contact_email ?? ""} ${raw.account_number ?? ""}`
            .toLowerCase()
            .includes(q.toLowerCase());
        }}
        onEditRow={(v) => setActiveVendor(v)}
        onDeleteRow={async (v) => {
          if (
            !window.confirm(
              `Delete vendor ${String(v.title ?? "")}? Existing bills keep their vendor name.`,
            )
          )
            return;
          try {
            await deleteVendor.mutateAsync(v.sourceId);
            toast("Vendor deleted", "success");
          } catch (err) {
            toast(`Could not delete vendor: ${(err as Error).message}`, "error");
          }
        }}
        onBulkDelete={async (rows) => {
          if (!window.confirm(`Delete ${rows.length} vendor(s)? This cannot be undone.`)) return;
          const results = await Promise.allSettled(
            rows.map((v) => deleteVendor.mutateAsync(v.sourceId)),
          );
          const failed = results.filter((r) => r.status === "rejected").length;
          if (failed) toast(`Deleted ${rows.length - failed} vendor(s); ${failed} failed`, "error");
          else toast(`Deleted ${rows.length} vendor(s)`, "success");
        }}
        resourceLabel="Vendors"
        showArchivedToggle
        emptyMessage="No vendors yet. Click '+ New Vendor' to add your first vendor."
      />

      {/* New Vendor Modal */}
      {showNewVendorModal && (
        <LocalModal
          title="New Vendor"
          onClose={() => setShowNewVendorModal(false)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => setShowNewVendorModal(false)}>
                Cancel
              </button>
              <button className="btn primary" onClick={handleCreateVendor}>
                Save Vendor
              </button>
            </>
          }
        >
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>Vendor Name *</label>
              <input
                className="input"
                placeholder="e.g. Acme Supplies"
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Contact First Name</label>
              <input
                className="input"
                value={contactFirst}
                onChange={(e) => setContactFirst(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Contact Last Name</label>
              <input
                className="input"
                value={contactLast}
                onChange={(e) => setContactLast(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Email</label>
              <input
                type="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Phone Number</label>
              <input className="input" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
            <div className="field">
              <label>Account Number</label>
              <input
                className="input"
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Website</label>
              <input
                className="input"
                placeholder="https://"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>
          </div>
        </LocalModal>
      )}

      {/* Vendor Detail Modal showing Linked Bills & Expenses */}
      {activeVendor && (
        <LocalModal
          title={`Vendor: ${String(activeVendor.title ?? "Vendor")}`}
          onClose={() => setActiveVendor(null)}
          wide
          footer={
            <button className="btn primary" onClick={() => setActiveVendor(null)}>
              Done
            </button>
          }
        >
          {(() => {
            const vName = String(activeVendor.title ?? "").toLowerCase();
            const matchingExpenses = (expensesQuery.data ?? []).filter((e) =>
              String(e.vendor ?? "")
                .toLowerCase()
                .includes(vName),
            );
            const matchingBills = (billsQuery.data ?? []).filter((b) =>
              String(b.title ?? "")
                .toLowerCase()
                .includes(vName),
            );
            return (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, 1fr)",
                    gap: 12,
                    background: "#f8fafc",
                    padding: 12,
                    borderRadius: 6,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>Email</div>
                    <strong>{String(parseRaw(activeVendor).primary_contact_email || "—")}</strong>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>Account #</div>
                    <strong>{String(parseRaw(activeVendor).account_number || "—")}</strong>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "#64748b" }}>Linked Expenses</div>
                    <strong>{matchingExpenses.length} expenses</strong>
                  </div>
                </div>

                <div>
                  <h4 style={{ margin: "0 0 8px", fontSize: 14 }}>
                    Bills ({matchingBills.length}) & Expenses ({matchingExpenses.length})
                  </h4>
                  <div style={{ maxHeight: 280, overflowY: "auto" }}>
                    {matchingExpenses.map((e) => (
                      <div
                        key={expId(e)}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          padding: "8px 0",
                          borderBottom: "1px solid #f1f5f9",
                          fontSize: 13,
                        }}
                      >
                        <span>
                          {formatDate(e.date)} · {e.vendor} ({e.category_name || "Expense"})
                        </span>
                        <strong>
                          {money(e.amount, expCurrency(e))} {expCurrency(e)}
                        </strong>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })()}
        </LocalModal>
      )}
    </>
  );
}

// ─── 4. UPLOADS / DOCUMENTS PAGE (/uploads) ───────────────

export function UploadsPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const filesQuery = useDownloadedFiles();
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");

  const [mediaFilter, setMediaFilter] = useState("");
  const [viewMode, setViewMode] = useState<"table" | "grid">("table");
  const [previewFile, setPreviewFile] = useState<FileRow | null>(null);
  const [expenseModalFile, setExpenseModalFile] = useState<FileRow | null>(null);
  const [uploading, setUploading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allFiles: FileRow[] = filesQuery.data ?? [];

  async function handleDeleteFile(f: FileRow) {
    const linked = allFiles.some((x) => x.source_id === f.source_id && x.entity_source_id);
    const name = f.original_filename || f.source_id;
    const question = linked
      ? `Delete "${name}"? It is attached to a record and will be removed from it too.`
      : `Delete "${name}"?`;
    if (!window.confirm(question)) return;
    try {
      await apiSend(`/api/files/${encodeURIComponent(f.source_id)}`, "DELETE");
      if (previewFile?.source_id === f.source_id) setPreviewFile(null);
      await qc.invalidateQueries({ queryKey: ["files"] });
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["expense-detail"] });
      toast(`Deleted ${name}`, "success");
    } catch (err) {
      toast(`Could not delete ${name}: ${(err as Error).message}`, "error");
    }
  }

  const filteredFiles = useMemo(() => {
    return allFiles.filter((f: FileRow) => {
      const mime = String(f.media_type ?? "").toLowerCase();
      if (mediaFilter === "pdf" && !mime.includes("pdf")) return false;
      if (mediaFilter === "image" && !mime.includes("image")) return false;
      return true;
    });
  }, [allFiles, mediaFilter]);

  const categoryOptions = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    for (const c of categoriesQuery.data ?? []) {
      const name = String(c.title ?? "");
      if (name && c.sourceId) list.push({ id: String(c.sourceId), name });
    }
    return list;
  }, [categoriesQuery.data]);

  // Documents not yet linked to an expense/bill (server state, survives reloads).
  const unlinkedFiles = useMemo(() => {
    const linked = new Set(allFiles.filter((f) => f.entity_source_id).map((f) => f.source_id));
    const seen = new Set<string>();
    return allFiles.filter((f) => {
      if (linked.has(f.source_id) || seen.has(f.source_id)) return false;
      seen.add(f.source_id);
      return true;
    });
  }, [allFiles]);

  async function handleUploadFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    let ok = 0;
    const failures: string[] = [];
    for (const f of Array.from(fileList)) {
      try {
        await uploadFile(f);
        ok++;
      } catch (err) {
        failures.push(`${f.name}: ${(err as Error).message}`);
      }
    }
    setUploading(false);
    await qc.invalidateQueries({ queryKey: ["files"] });
    if (failures.length > 0) {
      toast(`Uploaded ${ok} of ${ok + failures.length}. Failed: ${failures.join("; ")}`, "error");
    } else {
      toast(`Uploaded ${ok} document(s)`, "success");
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const fileColumns: ListColumn<FileRow>[] = [
    {
      key: "filename",
      header: "Document / Filename",
      width: "34%",
      render: (f) => {
        const mime = String(f.media_type ?? "").toLowerCase();
        const isPdf = mime.includes("pdf");
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                background: isPdf ? "#fee2e2" : "#e0f2fe",
                color: isPdf ? "#dc2626" : "#0284c7",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              {isPdf ? <FileText size={16} /> : <ImageIcon size={16} />}
            </div>
            <div style={{ minWidth: 0 }}>
              <div
                className="ui-cell-primary"
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: 320,
                }}
              >
                {f.original_filename || f.source_id}
              </div>
              <div className="ui-cell-sub">{f.source_id}</div>
            </div>
          </div>
        );
      },
    },
    {
      key: "type",
      header: "Format",
      width: "12%",
      render: (f) => {
        const mime = String(f.media_type ?? "").toUpperCase();
        const badge = mime.includes("PDF")
          ? "PDF"
          : mime.includes("PNG")
            ? "PNG"
            : mime.includes("JPEG") || mime.includes("JPG")
              ? "JPEG"
              : mime || "FILE";
        return (
          <span
            style={{
              display: "inline-block",
              padding: "2px 8px",
              borderRadius: 4,
              fontSize: 11,
              fontWeight: 700,
              background: badge === "PDF" ? "#fef2f2" : "#f0f9ff",
              color: badge === "PDF" ? "#b91c1c" : "#0369a1",
              border: `1px solid ${badge === "PDF" ? "#fecaca" : "#bae6fd"}`,
            }}
          >
            {badge}
          </span>
        );
      },
    },
    {
      key: "entity",
      header: "Linked Expense / Entity",
      width: "20%",
      render: (f) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {f.entity_type ? `${f.entity_type} #${f.entity_source_id ?? ""}` : "Expense Attachment"}
          </div>
          <div className="ui-cell-sub">{f.relation || "receipt"}</div>
        </div>
      ),
    },
    {
      key: "size",
      header: "Size / Integrity",
      width: "18%",
      render: (f) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {formatBytes(f.byte_length)}
          </div>
          <div
            className="ui-cell-sub"
            style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#15803d" }}
          >
            <CheckCircle2 size={12} />{" "}
            {f.storage_status === "downloaded" ? "Verified Local" : "Stored"}
          </div>
        </div>
      ),
    },
    {
      key: "actions",
      header: "Quick Actions",
      width: "16%",
      num: true,
      render: (f) => (
        <div
          style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}
          onClick={(ev) => ev.stopPropagation()}
        >
          <button type="button" className="btn sm" onClick={() => setPreviewFile(f)}>
            <Eye size={13} /> Preview
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => setExpenseModalFile(f)}
            title="New Expense from Receipt"
          >
            <Plus size={13} /> Expense
          </button>
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Documents"
        actions={
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={RECEIPT_ACCEPT}
              style={{ display: "none" }}
              onChange={(e) => handleUploadFiles(e.target.files)}
            />
            <button
              type="button"
              className="btn primary"
              style={{ background: "#22a722", borderColor: "#1d921d" }}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} /> Upload Documents
            </button>
          </>
        }
      />

      {/* 3-Step Onboarding Banner */}
      <OnboardingBanner
        storageKey="fb-onboard-documents-v2"
        headline="Accounting Documents Made Simple"
        columns={[
          {
            title: "Upload Documents",
            description: "Upload receipts and bills (PDF, JPEG, PNG) to keep them with your books.",
            ctaLabel: "Upload now",
            onCtaClick: () => fileInputRef.current?.click(),
            illustration: "expense-receipt",
          },
          {
            title: "Review the Details",
            description: "Turn each uploaded document into an expense with its receipt attached.",
            ctaLabel: "Upload now",
            onCtaClick: () => fileInputRef.current?.click(),
            illustration: "expense-categories",
          },
          {
            title: "Keep a digital copy",
            description: "Stay organized and store a copy of your receipts for tax.",
            ctaLabel: "Upload now",
            onCtaClick: () => fileInputRef.current?.click(),
            illustration: "expense-bank",
          },
        ]}
      />

      {/* Documents to Review Section */}
      <section className="card" style={{ marginBottom: 22 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "#0f172a" }}>
            Documents to Review
          </h2>
          <button type="button" className="btn sm" onClick={() => fileInputRef.current?.click()}>
            <Plus size={14} /> Upload Document
          </button>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="ui-table">
            <thead>
              <tr>
                <th>Document</th>
                <th>Type</th>
                <th>Uploaded</th>
                <th style={{ textAlign: "right" }}>Size</th>
                <th style={{ width: 160 }} />
              </tr>
            </thead>
            <tbody>
              {unlinkedFiles.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    style={{ textAlign: "center", padding: "28px 16px", color: "#64748b" }}
                  >
                    {uploading
                      ? "Uploading…"
                      : allFiles.length === 0
                        ? "No documents yet. Upload a receipt or bill to get started."
                        : "Nothing to review: every document is attached to an expense or bill."}
                  </td>
                </tr>
              ) : (
                unlinkedFiles.map((f) => {
                  const mime = String(f.media_type ?? "").toLowerCase();
                  return (
                    <tr key={f.source_id}>
                      <td className="ui-cell-primary">
                        <button
                          type="button"
                          style={{
                            border: 0,
                            background: "transparent",
                            padding: 0,
                            cursor: "pointer",
                            color: "inherit",
                            fontWeight: 600,
                          }}
                          onClick={() => setPreviewFile(f)}
                        >
                          {f.original_filename || f.source_id}
                        </button>
                      </td>
                      <td>
                        {mime.includes("pdf")
                          ? "PDF"
                          : mime.startsWith("image/")
                            ? "Image"
                            : mime || "—"}
                      </td>
                      <td>{f.downloaded_at ? formatDate(f.downloaded_at) : "—"}</td>
                      <td style={{ textAlign: "right" }} className="ui-cell-sub">
                        {formatBytes(f.byte_length)}
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => setExpenseModalFile(f)}
                        >
                          <Receipt size={13} /> Create Expense
                        </button>{" "}
                        <button
                          type="button"
                          className="btn sm ghost"
                          aria-label={`Delete ${f.original_filename || f.source_id}`}
                          title="Delete"
                          onClick={() => handleDeleteFile(f)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* All uploaded / imported documents */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "" ? "primary" : ""}`}
            onClick={() => setMediaFilter("")}
          >
            All Files ({allFiles.length.toLocaleString()})
          </button>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "pdf" ? "primary" : ""}`}
            onClick={() => setMediaFilter("pdf")}
          >
            PDFs
          </button>
          <button
            type="button"
            className={`btn sm ${mediaFilter === "image" ? "primary" : ""}`}
            onClick={() => setMediaFilter("image")}
          >
            Images (JPEG / PNG)
          </button>
        </div>

        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            className={`btn sm ${viewMode === "table" ? "primary" : ""}`}
            onClick={() => setViewMode("table")}
          >
            Table View
          </button>
          <button
            type="button"
            className={`btn sm ${viewMode === "grid" ? "primary" : ""}`}
            onClick={() => setViewMode("grid")}
          >
            Visual Grid
          </button>
        </div>
      </div>

      {viewMode === "table" ? (
        <DataTable<FileRow>
          title={`All Reviewed & Downloaded Documents (${filteredFiles.length.toLocaleString()})`}
          rows={filteredFiles}
          columns={fileColumns}
          rowKey={(f) => f.source_id}
          onRowClick={(f) => setPreviewFile(f)}
          searchPlaceholder="Search documents…"
          filterPredicate={(f, q) => {
            const name = String(f.original_filename ?? f.source_id ?? "").toLowerCase();
            return (
              name.includes(q.toLowerCase()) ||
              String(f.entity_source_id ?? "")
                .toLowerCase()
                .includes(q.toLowerCase())
            );
          }}
          pageSizeDefault={30}
          loading={filesQuery.isLoading}
          emptyMessage="No files match your search."
        />
      ) : (
        <div className="card" style={{ padding: 20 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
              gap: 16,
            }}
          >
            {filteredFiles.map((f: FileRow) => {
              const mime = String(f.media_type ?? "").toLowerCase();
              const isImg = mime.includes("image");
              const url = `/api/files/${encodeURIComponent(f.source_id)}/content`;
              return (
                <div
                  key={f.source_id}
                  onClick={() => setPreviewFile(f)}
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: 8,
                    overflow: "hidden",
                    cursor: "pointer",
                    background: "#ffffff",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  <div
                    style={{
                      height: 150,
                      background: "#f1f5f9",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      overflow: "hidden",
                    }}
                  >
                    {isImg ? (
                      <img
                        src={url}
                        alt={f.original_filename ?? f.source_id}
                        loading="lazy"
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />
                    ) : (
                      <div style={{ textAlign: "center", color: "#dc2626" }}>
                        <FileText size={38} />
                        <div style={{ fontSize: 11, fontWeight: 700, marginTop: 4 }}>
                          PDF DOCUMENT
                        </div>
                      </div>
                    )}
                  </div>
                  <div style={{ padding: 10 }}>
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 600,
                        color: "#0f172a",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {f.original_filename || f.source_id}
                    </div>
                    <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 2 }}>
                      {formatBytes(f.byte_length)} · {f.entity_type || "receipt"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Live Document Binary Preview Modal */}
      {previewFile && (
        <LocalModal
          title={previewFile.original_filename || previewFile.source_id}
          onClose={() => setPreviewFile(null)}
          wide
          footer={
            <>
              <button
                type="button"
                className="btn danger"
                onClick={() => handleDeleteFile(previewFile)}
              >
                <Trash2 size={14} /> Delete
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const target = previewFile;
                  setPreviewFile(null);
                  setExpenseModalFile(target);
                }}
              >
                <Plus size={14} /> New Expense from Receipt
              </button>
              <a
                href={`/api/files/${encodeURIComponent(previewFile.source_id)}/content`}
                download={previewFile.original_filename || previewFile.source_id}
                className="btn primary"
                style={{ textDecoration: "none" }}
              >
                <Download size={14} /> Download ({formatBytes(previewFile.byte_length)})
              </a>
            </>
          }
        >
          <div
            style={{
              marginBottom: 10,
              display: "flex",
              justifyContent: "space-between",
              fontSize: 12.5,
              color: "#64748b",
            }}
          >
            <span>
              Source ID: <code>{previewFile.source_id}</code> · Media Type:{" "}
              <strong>{previewFile.media_type}</strong>
            </span>
            {previewFile.sha256 && (
              <span style={{ fontFamily: "monospace" }}>
                SHA-256: {previewFile.sha256.slice(0, 20)}…
              </span>
            )}
          </div>
          <div
            style={{
              height: "68vh",
              background: "#0f172a",
              borderRadius: 8,
              overflow: "auto",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {String(previewFile.media_type ?? "")
              .toLowerCase()
              .includes("pdf") ? (
              <SafePdfFrame
                src={`/api/files/${encodeURIComponent(previewFile.source_id)}/content`}
                title={previewFile.original_filename ?? "PDF Preview"}
                style={{ width: "100%", height: "100%", border: "none", background: "#fff" }}
              />
            ) : (
              <img
                src={`/api/files/${encodeURIComponent(previewFile.source_id)}/content`}
                alt={previewFile.original_filename ?? "Receipt Preview"}
                style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }}
              />
            )}
          </div>
        </LocalModal>
      )}

      {/* Create Expense from Selected File Modal */}
      {expenseModalFile && (
        <UploadReceiptToExpenseModal
          categoryOptions={categoryOptions}
          initialFile={{
            name: expenseModalFile.original_filename || expenseModalFile.source_id,
            sourceId: expenseModalFile.source_id,
            mediaType: expenseModalFile.media_type ?? undefined,
          }}
          onClose={() => setExpenseModalFile(null)}
          onCreated={async () => {
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            setExpenseModalFile(null);
          }}
        />
      )}
    </>
  );
}

/** Drops `?receipt=1` from the address once Upload Receipt is closed, so a reload doesn't reopen it. */
function clearReceiptParam() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("receipt")) return;
  url.searchParams.delete("receipt");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}
