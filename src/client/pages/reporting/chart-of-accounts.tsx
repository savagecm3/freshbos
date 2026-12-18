// Chart of Accounts page: reads accounts/sub-accounts from the API and balances from the ledger.
import { LockedSettingsNote } from "../../components/locked-settings-note";
import React, { Fragment, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Download,
  Equal,
  Minus,
  Plus,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { apiGet, useCreateResource, useResourceList } from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { FolderSubTabs, StackedCell } from "../../components/kit";
import { EmptyState, Loading } from "../../components/ui";
import { useToast } from "../../components/toast";
import { exportCsv } from "../../lib/csv";
import { money, titleCase } from "../../lib/format";
import { useBusinessProfile, useToday } from "../../lib/business";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
const ACCOUNT_TYPES: AccountType[] = ["asset", "liability", "equity", "income", "expense"];

type AccountTab = "All Accounts" | "Asset" | "Liability" | "Equity" | "Income" | "Expense";
const ACCOUNT_TABS: AccountTab[] = [
  "All Accounts",
  "Asset",
  "Liability",
  "Equity",
  "Income",
  "Expense",
];

export type SubAccountApiRow = {
  sourceId: string;
  name: string | null;
  subAccountNumber: string | null;
  parentAccountSourceId: string | null;
  currencyCode: string | null;
};

export type AccountApiRow = GenericRow & {
  accountName?: string | null;
  name?: string | null;
  accountNumber?: string | null;
  accountType?: string | null;
  custom?: boolean | null;
  subAccounts?: SubAccountApiRow[];
  /** Posting roles this account is the default for (e.g. "Expenses"). */
  defaultFor?: string[];
  /** Roles this account fits too, though another account is their default. */
  alsoFits?: string[];
};

export function normalizeType(raw: string | null | undefined): AccountType {
  const t = (raw ?? "").trim().toLowerCase();
  if (t.startsWith("asset")) return "asset";
  if (t.startsWith("liabilit")) return "liability";
  if (t.startsWith("equity")) return "equity";
  if (t.startsWith("income") || t.startsWith("revenue") || t.startsWith("sales")) return "income";
  return "expense";
}

export type ParsedAccount = {
  sourceId: string;
  accountName: string;
  accountNumber: string;
  accountType: AccountType;
  subAccounts: Array<{ sourceId: string; name: string; number: string }>;
  defaultFor: string[];
  alsoFits: string[];
};

export function parseAccounts(rows: AccountApiRow[] | undefined): ParsedAccount[] {
  return (rows ?? [])
    .map((row) => ({
      sourceId: row.sourceId,
      accountName: row.accountName || row.name || row.title || "Account",
      accountNumber: row.accountNumber || row.sourceNumber || "",
      accountType: normalizeType(row.accountType ?? row.type),
      defaultFor: row.defaultFor ?? [],
      alsoFits: row.alsoFits ?? [],
      subAccounts: (row.subAccounts ?? [])
        .map((s) => ({
          sourceId: s.sourceId,
          name: s.name || "Sub-account",
          number: s.subAccountNumber || "",
        }))
        .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true })),
    }))
    .sort((a, b) => a.accountNumber.localeCompare(b.accountNumber, undefined, { numeric: true }));
}

/**
 * Accounts that an expense category (expense accounts) or a tax (liability accounts) can be mapped
 * to, as select options. The first option, "", is the default account for `role`. Empty when the
 * user can't read the chart of accounts.
 */
export function useAccountMappingOptions(type: "expense" | "liability", role: string) {
  const accounts = useResourceList<AccountApiRow>("journalEntryAccounts");
  return useMemo(() => {
    const parsed = parseAccounts(accounts.data).filter((a) => a.accountType === type);
    if (parsed.length === 0) return [];
    const fallback = parsed.find((a) => a.defaultFor.includes(role));
    return [
      {
        value: "",
        label: fallback
          ? `Default (${fallback.accountNumber} ${fallback.accountName})`
          : `Default (${type === "liability" ? "2200 Sales Taxes Payable" : "6000 Expenses"})`,
      },
      ...parsed.map((a) => ({
        value: a.sourceId,
        label: `${a.accountNumber} ${a.accountName}`.trim(),
      })),
    ];
  }, [accounts.data, type, role]);
}

/** Pull the most useful message out of an apiSend error ("400 Bad Request: {"error":"..."}"). */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const json = msg.indexOf("{");
  if (json >= 0) {
    try {
      const parsed = JSON.parse(msg.slice(json)) as { error?: string; message?: string };
      if (parsed.error || parsed.message) return String(parsed.error ?? parsed.message);
    } catch {
      // fall through
    }
  }
  return msg || fallback;
}

function TypeBadge({ type }: { type: AccountType }) {
  const map: Record<AccountType, { color: string; icon: React.ReactNode }> = {
    asset: { color: "#9333ea", icon: <Plus size={11} strokeWidth={2.5} /> },
    liability: { color: "#d97706", icon: <Minus size={11} strokeWidth={2.5} /> },
    equity: { color: "var(--blue)", icon: <Equal size={11} strokeWidth={2.5} /> },
    income: { color: "var(--green)", icon: <ArrowUp size={11} strokeWidth={2.5} /> },
    expense: { color: "var(--red)", icon: <ArrowDown size={11} strokeWidth={2.5} /> },
  };
  const m = map[type];
  return (
    <span
      title={titleCase(type)}
      style={{
        width: 18,
        height: 18,
        borderRadius: "50%",
        border: `1.5px solid ${m.color}`,
        color: m.color,
        display: "inline-grid",
        placeItems: "center",
        flex: "none",
      }}
    >
      {m.icon}
    </span>
  );
}

type BalanceReport = {
  currency: string;
  availableCurrencies?: string[];
  rows: Array<{ label: string; cells: Array<string | number> }>;
};

export function ChartOfAccountsPage() {
  const toast = useToast();
  const profile = useBusinessProfile();
  const today = useToday();
  const accountsQuery = useResourceList<AccountApiRow>("journalEntryAccounts");
  const createAccount = useCreateResource("journalEntryAccounts");
  const createSubAccount = useCreateResource("journalEntrySubAccounts");

  const [activeTab, setActiveTab] = useState<AccountTab>("All Accounts");
  const [moreOpen, setMoreOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [currencySel, setCurrencySel] = useState("");
  const [asOfSel, setAsOfSel] = useState("");
  const asOf = asOfSel || today;

  const balancesQuery = useQuery({
    queryKey: ["report", "account-balances", asOf, currencySel],
    queryFn: () => {
      const qs = new URLSearchParams({ start: asOf, end: asOf });
      if (currencySel) qs.set("currency", currencySel);
      return apiGet<BalanceReport>(`/api/reports/account-balances?${qs.toString()}`);
    },
  });
  const currency = balancesQuery.data?.currency || currencySel || profile.currency;
  const currencyOptions = balancesQuery.data?.availableCurrencies?.length
    ? balancesQuery.data.availableCurrencies
    : [currency];

  const balances = useMemo(() => {
    const byAccount = new Map<string, number>();
    const byNumber = new Map<string, number>();
    const bySub = new Map<string, number>();
    for (const r of balancesQuery.data?.rows ?? []) {
      const [accountId, subId, number, , balance] = r.cells;
      const amt = Number(balance) || 0;
      if (subId) bySub.set(String(subId), amt);
      else if (accountId) byAccount.set(String(accountId), amt);
      else if (number) byNumber.set(String(number), amt);
    }
    return { byAccount, byNumber, bySub };
  }, [balancesQuery.data]);

  const parsedAccounts = useMemo(() => parseAccounts(accountsQuery.data), [accountsQuery.data]);
  const balanceOf = (a: ParsedAccount) =>
    balances.byAccount.get(a.sourceId) ?? balances.byNumber.get(a.accountNumber) ?? 0;

  const filteredAccounts = useMemo(
    () =>
      activeTab === "All Accounts"
        ? parsedAccounts
        : parsedAccounts.filter((a) => a.accountType === activeTab.toLowerCase()),
    [parsedAccounts, activeTab],
  );
  const totalSubAccountCount = filteredAccounts.reduce((s, a) => s + a.subAccounts.length, 0);

  // Roles more than one account fits: postings go to the first one added unless mapped.
  const ambiguousRoles = useMemo(() => {
    const byRole = new Map<string, { chosen?: ParsedAccount; others: ParsedAccount[] }>();
    for (const a of parsedAccounts) {
      for (const role of a.defaultFor) {
        const r = byRole.get(role) ?? { others: [] };
        r.chosen = a;
        byRole.set(role, r);
      }
      for (const role of a.alsoFits) {
        const r = byRole.get(role) ?? { others: [] };
        r.others.push(a);
        byRole.set(role, r);
      }
    }
    return Array.from(byRole.entries())
      .filter(([, r]) => r.chosen && r.others.length > 0)
      .map(([role, r]) => ({ role, chosen: r.chosen!, others: r.others }));
  }, [parsedAccounts]);

  // New account / sub-account modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newParentId, setNewParentId] = useState("");
  const [newName, setNewName] = useState("");
  const [newNumber, setNewNumber] = useState("");
  const [newType, setNewType] = useState<AccountType>("expense");

  const openNewModal = () => {
    setNewParentId("");
    setNewName("");
    setNewNumber("");
    setNewType("expense");
    setShowNewModal(true);
  };

  const saving = createAccount.isPending || createSubAccount.isPending;

  const handleSaveNewAccount = async () => {
    const name = newName.trim();
    if (!name) {
      toast("Please enter an account name", "error");
      return;
    }
    const parent = parsedAccounts.find((a) => a.sourceId === newParentId);
    try {
      if (parent) {
        await createSubAccount.mutateAsync({
          parentAccountSourceId: parent.sourceId,
          name,
          subAccountNumber: newNumber.trim() || undefined,
        });
        toast(`Added sub-account "${name}" under ${parent.accountName}`, "success");
      } else {
        if (!newNumber.trim()) {
          toast("Please enter an account number", "error");
          return;
        }
        await createAccount.mutateAsync({
          accountName: name,
          accountNumber: newNumber.trim(),
          accountType: newType,
          currencyCode: currency,
        });
        toast(`Created account "${name}"`, "success");
      }
      await accountsQuery.refetch();
      setShowNewModal(false);
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save the account"), "error");
    }
  };

  const handleExport = () => {
    const flat: Array<Record<string, unknown>> = [];
    for (const a of filteredAccounts) {
      flat.push({
        level: "Account",
        accountNumber: a.accountNumber,
        accountName: a.accountName,
        parentAccount: "",
        accountType: titleCase(a.accountType),
        balance: balanceOf(a).toFixed(2),
        currency,
      });
      for (const s of a.subAccounts) {
        flat.push({
          level: "Sub-Account",
          accountNumber: [a.accountNumber, s.number].filter(Boolean).join("-"),
          accountName: s.name,
          parentAccount: a.accountName,
          accountType: titleCase(a.accountType),
          balance: (balances.bySub.get(s.sourceId) ?? 0).toFixed(2),
          currency,
        });
      }
    }
    exportCsv("chart-of-accounts", flat);
    toast("Exported Chart of Accounts to CSV", "success");
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Chart of Accounts</h1>
        </div>
        <div className="actions">
          <div className="dropdown" style={{ position: "relative" }}>
            <button
              type="button"
              className="btn"
              style={{ fontWeight: 700 }}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <span>More Actions</span>
              <ChevronDown size={15} />
            </button>
            {moreOpen && (
              <div className="menu" onClick={() => setMoreOpen(false)}>
                <button type="button" onClick={handleExport}>
                  <Download size={15} /> Export Chart of Accounts (CSV)
                </button>
                <Link to="/journal-entries">View Journal Entries</Link>
              </div>
            )}
          </div>
          <button type="button" className="btn primary" onClick={openNewModal}>
            <Plus size={15} /> New Account
          </button>
        </div>
      </div>

      <LockedSettingsNote style={{ marginBottom: 12 }} />

      {ambiguousRoles.length > 0 && (
        <div
          className="card pad"
          role="status"
          style={{ borderColor: "#d97706", marginBottom: 12 }}
        >
          <strong>More than one account could receive these postings</strong>
          <ul style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13.5 }}>
            {ambiguousRoles.map(({ role, chosen, others }) => (
              <li key={role}>
                {role}: posted to{" "}
                <strong>
                  {chosen.accountNumber} {chosen.accountName}
                </strong>{" "}
                (the first one added), not{" "}
                {others.map((o) => `${o.accountNumber} ${o.accountName}`).join(", ")}.
              </li>
            ))}
          </ul>
          <span className="muted" style={{ fontSize: 13 }}>
            To post to a specific account, choose one for each expense category (Expenses → Manage
            Categories) and each tax (Settings → Tax and Financial Information).
          </span>
        </div>
      )}

      <FolderSubTabs<AccountTab> tabs={ACCOUNT_TABS} value={activeTab} onChange={setActiveTab} />

      <div className="ui-table-titlebar" style={{ marginTop: 6 }}>
        <div className="ui-table-title-left">
          <h2>{activeTab}</h2>
          <span className="muted" style={{ fontSize: 13 }}>
            ({filteredAccounts.length} accounts · {totalSubAccountCount} sub-accounts · balances as
            of {asOf} in {currency})
          </span>
        </div>

        <div style={{ position: "relative" }}>
          <button
            type="button"
            className="btn sm"
            style={{
              borderRadius: 999,
              height: 34,
              padding: "0 16px",
              borderColor: "#6b7c93",
              fontWeight: 500,
            }}
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <SlidersHorizontal size={14} />
            <span>Filters</span>
          </button>

          {filtersOpen && (
            <div
              className="menu"
              style={{ right: 0, top: "calc(100% + 6px)", width: 260, padding: 14 }}
            >
              <div className="field" style={{ marginBottom: 10 }}>
                <label>Currency</label>
                <select
                  className="select"
                  value={currency}
                  onChange={(e) => setCurrencySel(e.target.value)}
                >
                  {currencyOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ marginBottom: 12 }}>
                <label>Balances as of</label>
                <input
                  type="date"
                  className="input"
                  value={asOf}
                  onChange={(e) => setAsOfSel(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn primary sm"
                style={{ width: "100%", justifyContent: "center" }}
                onClick={() => setFiltersOpen(false)}
              >
                Done
              </button>
            </div>
          )}
        </div>
      </div>

      {accountsQuery.isLoading ? (
        <Loading />
      ) : accountsQuery.isError ? (
        <EmptyState
          message={`Could not load accounts: ${apiErrorMessage(accountsQuery.error, "please try again.")}`}
        />
      ) : filteredAccounts.length === 0 ? (
        <div className="card pad" style={{ textAlign: "center" }}>
          <p style={{ marginTop: 0 }}>No accounts in this category yet.</p>
          <button type="button" className="btn primary" onClick={openNewModal}>
            <Plus size={15} /> New Account
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th style={{ width: "44%" }}>Account / Parent Account</th>
                <th style={{ width: "16%" }}>Account Number</th>
                <th style={{ width: "20%" }}>Account Type</th>
                <th className="num" style={{ width: "20%" }}>
                  Balance
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredAccounts.map((acc) => (
                <Fragment key={acc.sourceId}>
                  <tr style={{ background: "#ffffff" }}>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <TypeBadge type={acc.accountType} />
                        <span style={{ fontWeight: 600, color: "var(--ui-navy)", fontSize: 14 }}>
                          {acc.accountName}
                        </span>
                      </div>
                    </td>
                    <td style={{ fontWeight: 500, color: "var(--ui-navy)" }}>
                      {acc.accountNumber}
                    </td>
                    <td>{titleCase(acc.accountType)}</td>
                    <td className="num">
                      <span style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
                        {money(balanceOf(acc), currency)}
                      </span>
                    </td>
                  </tr>
                  {acc.subAccounts.map((sub) => (
                    <tr key={sub.sourceId} style={{ background: "var(--app-bg)" }}>
                      <td style={{ paddingLeft: 40 }}>
                        <StackedCell primary={sub.name} secondary={acc.accountName} />
                      </td>
                      <td style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                        {[acc.accountNumber, sub.number].filter(Boolean).join(" - ")}
                      </td>
                      <td>{titleCase(acc.accountType)}</td>
                      <td className="num" style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                        {money(balances.bySub.get(sub.sourceId) ?? 0, currency)}
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showNewModal && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(10, 31, 68, 0.45)",
            display: "grid",
            placeItems: "center",
            zIndex: 100,
          }}
          onClick={() => setShowNewModal(false)}
        >
          <div
            className="card pad"
            style={{ width: 480, maxWidth: "calc(100vw - 32px)" }}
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
              <h3 style={{ margin: 0, fontSize: 18 }}>New Account / Sub-Account</h3>
              <button type="button" className="icon-btn" onClick={() => setShowNewModal(false)}>
                <X size={16} />
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>Parent Account</label>
                <select
                  className="select"
                  value={newParentId}
                  onChange={(e) => setNewParentId(e.target.value)}
                >
                  <option value="">None (create a top-level account)</option>
                  {parsedAccounts.map((a) => (
                    <option key={a.sourceId} value={a.sourceId}>
                      {a.accountNumber} — {a.accountName} ({titleCase(a.accountType)})
                    </option>
                  ))}
                </select>
              </div>

              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label>{newParentId ? "Sub-Account Name" : "Account Name"}</label>
                <input
                  className="input"
                  placeholder="e.g. Checking Account or Software Subscriptions"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              </div>

              <div className="field">
                <label>{newParentId ? "Sub-Account Number (optional)" : "Account Number"}</label>
                <input
                  className="input"
                  placeholder={newParentId ? "e.g. 2" : "e.g. 6100"}
                  value={newNumber}
                  onChange={(e) => setNewNumber(e.target.value)}
                />
              </div>

              {!newParentId && (
                <div className="field">
                  <label>Account Type</label>
                  <select
                    className="select"
                    value={newType}
                    onChange={(e) => setNewType(e.target.value as AccountType)}
                  >
                    {ACCOUNT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {titleCase(t)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
              <button type="button" className="btn" onClick={() => setShowNewModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={handleSaveNewAccount}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save Account"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
