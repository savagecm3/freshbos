// Bank Connections page (/banking): data-driven list of bank accounts, statement import and bank feeds.
import { useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  Landmark,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Upload,
} from "lucide-react";
import { apiGet, useCreateResource, useResourceList, useUpdateResource } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { PageHeader, StatusBadge } from "../../components/ui";
import { Field, Modal, TextField } from "../../components/form-bits";
import { Select, Toggle } from "../../components/inputs";
import type { Option } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { formatDate, money } from "../../lib/format";
import { useBusinessProfile } from "../../lib/business";
import { readFileText } from "../../lib/csv";
import { useSession } from "../../lib/session";
import { APP_NAME } from "../../../shared/app-info";
import { currencyOptions } from "../settings/options";

type Row = GenericRow & Record<string, unknown>;

export type BankConnection = {
  sourceId: string;
  institutionName: string;
  accountName: string;
  accountMask: string;
  accountType: string;
  currencyCode: string;
  balance: number | null;
  status: string;
  provider: string;
  lastSyncedAt: string | null;
};

type BankTx = {
  sourceId: string;
  connectionSourceId: string;
  date: string;
  description: string;
  merchant: string;
  /** Positive = money out (charge), negative = money in (credit/deposit). */
  amount: number;
  currencyCode: string;
  categoryName: string;
  matchedExpenseSourceId: string | null;
  status: string;
};

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** POST JSON and surface the server's `error` message on failure. */
async function postJson<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false) {
    throw new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

/** Placeholder masks that older code wrote when no real mask was known. */
const isRealMask = (mask: string) => Boolean(mask) && mask !== "0000";

function toConnection(row: Row): BankConnection {
  const raw = (row.rawJson ?? {}) as Record<string, unknown>;
  const balanceRaw = row.balance ?? raw.balance;
  return {
    sourceId: str(row.sourceId),
    institutionName: str(row.institutionName ?? raw.institution_name) || "Bank account",
    accountName: str(row.accountName ?? raw.account_name),
    accountMask: str(row.accountMask ?? raw.account_mask),
    accountType: str(row.accountType ?? raw.account_type),
    currencyCode: str(row.currencyCode ?? raw.currency_code),
    balance:
      balanceRaw === null || balanceRaw === undefined || balanceRaw === "" ? null : num(balanceRaw),
    status: str(row.status ?? raw.status) || "unknown",
    provider: str(raw.provider) || "manual",
    lastSyncedAt: str(row.lastSyncedAt ?? raw.last_synced_at) || null,
  };
}

function toTx(row: Row): BankTx {
  const raw = (row.rawJson ?? {}) as Record<string, unknown>;
  return {
    sourceId: str(row.sourceId),
    connectionSourceId: str(row.bankConnectionSourceId ?? raw.bank_connection_source_id),
    date: str(row.date ?? raw.date),
    description: str(row.description ?? raw.description),
    merchant: str(row.merchant ?? raw.merchant) || str(row.description ?? raw.description),
    amount: num(row.amount ?? raw.amount),
    currencyCode: str(row.currencyCode ?? raw.currency_code),
    categoryName: str(raw.predictedCategoryName ?? raw.categoryName ?? raw.category_name),
    matchedExpenseSourceId:
      str(row.matchedExpenseSourceId ?? raw.matched_expense_source_id) || null,
    status: str(row.status ?? raw.status),
  };
}

const canSync = (c: BankConnection) => c.provider === "plaid" || c.provider === "simplefin";

/**
 * Live bank feeds (SimpleFIN, Plaid, syncing) are limited to owners and admins on the server
 * (role level 80, ROLE_DEFINITIONS.admin). Other roles can still add manual accounts and import statements.
 */
const ADMIN_ROLE_LEVEL = 80;
function useCanManageBankFeeds(): boolean {
  const { state } = useSession();
  return (state?.permissions.level ?? 0) >= ADMIN_ROLE_LEVEL;
}

const statusLabel = (status: string) => {
  const s = status.toLowerCase();
  if (s === "manual") return "Manual";
  if (s === "connected" || s === "active") return "Connected";
  if (s === "error" || s === "failed") return "Error";
  if (s === "disconnected") return "Disconnected";
  return status.charAt(0).toUpperCase() + status.slice(1);
};

// ============================================================================
// Page
// ============================================================================

export function BankingPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const bankTxQuery = useResourceList<Row>("bankTransactions");
  const bankConnQuery = useResourceList<Row>("bankConnections");
  const createBankConn = useCreateResource("bankConnections");

  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [importFor, setImportFor] = useState<string | null | undefined>(undefined);
  const [showConnectModal, setShowConnectModal] = useState(false);

  const connections = useMemo(
    () => (bankConnQuery.data ?? []).map(toConnection),
    [bankConnQuery.data],
  );
  const txByConnection = useMemo(() => {
    const map = new Map<string, BankTx[]>();
    for (const row of bankTxQuery.data ?? []) {
      const tx = toTx(row);
      const list = map.get(tx.connectionSourceId) ?? [];
      list.push(tx);
      map.set(tx.connectionSourceId, list);
    }
    for (const list of map.values())
      list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return map;
  }, [bankTxQuery.data]);

  const invalidateBankingQueries = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["resources", "bankConnections"] }),
      qc.invalidateQueries({ queryKey: ["resources", "bankTransactions"] }),
      qc.invalidateQueries({ queryKey: ["expenses"] }),
      qc.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);
  };

  const handleSync = async (conn: BankConnection) => {
    setSyncingId(conn.sourceId);
    try {
      const raw = await postJson<Record<string, unknown>>(
        `/api/banking/connections/${encodeURIComponent(conn.sourceId)}/sync`,
        {},
      );
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      const newTransactions = num(res.newTransactions ?? res.imported ?? res.newCount ?? 0);
      await invalidateBankingQueries();
      toast(`Synced ${conn.institutionName}: ${newTransactions} new transaction(s)`, "success");
    } catch (err) {
      toast(`Sync failed: ${errMsg(err)}`, "error");
    } finally {
      setSyncingId(null);
    }
  };

  const loading = bankConnQuery.isLoading || bankTxQuery.isLoading;
  const loadError = bankConnQuery.isError || bankTxQuery.isError;

  return (
    <>
      <PageHeader
        title="Bank Connections"
        description={`Bring bank and card transactions into ${APP_NAME} by importing statements or connecting a bank feed.`}
        actions={
          <>
            <Link to="/banking/reconcile" className="btn">
              <Scale size={15} /> Reconcile
            </Link>
            <button type="button" className="btn" onClick={() => setImportFor(null)}>
              <Upload size={15} /> Import Statement
            </button>
            <button type="button" className="btn primary" onClick={() => setShowConnectModal(true)}>
              <Plus size={15} /> Add Bank Account
            </button>
          </>
        }
      />

      {loadError ? (
        <div className="card pad" style={{ marginBottom: 16, color: "#b91c1c" }}>
          Couldn't load bank connections.{" "}
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              bankConnQuery.refetch();
              bankTxQuery.refetch();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="card pad muted">Loading bank accounts…</div>
      ) : connections.length === 0 && !loadError ? (
        <section className="card pad" style={{ textAlign: "center", padding: "40px 24px" }}>
          <Landmark size={36} color="#94a3b8" />
          <h2 style={{ margin: "12px 0 6px", fontSize: 18, color: "var(--ui-navy)" }}>
            No bank accounts connected
          </h2>
          <p className="muted" style={{ margin: "0 auto 16px", maxWidth: 480, fontSize: 13.5 }}>
            Add a manual account and import an OFX, QFX or CSV statement, or connect a bank feed
            through SimpleFIN or Plaid.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 8 }}>
            <button type="button" className="btn" onClick={() => setImportFor(null)}>
              <Upload size={15} /> Import a statement
            </button>
            <button type="button" className="btn primary" onClick={() => setShowConnectModal(true)}>
              <Plus size={15} /> Add bank account
            </button>
          </div>
        </section>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {connections.map((conn) => (
            <ConnectionCard
              key={conn.sourceId}
              conn={conn}
              transactions={txByConnection.get(conn.sourceId) ?? []}
              syncing={syncingId === conn.sourceId}
              onSync={() => handleSync(conn)}
              onImport={() => setImportFor(conn.sourceId)}
              onChanged={invalidateBankingQueries}
            />
          ))}
        </div>
      )}

      {importFor !== undefined && (
        <ImportBankStatementModal
          connections={connections}
          initialConnectionId={importFor}
          onClose={() => setImportFor(undefined)}
          createBankConn={(body) => createBankConn.mutateAsync(body)}
          onImported={async (message) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setImportFor(undefined);
          }}
        />
      )}

      {showConnectModal && (
        <ConnectBankModal
          onClose={() => setShowConnectModal(false)}
          createBankConn={(body) => createBankConn.mutateAsync(body)}
          onConnected={async (message) => {
            await invalidateBankingQueries();
            toast(message, "success");
            setShowConnectModal(false);
          }}
        />
      )}
    </>
  );
}

// ============================================================================
// One card per bank connection, with its own transactions
// ============================================================================

function ConnectionCard({
  conn,
  transactions,
  syncing,
  onSync,
  onImport,
  onChanged,
}: {
  conn: BankConnection;
  transactions: BankTx[];
  syncing: boolean;
  onSync: () => void;
  onImport: () => void;
  onChanged: () => Promise<void>;
}) {
  const canManageFeeds = useCanManageBankFeeds();
  const toast = useToast();
  const createExpense = useCreateResource("expenses");
  const updateBankTx = useUpdateResource("bankTransactions");
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [convertingId, setConvertingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return transactions;
    return transactions.filter(
      (t) =>
        t.merchant.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.categoryName.toLowerCase().includes(q) ||
        t.date.includes(q) ||
        String(t.amount).includes(q),
    );
  }, [transactions, search]);

  const pageSize = 25;
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, pageCount);
  const visible = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);
  const currency = conn.currencyCode || undefined;

  const handleConvert = async (tx: BankTx) => {
    setConvertingId(tx.sourceId);
    try {
      const created = await createExpense.mutateAsync({
        vendor: tx.merchant,
        notes: tx.description,
        amount: tx.amount.toFixed(2),
        currencyCode: tx.currencyCode || conn.currencyCode || undefined,
        date: tx.date,
        bankName: conn.institutionName,
        accountName: conn.accountName,
        transactionSourceId: tx.sourceId,
      });
      const newExpId = str((created?.data as Record<string, unknown> | undefined)?.sourceId);
      if (newExpId) {
        await updateBankTx.mutateAsync({
          sourceId: tx.sourceId,
          body: { matchedExpenseSourceId: newExpId, status: "imported" },
        });
      }
      await onChanged();
      toast(
        `Created an expense for "${tx.merchant}" (${money(tx.amount, tx.currencyCode || currency)})`,
        "success",
      );
    } catch (err) {
      toast(`Couldn't create expense: ${errMsg(err)}`, "error");
    } finally {
      setConvertingId(null);
    }
  };

  const initials = conn.institutionName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");

  return (
    <section className="card" style={{ overflow: "hidden" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "18px 24px",
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 16 }}>
          <div
            aria-hidden="true"
            style={{
              width: 44,
              height: 44,
              borderRadius: 8,
              background: "#e2e8f0",
              color: "#334155",
              display: "grid",
              placeItems: "center",
              fontWeight: 800,
              fontSize: 14,
              flex: "none",
            }}
          >
            {initials || <Landmark size={18} />}
          </div>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontWeight: 700, fontSize: 16, color: "var(--ui-navy)" }}>
                {conn.institutionName}
              </span>
              <StatusBadge status={statusLabel(conn.status)} />
              <span className="muted" style={{ fontSize: 13 }}>
                {[
                  conn.accountName,
                  isRealMask(conn.accountMask) ? `•••• ${conn.accountMask}` : "",
                  conn.accountType ? conn.accountType.replaceAll("_", " ") : "",
                  conn.currencyCode,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
              {conn.lastSyncedAt ? `Last updated ${formatDate(conn.lastSyncedAt)}` : "Never synced"}
              {conn.balance !== null ? ` · Balance ${money(conn.balance, currency)}` : ""}
              {` · ${transactions.length} transaction${transactions.length === 1 ? "" : "s"}`}
            </div>
            {transactions.length > 0 ? (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                aria-expanded={expanded}
                style={{
                  marginTop: 8,
                  border: 0,
                  background: "transparent",
                  padding: 0,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  color: "var(--ui-navy)",
                  fontWeight: 600,
                  fontSize: 13.5,
                }}
              >
                {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                {expanded ? "Hide transactions" : "Show transactions"}
              </button>
            ) : null}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="btn sm" onClick={onImport}>
            <Upload size={14} /> Import statement
          </button>
          {canSync(conn) && canManageFeeds ? (
            <button type="button" className="btn sm" onClick={onSync} disabled={syncing}>
              <RefreshCw size={14} className={syncing ? "spin" : undefined} />{" "}
              {syncing ? "Syncing…" : "Sync now"}
            </button>
          ) : null}
        </div>
      </div>

      {expanded && transactions.length > 0 ? (
        <div style={{ borderTop: "1px solid var(--border)" }}>
          <div style={{ padding: "12px 24px", display: "flex", alignItems: "center", gap: 8 }}>
            <Search size={15} color="#64748b" />
            <input
              className="input"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder={`Search ${transactions.length} transactions…`}
              style={{ maxWidth: 360 }}
            />
          </div>
          <table className="tbl" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th>Date</th>
                <th>Merchant / Description</th>
                <th>Category</th>
                <th style={{ textAlign: "right" }}>Amount</th>
                <th style={{ textAlign: "right" }}>Expense</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((tx) => {
                const isCharge = tx.amount > 0;
                return (
                  <tr key={tx.sourceId}>
                    <td>{formatDate(tx.date)}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{tx.merchant || "—"}</div>
                      {tx.description && tx.description !== tx.merchant ? (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {tx.description}
                        </div>
                      ) : null}
                    </td>
                    <td className="muted">{tx.categoryName || "—"}</td>
                    <td
                      style={{
                        textAlign: "right",
                        fontVariantNumeric: "tabular-nums",
                        color: isCharge ? undefined : "#15803d",
                      }}
                    >
                      {isCharge ? "" : "+"}
                      {money(Math.abs(tx.amount), tx.currencyCode || currency)}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {tx.matchedExpenseSourceId ? (
                        <span className="muted" style={{ fontSize: 12 }}>
                          Matched
                        </span>
                      ) : isCharge ? (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={convertingId === tx.sourceId}
                          onClick={() => handleConvert(tx)}
                        >
                          {convertingId === tx.sourceId ? "Creating…" : "Create expense"}
                        </button>
                      ) : (
                        <span className="faint" style={{ fontSize: 12 }}>
                          Credit
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {pageCount > 1 ? (
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                alignItems: "center",
                gap: 8,
                padding: "10px 24px",
              }}
            >
              <button
                type="button"
                className="btn sm"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
              >
                Previous
              </button>
              <span className="muted" style={{ fontSize: 12.5 }}>
                Page {safePage} of {pageCount}
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={safePage >= pageCount}
                onClick={() => setPage(safePage + 1)}
              >
                Next
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

// ============================================================================
// Statement import (server-side parse + dedupe; no client fallback)
// ============================================================================

type PreviewRow = {
  fitId: string;
  date: string;
  merchant: string;
  description: string;
  amount: number;
  currencyCode: string;
  categoryName: string;
  isDuplicate?: boolean;
};

const NEW_ACCOUNT = "__new__";

function ImportBankStatementModal({
  connections,
  initialConnectionId,
  onClose,
  onImported,
  createBankConn,
}: {
  connections: BankConnection[];
  initialConnectionId: string | null;
  onClose: () => void;
  onImported: (message: string) => Promise<void>;
  createBankConn: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const toast = useToast();
  const { currency: businessCurrency } = useBusinessProfile();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [accountId, setAccountId] = useState<string>(
    initialConnectionId ??
      (connections.length === 1 ? connections[0].sourceId : connections.length ? "" : NEW_ACCOUNT),
  );
  const [newInstitution, setNewInstitution] = useState("");
  const [newAccountName, setNewAccountName] = useState("");
  const [newCurrency, setNewCurrency] = useState(businessCurrency);
  const [content, setContent] = useState("");
  const [filename, setFilename] = useState<string | undefined>(undefined);
  const [createExpenses, setCreateExpenses] = useState(false);
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [previewInfo, setPreviewInfo] = useState<{ format: string; currency: string } | null>(null);
  const [busy, setBusy] = useState<"preview" | "import" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const accountOptions: Option[] = [
    ...connections.map((c) => ({
      value: c.sourceId,
      label: [
        c.institutionName,
        c.accountName,
        isRealMask(c.accountMask) ? `•••• ${c.accountMask}` : "",
      ]
        .filter(Boolean)
        .join(" — "),
    })),
    { value: NEW_ACCOUNT, label: "+ New manual account…" },
  ];
  const selectedConn = connections.find((c) => c.sourceId === accountId);
  const currencyForImport =
    selectedConn?.currencyCode ||
    (accountId === NEW_ACCOUNT ? newCurrency : "") ||
    businessCurrency;

  const resetPreview = () => {
    setPreview(null);
    setPreviewInfo(null);
    setError(null);
  };

  const handleFile = async (file: File | null) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      toast("Statement files must be smaller than 10 MB", "error");
      return;
    }
    try {
      const text = await readFileText(file);
      setContent(text);
      setFilename(file.name);
      resetPreview();
    } catch (err) {
      toast(`Couldn't read file: ${errMsg(err)}`, "error");
    }
  };

  const handlePreview = async () => {
    if (!content.trim()) {
      setError("Choose a statement file or paste its contents first.");
      return;
    }
    setBusy("preview");
    setError(null);
    try {
      const res = await postJson<Record<string, unknown>>("/api/banking/parse-preview", {
        content,
        filename,
        defaultCurrency: currencyForImport,
        bankConnectionSourceId: selectedConn?.sourceId,
      });
      const data = ((res.data as Record<string, unknown> | undefined) ?? res) as Record<
        string,
        unknown
      >;
      const txs = Array.isArray(data.transactions)
        ? (data.transactions as Array<Record<string, unknown>>)
        : [];
      setPreview(
        txs.map((t) => ({
          fitId: str(t.fitId),
          date: str(t.date),
          merchant: str(t.merchant),
          description: str(t.description),
          amount: num(t.amount),
          currencyCode: str(t.currencyCode),
          categoryName: str(t.categoryName),
          isDuplicate: Boolean(t.isDuplicate),
        })),
      );
      setPreviewInfo({
        format: str(data.formatDetected).toUpperCase(),
        currency: str(data.currencyCode),
      });
    } catch (err) {
      setPreview(null);
      setError(errMsg(err));
    } finally {
      setBusy(null);
    }
  };

  const handleImport = async () => {
    if (!preview) return;
    if (!accountId) {
      setError("Choose which account this statement belongs to.");
      return;
    }
    if (accountId === NEW_ACCOUNT && (!newInstitution.trim() || !newAccountName.trim())) {
      setError("Enter the bank name and account name for the new account.");
      return;
    }
    setBusy("import");
    setError(null);
    try {
      let connectionId = accountId;
      if (accountId === NEW_ACCOUNT) {
        connectionId = `bank-${crypto.randomUUID()}`;
        await createBankConn({
          sourceId: connectionId,
          institutionName: newInstitution.trim(),
          accountName: newAccountName.trim(),
          currencyCode: newCurrency,
          status: "manual",
          provider: "manual",
        });
        // If the import below fails, a retry should reuse this account instead of creating another one.
        setAccountId(connectionId);
      }
      const res = await postJson<Record<string, unknown>>("/api/banking/import-statement", {
        content,
        filename,
        bankConnectionSourceId: connectionId,
        defaultCurrency: currencyForImport,
        autoConvertExpenses: createExpenses,
      });
      const imported = num(res.importedTransactionsCount);
      const skipped = num(res.skippedDuplicatesCount);
      const created = num(res.createdExpensesCount);
      await onImported(
        `Imported ${imported} transaction(s)` +
          (skipped ? `, skipped ${skipped} duplicate(s)` : "") +
          (created ? `, created ${created} expense(s)` : ""),
      );
    } catch (err) {
      setError(`Import failed, nothing was imported: ${errMsg(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const newCount = preview?.filter((r) => !r.isDuplicate).length ?? 0;

  return (
    <Modal
      title="Import Bank Statement"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy !== null || !content.trim()}
            onClick={handlePreview}
          >
            {busy === "preview" ? "Reading…" : "Preview"}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy !== null || !preview || newCount === 0}
            onClick={handleImport}
          >
            {busy === "import"
              ? "Importing…"
              : preview
                ? `Import ${newCount} transaction(s)`
                : "Import"}
          </button>
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Upload an OFX, QFX or CSV statement exported from your bank. Transactions already imported
          (same bank transaction id, or same date, amount and merchant) are skipped.
        </p>

        <div className="form-grid">
          <Field label="Account" required full>
            <Select
              value={accountId}
              options={accountOptions}
              onChange={(v) => {
                setAccountId(v);
                resetPreview();
              }}
              placeholder="Choose an account…"
            />
          </Field>
          {accountId === NEW_ACCOUNT ? (
            <>
              <TextField
                label="Bank / Institution"
                value={newInstitution}
                onChange={setNewInstitution}
                placeholder="e.g. First National Bank"
                required
              />
              <TextField
                label="Account Name"
                value={newAccountName}
                onChange={setNewAccountName}
                placeholder="e.g. Business Chequing"
                required
              />
              <Field label="Currency">
                <Select
                  value={newCurrency}
                  options={currencyOptions(newCurrency)}
                  onChange={setNewCurrency}
                  searchable
                />
              </Field>
            </>
          ) : null}
        </div>

        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            ref={fileRef}
            type="file"
            accept=".ofx,.qfx,.qbo,.csv,text/csv"
            style={{ display: "none" }}
            onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
          />
          <button type="button" className="btn sm" onClick={() => fileRef.current?.click()}>
            <Upload size={14} /> Choose file
          </button>
          <span className="muted" style={{ fontSize: 12.5 }}>
            {filename ?? "or paste the statement contents below"}
          </span>
        </div>
        <textarea
          className="input"
          style={{ minHeight: 120, fontFamily: "monospace", fontSize: 12 }}
          value={content}
          onChange={(e) => {
            setContent(e.target.value);
            setFilename(undefined);
            resetPreview();
          }}
          placeholder="Paste OFX/QFX or CSV statement contents here"
        />

        <Toggle
          checked={createExpenses}
          onChange={setCreateExpenses}
          label="Also create expenses for charges (categorized by the Expense Auto-Categorizer)"
        />

        {error ? (
          <div
            style={{
              color: "#b91c1c",
              fontSize: 13,
              background: "#fef2f2",
              padding: "8px 12px",
              borderRadius: 6,
            }}
          >
            {error}
          </div>
        ) : null}

        {preview ? (
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
              {preview.length} transaction(s) found
              {previewInfo?.format ? ` · ${previewInfo.format}` : ""}
              {previewInfo?.currency ? ` · ${previewInfo.currency}` : ""} · {newCount} new
            </div>
            <div
              style={{
                maxHeight: 260,
                overflowY: "auto",
                border: "1px solid var(--border)",
                borderRadius: 6,
              }}
            >
              <table className="tbl" style={{ width: "100%", fontSize: 12.5 }}>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant</th>
                    <th>Category</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {preview.map((r, i) => (
                    <tr key={`${r.fitId}-${i}`} style={{ opacity: r.isDuplicate ? 0.5 : 1 }}>
                      <td>{r.date}</td>
                      <td>{r.merchant || r.description}</td>
                      <td className="muted">{r.categoryName || "—"}</td>
                      <td
                        style={{ textAlign: "right", color: r.amount < 0 ? "#15803d" : undefined }}
                      >
                        {r.amount < 0 ? "+" : ""}
                        {money(Math.abs(r.amount), r.currencyCode || currencyForImport)}
                      </td>
                      <td className="muted">
                        {r.isDuplicate ? "Duplicate" : r.amount < 0 ? "Credit" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

// ============================================================================
// Add a bank account: manual account, SimpleFIN Bridge or Plaid
// ============================================================================

type PlaidWindow = Window & {
  Plaid?: {
    create: (opts: {
      token: string;
      onSuccess: (
        publicToken: string,
        metadata: { institution?: { name?: string } | null },
      ) => void;
      onExit: (err: { error_message?: string } | null) => void;
    }) => { open: () => void };
  };
};

function loadPlaidLink(): Promise<void> {
  if ((window as PlaidWindow).Plaid) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Could not load Plaid Link"));
    document.head.appendChild(script);
  });
}

function ConnectBankModal({
  onClose,
  onConnected,
  createBankConn,
}: {
  onClose: () => void;
  onConnected: (message: string) => Promise<void>;
  createBankConn: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const { currency: businessCurrency } = useBusinessProfile();
  const [modeTab, setModeTab] = useState<"manual" | "simplefin" | "plaid">("manual");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Manual account
  const [institution, setInstitution] = useState("");
  const [accountName, setAccountName] = useState("");
  const [accountMask, setAccountMask] = useState("");
  const [accountType, setAccountType] = useState("checking");
  const [currencyCode, setCurrencyCode] = useState(businessCurrency);

  // SimpleFIN
  const [simplefinToken, setSimplefinToken] = useState("");

  // Plaid status computed by the server (Settings or PLAID_* Worker vars; secrets never reach the browser)
  const settingsQuery = useQuery({
    queryKey: ["settings", "integrations-raw"],
    queryFn: () => apiGet<Record<string, Record<string, unknown>>>("/api/settings"),
  });
  const plaidEnv = str(settingsQuery.data?.payments?.plaidEnvironment) || "sandbox";
  const plaidConfigured = settingsQuery.data?.payments?.plaidConfigured === true;

  const switchTab = (tab: typeof modeTab) => {
    setModeTab(tab);
    setError(null);
  };

  const handleAddManual = async () => {
    if (!institution.trim() || !accountName.trim()) {
      setError("Bank name and account name are required.");
      return;
    }
    if (accountMask && !/^\d{2,4}$/.test(accountMask)) {
      setError("Last digits should be 2 to 4 numbers.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createBankConn({
        sourceId: `bank-${crypto.randomUUID()}`,
        institutionName: institution.trim(),
        accountName: accountName.trim(),
        accountMask: accountMask || undefined,
        accountType,
        currencyCode,
        provider: "manual",
        status: "manual",
      });
      await onConnected(
        `Added ${institution.trim()} — ${accountName.trim()}. Import a statement to add transactions.`,
      );
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnectSimplefin = async () => {
    if (!simplefinToken.trim()) {
      setError("Paste your SimpleFIN setup token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const raw = await postJson<Record<string, unknown>>("/api/banking/simplefin/connect", {
        setupToken: simplefinToken.trim(),
      });
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      const accts = num(res.connectionsCount ?? res.accountsConnected ?? 0);
      const txs = num(res.newTransactions ?? res.importedTransactions ?? 0);
      await onConnected(`Connected SimpleFIN: ${accts} account(s), ${txs} transaction(s) imported`);
    } catch (err) {
      setError(`SimpleFIN error: ${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleLaunchPlaidLink = async () => {
    setBusy(true);
    setError(null);
    try {
      const raw = await postJson<Record<string, unknown>>("/api/banking/plaid/link-token", {});
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      const linkToken = str(res.link_token ?? res.linkToken);
      if (!linkToken) throw new Error("Plaid did not return a link token");
      await loadPlaidLink();
      const plaid = (window as PlaidWindow).Plaid;
      if (!plaid) throw new Error("Plaid Link failed to load");
      const handler = plaid.create({
        token: linkToken,
        onSuccess: async (publicToken, metadata) => {
          try {
            await postJson("/api/banking/plaid/exchange", {
              publicToken,
              institutionName: metadata?.institution?.name ?? undefined,
            });
            await onConnected(`Connected ${metadata?.institution?.name ?? "bank"} via Plaid`);
          } catch (err) {
            setError(`Plaid error: ${errMsg(err)}`);
          } finally {
            setBusy(false);
          }
        },
        onExit: (exitErr) => {
          if (exitErr?.error_message) setError(`Plaid error: ${exitErr.error_message}`);
          setBusy(false);
        },
      });
      handler.open();
    } catch (err) {
      setError(`Plaid error: ${errMsg(err)}`);
      setBusy(false);
    }
  };

  const handleConnectPlaidSandbox = async () => {
    setBusy(true);
    setError(null);
    try {
      const raw = await postJson<Record<string, unknown>>("/api/banking/plaid/sandbox-connect", {});
      const res = ((raw.data as Record<string, unknown> | undefined) ?? raw) as Record<
        string,
        unknown
      >;
      await onConnected(
        `Connected Plaid sandbox test bank ${str(res.institutionName)} (test data only)`,
      );
    } catch (err) {
      setError(`Plaid error: ${errMsg(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const canManageFeeds = useCanManageBankFeeds();
  const TABS: Array<{ id: typeof modeTab; label: string }> = [
    { id: "manual", label: "Manual account" },
    ...(canManageFeeds
      ? ([
          { id: "simplefin", label: "SimpleFIN Bridge" },
          { id: "plaid", label: "Plaid" },
        ] as const)
      : []),
  ];

  return (
    <Modal
      title="Add a Bank Account"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {modeTab === "manual" && (
            <button type="button" className="btn primary" disabled={busy} onClick={handleAddManual}>
              {busy ? "Adding…" : "Add account"}
            </button>
          )}
          {modeTab === "simplefin" && (
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={handleConnectSimplefin}
            >
              {busy ? "Connecting…" : "Connect SimpleFIN"}
            </button>
          )}
          {modeTab === "plaid" && (
            <>
              {plaidConfigured && plaidEnv === "sandbox" ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={handleConnectPlaidSandbox}
                >
                  Connect sandbox test bank
                </button>
              ) : null}
              <button
                type="button"
                className="btn primary"
                disabled={busy || !plaidConfigured}
                onClick={handleLaunchPlaidLink}
              >
                {busy ? "Opening Plaid…" : "Open Plaid Link"}
              </button>
            </>
          )}
        </>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div
          role="tablist"
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${TABS.length}, 1fr)`,
            gap: 6,
            background: "#f1f5f9",
            padding: 5,
            borderRadius: 8,
          }}
        >
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={modeTab === t.id}
              onClick={() => switchTab(t.id)}
              style={{
                border: 0,
                borderRadius: 6,
                padding: "8px 6px",
                cursor: "pointer",
                fontWeight: 600,
                fontSize: 13,
                background: modeTab === t.id ? "#fff" : "transparent",
                color: modeTab === t.id ? "var(--ui-navy)" : "#475569",
                boxShadow: modeTab === t.id ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {modeTab === "manual" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Track an account by importing statements you download from your bank. No bank login is
              stored.
            </p>
            <div className="form-grid">
              <TextField
                label="Bank / Institution"
                value={institution}
                onChange={setInstitution}
                placeholder="e.g. First National Bank"
                required
              />
              <TextField
                label="Account Name"
                value={accountName}
                onChange={setAccountName}
                placeholder="e.g. Business Chequing"
                required
              />
              <TextField
                label="Last 4 digits (optional)"
                value={accountMask}
                onChange={(v) => setAccountMask(v.replaceAll(/\D/g, "").slice(0, 4))}
              />
              <Field label="Account Type">
                <Select
                  value={accountType}
                  options={[
                    { value: "checking", label: "Chequing / Checking" },
                    { value: "savings", label: "Savings" },
                    { value: "credit_card", label: "Credit Card" },
                    { value: "other", label: "Other" },
                  ]}
                  onChange={setAccountType}
                />
              </Field>
              <Field label="Currency">
                <Select
                  value={currencyCode}
                  options={currencyOptions(currencyCode)}
                  onChange={setCurrencyCode}
                  searchable
                />
              </Field>
            </div>
          </>
        ) : null}

        {modeTab === "simplefin" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              SimpleFIN Bridge is a low-cost read-only feed for many US banks. Create a setup token
              at{" "}
              <a href="https://beta-bridge.simplefin.org/" target="_blank" rel="noreferrer">
                bridge.simplefin.org
              </a>{" "}
              and paste it below. The token is exchanged once on the server and never shown again.
            </p>
            <TextField
              label="SimpleFIN setup token"
              value={simplefinToken}
              onChange={setSimplefinToken}
              type="password"
              placeholder="Paste setup token"
            />
          </>
        ) : null}

        {modeTab === "plaid" ? (
          <>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Plaid connects to banks in the countries your Plaid account supports. Your Plaid
              client ID and secret are stored on the server.
            </p>
            {settingsQuery.isLoading ? (
              <div className="muted" style={{ fontSize: 13 }}>
                Checking Plaid configuration…
              </div>
            ) : plaidConfigured ? (
              <div style={{ fontSize: 13 }}>
                Plaid is configured ({plaidEnv}).
                {plaidEnv === "sandbox"
                  ? " Sandbox mode uses Plaid's test banks and fake transactions."
                  : ""}
              </div>
            ) : (
              <div style={{ fontSize: 13, color: "#b45309" }}>
                Plaid isn't configured yet. Add your Plaid client ID and secret in{" "}
                <Link to="/settings/$section" params={{ section: "payments" }} onClick={onClose}>
                  Settings → Online Payments
                </Link>
                .
              </div>
            )}
          </>
        ) : null}

        {error ? (
          <div
            style={{
              color: "#b91c1c",
              fontSize: 13,
              background: "#fef2f2",
              padding: "8px 12px",
              borderRadius: 6,
            }}
          >
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
