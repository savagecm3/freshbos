// Bank Reconciliation (/banking/reconcile and /banking/reconcile/:id): per bank account and statement
// period, enter the statement's ending balance, tick off the transactions that cleared, match each to
// a record in the books, and finish when the difference is zero. Server: reconciliation-service.ts.
import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Landmark, Printer, RotateCcw } from "lucide-react";
import { apiGet, apiSend, errorMessage } from "../../lib/api";
import { PageHeader, StatusBadge } from "../../components/ui";
import { Field, Modal } from "../../components/form-bits";
import { MoneyInput } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { formatDate, money } from "../../lib/format";
import { useCanRequest } from "../../lib/can";

// ---------------------------------------------------------------------------
// API types (src/server/services/reconciliation-service.ts)
// ---------------------------------------------------------------------------

type Match = { type: string; sourceId: string | null; label: string };

type Account = {
  sourceId: string;
  institutionName: string;
  accountName: string;
  accountMask: string;
  accountType: string;
  currencyCode: string;
  creditAccount: boolean;
};

type Summary = {
  openingBalance: string;
  endingBalance: string;
  clearedDeposits: string;
  clearedWithdrawals: string;
  clearedBalance: string;
  difference: string;
  balanced: boolean;
  clearedCount: number;
  unmatchedClearedCount?: number;
};

type Header = {
  sourceId: string;
  bankConnectionSourceId: string;
  statementStartDate: string | null;
  statementEndDate: string;
  currencyCode: string;
  status: "in_progress" | "completed";
  createdAt: string;
  createdBy: string | null;
  completedAt: string | null;
  completedBy: string | null;
  isFirst: boolean;
  canUndo: boolean;
};

type ListResponse = {
  accounts: Array<
    Account & {
      lastReconciledDate: string | null;
      lastEndingBalance: string | null;
      inProgressSourceId: string | null;
    }
  >;
  reconciliations: Array<Header & { summary: Summary }>;
};

type Tx = {
  sourceId: string;
  date: string;
  merchant: string;
  description: string;
  amount: string;
  currencyCode: string;
  match: Match | null;
  reconciled: boolean;
  cleared: boolean;
};

type Detail = {
  reconciliation: Header;
  account: Account;
  summary: Summary & { unmatchedClearedCount: number };
  transactions: Tx[];
};

const BASE = "/api/banking/reconciliations";
const accountLabel = (a: Account) =>
  [a.institutionName, a.accountName, a.accountMask ? `•••• ${a.accountMask}` : ""]
    .filter(Boolean)
    .join(" · ");

function period(h: Pick<Header, "statementStartDate" | "statementEndDate">) {
  return h.statementStartDate
    ? `${formatDate(h.statementStartDate)} – ${formatDate(h.statementEndDate)}`
    : `To ${formatDate(h.statementEndDate)}`;
}

function useCanChange() {
  const can = useCanRequest();
  return can("POST", BASE);
}

// ---------------------------------------------------------------------------
// Accounts and history
// ---------------------------------------------------------------------------

export function ReconciliationsPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canChange = useCanChange();
  const list = useQuery({
    queryKey: ["reconciliations"],
    queryFn: () => apiGet<ListResponse>(BASE),
  });
  const [startFor, setStartFor] = useState<ListResponse["accounts"][number] | null>(null);

  const open = (sourceId: string) =>
    navigate({
      to: "/banking/reconcile/$reconciliationId",
      params: { reconciliationId: sourceId },
    });

  const undo = async (id: string) => {
    if (
      !window.confirm(
        "Undo this reconciliation? Its transactions are unlocked and it goes back to in progress.",
      )
    )
      return;
    try {
      await apiSend(`${BASE}/${encodeURIComponent(id)}/undo`, "POST");
      await qc.invalidateQueries({ queryKey: ["reconciliations"] });
      toast("Reconciliation undone", "success");
      open(id);
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  const accounts = list.data?.accounts ?? [];
  const history = list.data?.reconciliations ?? [];
  const accountById = new Map(accounts.map((a) => [a.sourceId, a]));

  return (
    <>
      <PageHeader
        title="Bank Reconciliation"
        description="Check your books against each bank statement: enter the statement's ending balance, tick off the transactions that cleared, and finish when the difference is zero."
        back={
          <Link to="/banking" className="muted" style={{ fontSize: 13 }}>
            ← Bank Connections
          </Link>
        }
      />
      {list.isError ? (
        <div className="card pad" style={{ color: "#b91c1c" }}>
          Couldn't load reconciliations: {errorMessage(list.error)}
        </div>
      ) : list.isLoading ? (
        <div className="card pad muted">Loading…</div>
      ) : accounts.length === 0 ? (
        <section className="card pad" style={{ textAlign: "center", padding: "40px 24px" }}>
          <Landmark size={36} color="#94a3b8" />
          <p className="muted">
            Add a bank account and import its transactions first, on{" "}
            <Link to="/banking">Bank Connections</Link>.
          </p>
        </section>
      ) : (
        <>
          <section className="card" style={{ marginBottom: 16 }}>
            <table className="tbl" style={{ width: "100%" }}>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Last reconciled</th>
                  <th style={{ textAlign: "right" }}>Last statement balance</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.sourceId}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{accountLabel(a)}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {[a.accountType.replaceAll("_", " "), a.currencyCode]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </td>
                    <td>{a.lastReconciledDate ? formatDate(a.lastReconciledDate) : "Never"}</td>
                    <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                      {a.lastEndingBalance !== null
                        ? money(a.lastEndingBalance, a.currencyCode)
                        : "—"}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {a.inProgressSourceId ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => open(a.inProgressSourceId!)}
                        >
                          Continue reconciling
                        </button>
                      ) : canChange ? (
                        <button type="button" className="btn sm" onClick={() => setStartFor(a)}>
                          Reconcile
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <h2 style={{ fontSize: 16, color: "var(--ui-navy)", margin: "20px 0 8px" }}>
            Past reconciliations
          </h2>
          <section className={history.length === 0 ? "card pad muted" : "card"}>
            {history.length === 0 ? (
              "No reconciliations yet."
            ) : (
              <table className="tbl" style={{ width: "100%" }}>
                <thead>
                  <tr>
                    <th>Account</th>
                    <th>Statement period</th>
                    <th style={{ textAlign: "right" }}>Ending balance</th>
                    <th style={{ textAlign: "right" }}>Cleared</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {history.map((r) => {
                    const a = accountById.get(r.bankConnectionSourceId);
                    return (
                      <tr key={r.sourceId}>
                        <td>{a ? accountLabel(a) : r.bankConnectionSourceId}</td>
                        <td>{period(r)}</td>
                        <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                          {money(r.summary.endingBalance, r.currencyCode)}
                        </td>
                        <td style={{ textAlign: "right" }}>{r.summary.clearedCount}</td>
                        <td>
                          <StatusBadge
                            status={r.status === "completed" ? "Reconciled" : "In progress"}
                          />
                          {r.completedAt ? (
                            <div className="muted" style={{ fontSize: 12 }}>
                              {formatDate(r.completedAt)}
                              {r.completedBy ? ` by ${r.completedBy}` : ""}
                            </div>
                          ) : null}
                        </td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          <button type="button" className="btn sm" onClick={() => open(r.sourceId)}>
                            {r.status === "completed" ? "View report" : "Open"}
                          </button>{" "}
                          {r.canUndo && canChange ? (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => undo(r.sourceId)}
                            >
                              <RotateCcw size={13} /> Undo
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}

      {startFor ? (
        <StartModal
          account={startFor}
          onClose={() => setStartFor(null)}
          onStarted={async (id) => {
            await qc.invalidateQueries({ queryKey: ["reconciliations"] });
            setStartFor(null);
            open(id);
          }}
        />
      ) : null}
    </>
  );
}

function StartModal({
  account,
  onClose,
  onStarted,
}: {
  account: ListResponse["accounts"][number];
  onClose: () => void;
  onStarted: (id: string) => void;
}) {
  const toast = useToast();
  const first = account.lastReconciledDate === null;
  const [endDate, setEndDate] = useState("");
  const [ending, setEnding] = useState("");
  const [startDate, setStartDate] = useState("");
  const [opening, setOpening] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const res = await apiSend<Detail>(BASE, "POST", {
        bankConnectionSourceId: account.sourceId,
        statementEndDate: endDate,
        endingBalance: ending,
        ...(first ? { statementStartDate: startDate || null, openingBalance: opening || "0" } : {}),
      });
      onStarted(res.reconciliation.sourceId);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Reconcile ${accountLabel(account)}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !endDate || ending.trim() === ""}
            onClick={submit}
          >
            {busy ? "Starting…" : "Start reconciling"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        {first ? (
          <>
            <DateField label="Statement start date" value={startDate} onChange={setStartDate} />
            <AmountField
              currency={account.currencyCode}
              label={account.creditAccount ? "Opening balance owed" : "Opening balance"}
              value={opening}
              onChange={setOpening}
              placeholder="0.00"
            />
          </>
        ) : (
          <Field label="Opening balance" full>
            <div className="muted">
              {money(account.lastEndingBalance ?? 0, account.currencyCode)}, the ending balance of
              the statement reconciled to {formatDate(account.lastReconciledDate)}.
            </div>
          </Field>
        )}
        <DateField label="Statement end date" value={endDate} onChange={setEndDate} required />
        <AmountField
          currency={account.currencyCode}
          label={account.creditAccount ? "Statement balance owed" : "Statement ending balance"}
          value={ending}
          onChange={setEnding}
          placeholder="0.00"
          required
        />
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// One reconciliation
// ---------------------------------------------------------------------------

export function ReconciliationDetailPage({ reconciliationId }: { reconciliationId: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canChange = useCanChange();
  const key = ["reconciliation", reconciliationId];
  const url = `${BASE}/${encodeURIComponent(reconciliationId)}`;
  const q = useQuery({ queryKey: key, queryFn: () => apiGet<Detail>(url) });
  const [busy, setBusy] = useState(false);
  const [matchTx, setMatchTx] = useState<Tx | null>(null);
  const [form, setForm] = useState<Record<string, string> | null>(null);

  const run = async (fn: () => Promise<Detail | unknown>, success?: string) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res && typeof res === "object" && "reconciliation" in res) qc.setQueryData(key, res);
      else await qc.invalidateQueries({ queryKey: key });
      await qc.invalidateQueries({ queryKey: ["reconciliations"] });
      if (success) toast(success, "success");
      return true;
    } catch (err) {
      toast(errorMessage(err), "error");
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (q.isLoading) return <div className="card pad muted">Loading…</div>;
  if (q.isError || !q.data)
    return (
      <div className="card pad" style={{ color: "#b91c1c" }}>
        Couldn't load this reconciliation: {errorMessage(q.error)}
      </div>
    );

  const { reconciliation: rec, account, summary, transactions } = q.data;
  const cur = rec.currencyCode;
  const editable = rec.status === "in_progress" && canChange;
  const inLabel = account.creditAccount ? "Payments and credits" : "Deposits";
  const outLabel = account.creditAccount ? "Charges" : "Withdrawals";

  const clear = (ids: string[], cleared: boolean) =>
    run(() => apiSend<Detail>(`${url}/clear`, "POST", { transactionSourceIds: ids, cleared }));

  const allIds = transactions.map((t) => t.sourceId);
  const allCleared = transactions.length > 0 && transactions.every((t) => t.cleared);

  const saveForm = async () => {
    if (!form) return;
    const body: Record<string, string | null> = {
      statementEndDate: form.statementEndDate,
      endingBalance: form.endingBalance,
    };
    if (rec.isFirst) {
      body.openingBalance = form.openingBalance;
      body.statementStartDate = form.statementStartDate || null;
    }
    if (await run(() => apiSend<Detail>(url, "PATCH", body), "Statement updated")) setForm(null);
  };

  return (
    <>
      <PageHeader
        title={`${rec.status === "completed" ? "Reconciliation report" : "Reconcile"}: ${accountLabel(account)}`}
        description={`Statement ${period(rec)} · ${cur}`}
        back={
          <Link to="/banking/reconcile" className="muted" style={{ fontSize: 13 }}>
            ← Bank Reconciliation
          </Link>
        }
        actions={
          rec.status === "completed" ? (
            <>
              <button type="button" className="btn" onClick={() => window.print()}>
                <Printer size={15} /> Print report
              </button>
              {rec.canUndo && canChange ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    window.confirm("Undo this reconciliation? Its transactions are unlocked.") &&
                    run(() => apiSend<Detail>(`${url}/undo`, "POST"), "Reconciliation undone")
                  }
                >
                  <RotateCcw size={15} /> Undo
                </button>
              ) : null}
            </>
          ) : editable ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={async () => {
                  if (!window.confirm("Delete this reconciliation in progress?")) return;
                  if (await run(() => apiSend(url, "DELETE")))
                    navigate({ to: "/banking/reconcile" });
                }}
              >
                Delete
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={busy || !summary.balanced}
                title={summary.balanced ? undefined : "The difference must be zero to finish"}
                onClick={() =>
                  run(() => apiSend<Detail>(`${url}/finish`, "POST"), "Reconciliation finished")
                }
              >
                <CheckCircle2 size={15} /> Finish reconciliation
              </button>
            </>
          ) : null
        }
      />

      <section className="card pad" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <StatusBadge status={rec.status === "completed" ? "Reconciled" : "In progress"} />
          <span className="muted" style={{ fontSize: 13 }}>
            {rec.status === "completed"
              ? `Finished ${formatDate(rec.completedAt)}${rec.completedBy ? ` by ${rec.completedBy}` : ""}`
              : `Started ${formatDate(rec.createdAt)}${rec.createdBy ? ` by ${rec.createdBy}` : ""}`}
          </span>
          {editable && !form ? (
            <button
              type="button"
              className="btn sm"
              style={{ marginLeft: "auto" }}
              onClick={() =>
                setForm({
                  statementEndDate: rec.statementEndDate,
                  endingBalance: summary.endingBalance,
                  openingBalance: summary.openingBalance,
                  statementStartDate: rec.statementStartDate ?? "",
                })
              }
            >
              Edit statement
            </button>
          ) : null}
        </div>
        {form ? (
          <div className="form-grid" style={{ marginBottom: 12 }}>
            {rec.isFirst ? (
              <>
                <DateField
                  label="Statement start date"
                  value={form.statementStartDate}
                  onChange={(v) => setForm({ ...form, statementStartDate: v })}
                />
                <AmountField
                  currency={cur}
                  label="Opening balance"
                  value={form.openingBalance}
                  onChange={(v) => setForm({ ...form, openingBalance: v })}
                />
              </>
            ) : null}
            <DateField
              label="Statement end date"
              value={form.statementEndDate}
              onChange={(v) => setForm({ ...form, statementEndDate: v })}
            />
            <AmountField
              currency={cur}
              label="Statement ending balance"
              value={form.endingBalance}
              onChange={(v) => setForm({ ...form, endingBalance: v })}
            />
            <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
              <button type="button" className="btn" onClick={() => setForm(null)}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={busy} onClick={saveForm}>
                Save
              </button>
            </div>
          </div>
        ) : null}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
            gap: 12,
          }}
        >
          <Figure label="Opening balance" value={money(summary.openingBalance, cur)} />
          <Figure label={`+ ${inLabel} cleared`} value={money(summary.clearedDeposits, cur)} />
          <Figure label={`− ${outLabel} cleared`} value={money(summary.clearedWithdrawals, cur)} />
          <Figure label="Cleared balance" value={money(summary.clearedBalance, cur)} />
          <Figure label="Statement ending balance" value={money(summary.endingBalance, cur)} />
          <Figure
            label="Difference"
            value={money(summary.difference, cur)}
            tone={summary.balanced ? "good" : "bad"}
          />
        </div>
        {rec.status === "in_progress" && summary.unmatchedClearedCount > 0 ? (
          <p className="muted" style={{ fontSize: 12.5, margin: "12px 0 0" }}>
            {summary.unmatchedClearedCount} cleared transaction
            {summary.unmatchedClearedCount === 1 ? " is" : "s are"} not matched yet. Match each one
            to a record, or mark it as a transfer, owner's equity or loan, before finishing.
          </p>
        ) : null}
      </section>

      <section className="card">
        {transactions.length === 0 ? (
          <div className="muted" style={{ padding: "20px 24px" }}>
            No transactions for this account on or before {formatDate(rec.statementEndDate)} are
            left to reconcile.
          </div>
        ) : (
          <table className="tbl" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th style={{ width: 36 }}>
                  {editable ? (
                    <input
                      type="checkbox"
                      aria-label="Tick all"
                      checked={allCleared}
                      disabled={busy}
                      onChange={() => clear(allIds, !allCleared)}
                    />
                  ) : null}
                </th>
                <th>Date</th>
                <th>Description</th>
                <th>In the books</th>
                <th style={{ textAlign: "right" }}>{inLabel}</th>
                <th style={{ textAlign: "right" }}>{outLabel}</th>
              </tr>
            </thead>
            <tbody>
              {transactions.map((tx) => {
                const amount = Number(tx.amount);
                return (
                  <tr key={tx.sourceId}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Cleared: ${tx.merchant}`}
                        checked={tx.cleared}
                        disabled={!editable || busy}
                        onChange={() => clear([tx.sourceId], !tx.cleared)}
                      />
                    </td>
                    <td>{formatDate(tx.date)}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{tx.merchant || "—"}</div>
                      {tx.description && tx.description !== tx.merchant ? (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {tx.description}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      {tx.match ? (
                        <span style={{ fontSize: 13 }}>{tx.match.label}</span>
                      ) : (
                        <StatusBadge status="Unmatched" />
                      )}{" "}
                      {editable ? (
                        <button type="button" className="btn sm" onClick={() => setMatchTx(tx)}>
                          {tx.match ? "Change" : "Match"}
                        </button>
                      ) : null}
                    </td>
                    <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                      {amount < 0 ? money(Math.abs(amount), cur) : ""}
                    </td>
                    <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                      {amount >= 0 ? money(amount, cur) : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {matchTx ? (
        <MatchModal
          tx={matchTx}
          onClose={() => setMatchTx(null)}
          onDone={async (message) => {
            setMatchTx(null);
            await qc.invalidateQueries({ queryKey: key });
            await qc.invalidateQueries({ queryKey: ["resources", "bankTransactions"] });
            await qc.invalidateQueries({ queryKey: ["expenses"] });
            toast(message, "success");
          }}
        />
      ) : null}
    </>
  );
}

function DateField({
  label,
  value,
  onChange,
  required,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
}) {
  return (
    <Field label={label} required={required}>
      <input
        className="input"
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function AmountField({
  label,
  value,
  onChange,
  currency,
  required,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  currency?: string;
  placeholder?: string;
  required?: boolean;
}) {
  return (
    <Field label={label} required={required}>
      <MoneyInput value={value} onChange={onChange} currency={currency} />
    </Field>
  );
}

function Figure({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" }) {
  return (
    <div>
      <div className="muted" style={{ fontSize: 12 }}>
        {label}
      </div>
      <div
        style={{
          fontWeight: 700,
          fontSize: 17,
          fontVariantNumeric: "tabular-nums",
          color: tone === "good" ? "#15803d" : tone === "bad" ? "#b91c1c" : "var(--ui-navy)",
        }}
      >
        {value}
      </div>
    </div>
  );
}

type Candidate = { type: string; sourceId: string; date: string; label: string; amount: string };

const MARKS: Array<{ type: string; label: string }> = [
  { type: "transfer", label: "Transfer" },
  { type: "owner_equity", label: "Owner's equity" },
  { type: "loan", label: "Loan" },
];

function MatchModal({
  tx,
  onClose,
  onDone,
}: {
  tx: Tx;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const toast = useToast();
  const txUrl = `/api/banking/transactions/${encodeURIComponent(tx.sourceId)}`;
  const q = useQuery({
    queryKey: ["bank-tx-candidates", tx.sourceId],
    queryFn: () => apiGet<{ candidates: Candidate[] }>(`${txUrl}/match`),
  });
  const [busy, setBusy] = useState(false);

  const send = async (path: string, body: unknown, message: string) => {
    setBusy(true);
    try {
      const res = await apiSend<{ deletedExpenseSourceId?: string | null }>(path, "POST", body);
      onDone(
        res.deletedExpenseSourceId
          ? `${message}. The expense imported for it was deleted.`
          : message,
      );
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const amount = Number(tx.amount);
  return (
    <Modal
      title={`Match ${tx.merchant || "transaction"}`}
      onClose={onClose}
      footer={
        <>
          {tx.match ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => send(`${txUrl}/unmatch`, undefined, "Transaction unmatched")}
            >
              Unmatch
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        {formatDate(tx.date)} · {amount < 0 ? "Money in" : "Money out"}{" "}
        {money(Math.abs(amount), tx.currencyCode)}
        {tx.match ? ` · Now: ${tx.match.label}` : ""}
      </p>
      <h4 style={{ margin: "8px 0" }}>Records with the same amount</h4>
      {q.isLoading ? (
        <div className="muted">Looking for records…</div>
      ) : (q.data?.candidates ?? []).length === 0 ? (
        <div className="muted" style={{ fontSize: 13 }}>
          No unmatched{" "}
          {amount < 0
            ? "payment, other income or tax refund"
            : "expense, bill payment or tax payment"}{" "}
          of this amount within 90 days. Record it first, then match it here.
        </div>
      ) : (
        <table className="tbl" style={{ width: "100%" }}>
          <tbody>
            {(q.data?.candidates ?? []).map((c) => (
              <tr key={`${c.type}-${c.sourceId}`}>
                <td>{formatDate(c.date)}</td>
                <td>{c.label}</td>
                <td style={{ textAlign: "right" }}>{money(c.amount, tx.currencyCode)}</td>
                <td style={{ textAlign: "right" }}>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busy}
                    onClick={() =>
                      send(`${txUrl}/match`, { type: c.type, sourceId: c.sourceId }, "Matched")
                    }
                  >
                    Match
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h4 style={{ margin: "16px 0 8px" }}>Or mark it as</h4>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {MARKS.map((m) => (
          <button
            key={m.type}
            type="button"
            className="btn sm"
            disabled={busy || tx.match?.type === m.type}
            onClick={() =>
              send(`${txUrl}/match`, { type: m.type }, `Marked as ${m.label.toLowerCase()}`)
            }
          >
            {m.label}
          </button>
        ))}
      </div>
    </Modal>
  );
}
