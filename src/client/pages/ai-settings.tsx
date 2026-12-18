/**
 * Settings → AI categorization (`/settings/ai`).
 *
 * Choose a decision model (Cloudflare Workers AI needs no key; the others take an API key), test it
 * against expenses you already categorized, run it on uncategorized expenses, and review the
 * suggestions it wasn't confident enough to apply. Server: src/server/ai, /api/expenses/ai/*.
 *
 * Background categorization sends expenses to a third party, so it is off until the owner turns it
 * on here, after a successful test and an explicit acknowledgement of what is sent and to whom.
 * Changing the provider turns it off again (server side, src/server/settings-store.ts).
 */
import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, FlaskConical, Play, Sparkles, X } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, apiSend, errorMessage, useResourceList } from "../lib/api";
import type { GenericRow } from "../lib/api";
import { Loading } from "../components/ui";
import { EXPENSE_CATEGORY_CHANGE_KEYS } from "../lib/expense-query-keys";
import { useToast } from "../components/toast";

type ProviderInfo = {
  id: string;
  label: string;
  needsKey: boolean;
  defaultModel: string;
  models: string[];
  keyHint?: string;
};

type AiStatus = {
  enabled: boolean;
  provider: string | null;
  model: string | null;
  threshold: number;
  auto: boolean;
  problem: string | null;
  pending: number;
  counts: Record<"applied" | "suggested" | "accepted" | "rejected" | "none" | "failed", number>;
  lastError: { message: string; at: string } | null;
  providers: ProviderInfo[];
  workersAiAvailable: boolean;
};

type AiSettings = {
  provider?: string;
  model?: string;
  apiKeySet?: boolean;
  autoApplyThreshold?: number;
  autoCategorize?: boolean;
  receiptScanning?: boolean;
};

type ReceiptScanStatus = {
  available: boolean;
  reason: string | null;
  provider: string | null;
  model: string | null;
};

type Suggestion = {
  expenseSourceId: string;
  vendor: string | null;
  notes: string | null;
  amount: string | null;
  currencyCode: string | null;
  date: string | null;
  categorySourceId: string | null;
  categoryName: string | null;
  probability: number;
  status: string;
};

type AccuracyReport = {
  provider: string;
  model: string;
  sampled: number;
  correct: number;
  accuracy: number;
  averageProbability: number;
  wouldAutoApply: number;
  correctWhenAutoApplied: number;
  averageMs: number;
  items: Array<{
    vendor: string | null;
    actual: string;
    predicted: string;
    probability: number;
    correct: boolean;
  }>;
};

const STATUS_KEY = ["ai-status"] as const;
const SUGGESTIONS_KEY = ["ai-suggestions"] as const;

const pct = (n: number) => `${Math.round(n * 100)}%`;

function money(amount: string | null, currency: string | null) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return amount ?? "";
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency || "USD",
    }).format(n);
  } catch {
    return n.toFixed(2);
  }
}

export function AiSettingsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const statusQuery = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => apiGet<AiStatus>("/api/expenses/ai/status"),
  });
  const settingsQuery = useQuery({
    queryKey: ["settings", "ai"],
    queryFn: () => apiGet<AiSettings>("/api/settings/ai"),
  });
  const suggestionsQuery = useQuery({
    queryKey: SUGGESTIONS_KEY,
    queryFn: () =>
      apiGet<{ items: Suggestion[] }>("/api/expenses/ai/suggestions?status=review").then(
        (r) => r.items,
      ),
  });
  const categoriesQuery = useResourceList<GenericRow>("expenseCategories");
  const scanQuery = useQuery({
    queryKey: ["receipt-scan-status"],
    queryFn: () => apiGet<ReceiptScanStatus>("/api/expenses/scan-receipt"),
  });
  const [scanConsent, setScanConsent] = useState(false);
  const [togglingScan, setTogglingScan] = useState(false);

  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [threshold, setThreshold] = useState(85);
  const [saving, setSaving] = useState(false);
  const [consent, setConsent] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [testing, setTesting] = useState(false);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<AccuracyReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [busyRow, setBusyRow] = useState<string | null>(null);

  useEffect(() => {
    const s = settingsQuery.data;
    if (!s) return;
    setProvider(s.provider ?? "");
    setModel(s.model ?? "");
    setThreshold(Number(s.autoApplyThreshold) > 0 ? Number(s.autoApplyThreshold) : 85);
  }, [settingsQuery.data]);

  const providers = statusQuery.data?.providers ?? [];
  const info = providers.find((p) => p.id === provider);
  const keySaved =
    Boolean(settingsQuery.data?.apiKeySet) && settingsQuery.data?.provider === provider;

  const categories = useMemo(() => {
    const list: Array<{ id: string; name: string }> = [];
    for (const c of categoriesQuery.data ?? []) {
      const id = String(c.sourceId ?? "");
      const name = String((c as Record<string, unknown>).category ?? c.title ?? "");
      // Hidden (archived) and deleted categories aren't offered for expenses.
      if (id && name && Number((c as Record<string, unknown>).visibilityState ?? 0) === 0)
        list.push({ id, name });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [categoriesQuery.data]);

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: STATUS_KEY }),
      qc.invalidateQueries({ queryKey: SUGGESTIONS_KEY }),
      qc.invalidateQueries({ queryKey: ["settings"] }),
      // A run or a review changes expense categories: the expense lists, the dashboard and the
      // rule-based categorizer's stats (Apps → Expense Auto-Categorizer) all read them.
      ...EXPENSE_CATEGORY_CHANGE_KEYS.map((queryKey) => qc.invalidateQueries({ queryKey })),
      qc.invalidateQueries({ queryKey: ["receipt-scan-status"] }),
    ]);

  /** Turns receipt scanning on (after the acknowledgement) or off. */
  const setScanning = async (on: boolean) => {
    setError(null);
    setTogglingScan(true);
    try {
      await apiSend("/api/settings/ai", "PUT", { receiptScanning: on });
      setScanConsent(false);
      await refresh();
      toast(on ? "Receipt scanning is on" : "Receipt scanning is off", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTogglingScan(false);
    }
  };

  const save = async () => {
    setError(null);
    if (info?.needsKey && !apiKey.trim() && !keySaved) {
      setError(`Enter your ${info.keyHint ?? "API key"}.`);
      return;
    }
    setSaving(true);
    try {
      await apiSend("/api/settings/ai", "PUT", {
        provider,
        model: model.trim(),
        autoApplyThreshold: Math.min(100, Math.max(50, Math.round(threshold))),
        // Background categorization is switched on separately, below; a new provider starts with it off.
        // Write-only: "" keeps the saved key; a key for another provider is dropped.
        apiKey: info?.needsKey ? apiKey.trim() : null,
      });
      setApiKey("");
      setReport(null);
      setConsent(false);
      await refresh();
      toast(provider ? "AI categorization saved" : "AI categorization turned off", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  /** Turns background categorization on (after the test and the acknowledgement) or off. */
  const setBackground = async (on: boolean) => {
    setError(null);
    setTogglingAuto(true);
    try {
      await apiSend("/api/settings/ai", "PUT", { autoCategorize: on });
      setConsent(false);
      await refresh();
      toast(on ? "Background categorization is on" : "Background categorization is off", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTogglingAuto(false);
    }
  };

  const runTest = async () => {
    setError(null);
    setTesting(true);
    setReport(null);
    try {
      setReport(await apiSend<AccuracyReport>("/api/expenses/ai/test", "POST", { sampleSize: 20 }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  const runNow = async (retryFailed = false) => {
    setError(null);
    setRunning(true);
    try {
      const res = await apiSend<{ decisions: Array<{ status: string }>; remaining: number }>(
        "/api/expenses/ai/run",
        "POST",
        {
          limit: 100,
          retryFailed,
        },
      );
      const applied = res.decisions.filter((d) => d.status === "applied").length;
      const review = res.decisions.filter(
        (d) => d.status === "suggested" || d.status === "none",
      ).length;
      toast(
        res.decisions.length
          ? `Categorized ${applied} expense(s); ${review} to review${res.remaining ? `, ${res.remaining} still to go` : ""}`
          : "No uncategorized expenses to look at",
        "success",
      );
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  const decideRow = async (s: Suggestion, action: "accept" | "reject") => {
    setBusyRow(s.expenseSourceId);
    setError(null);
    try {
      const categorySourceId = chosen[s.expenseSourceId] || s.categorySourceId;
      if (action === "accept" && !categorySourceId) {
        setError("Pick a category first.");
        return;
      }
      await apiSend(
        `/api/expenses/ai/suggestions/${encodeURIComponent(s.expenseSourceId)}`,
        "POST",
        {
          action,
          ...(action === "accept" ? { categorySourceId } : {}),
        },
      );
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyRow(null);
    }
  };

  const acceptAll = async () => {
    const rows = (suggestionsQuery.data ?? []).filter(
      (s) => chosen[s.expenseSourceId] || s.categorySourceId,
    );
    for (const s of rows) await decideRow(s, "accept");
    if (rows.length) toast(`Accepted ${rows.length} suggestion(s)`, "success");
  };

  if (statusQuery.isLoading || settingsQuery.isLoading) return <Loading />;
  const status = statusQuery.data;
  const suggestions = suggestionsQuery.data ?? [];
  const savedProvider = settingsQuery.data?.provider ?? "";
  const dirty =
    provider !== savedProvider ||
    model.trim() !== (settingsQuery.data?.model ?? "") ||
    Math.round(threshold) !== (Number(settingsQuery.data?.autoApplyThreshold) || 85) ||
    Boolean(apiKey.trim());
  const autoOn = settingsQuery.data?.autoCategorize === true;
  const scanOn = settingsQuery.data?.receiptScanning === true;
  const savedInfo = providers.find((p) => p.id === savedProvider);
  /** Who receives the expenses, in words. */
  const recipient =
    savedProvider === "cloudflare"
      ? "Cloudflare Workers AI, on your own Cloudflare account"
      : savedInfo
        ? `${savedInfo.label}, using your API key`
        : "the AI provider";

  return (
    <div style={{ maxWidth: 900, display: "grid", gap: 20 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Link
          to="/settings"
          className="btn btn-secondary"
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <ArrowLeft size={14} /> Settings
        </Link>
        <div>
          <h1 style={{ margin: 0, fontSize: 22 }}>AI Categorization</h1>
          <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
            Categorize expenses the rules can't place, with a decision model that picks from your
            own categories.
          </p>
        </div>
      </div>

      {error ? (
        <div className="notice warn" role="alert">
          {error}
        </div>
      ) : null}

      <section className="card" style={{ padding: 20, display: "grid", gap: 14 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Model</h2>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
            <span>Provider</span>
            <select
              className="input"
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value);
                setModel("");
                setApiKey("");
                // Errors and test results were about the previous provider.
                setError(null);
                setReport(null);
                setConsent(false);
              }}
            >
              <option value="">Off</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                  {p.needsKey ? "" : " (no API key)"}
                </option>
              ))}
            </select>
          </label>
          {info ? (
            <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
              <span>Model</span>
              <input
                className="input"
                list="ai-models"
                placeholder={info.defaultModel}
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
              <datalist id="ai-models">
                {info.models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
          ) : null}
        </div>

        {info?.needsKey ? (
          <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
            <span>
              {info.keyHint ?? "API key"}{" "}
              {keySaved ? (
                <span className="muted">(saved; enter a new one to replace it)</span>
              ) : null}
            </span>
            <input
              className="input"
              type="password"
              autoComplete="off"
              placeholder={keySaved ? "••••••••••••" : ""}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        ) : null}

        {provider === "cloudflare" ? (
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            Runs on your Cloudflare account through the Worker&apos;s <code>AI</code> binding: no
            key needed. Cloudflare&apos;s own Clef models work out of the box. Third-party models on
            Workers AI (such as <code>typesafe/jev-1.14.0</code>) are billed through AI Gateway and
            need AI Gateway credits.
            {status && !status.workersAiAvailable ? " This Worker has no AI binding." : ""}
          </p>
        ) : null}

        {provider ? (
          <label style={{ display: "grid", gap: 4, fontSize: 13, maxWidth: 420 }}>
            <span>
              Apply a category automatically when the model is at least {Math.round(threshold)}%
              sure
            </span>
            <input
              type="range"
              min={50}
              max={100}
              step={1}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
            />
          </label>
        ) : null}

        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          Saving doesn&apos;t send anything. Expenses go to the model only when you test it, click
          &ldquo;Categorize uncategorized now&rdquo;, or turn on background categorization below.
          Only the merchant, the description (with card and account numbers removed), the amount,
          currency and date are sent. Client names, notes about clients and account details never
          leave {APP_NAME}. Expenses your own rules already categorize are never sent.
        </p>

        <div style={{ display: "flex", gap: 10 }}>
          <button type="button" className="btn primary" onClick={save} disabled={saving || !dirty}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </section>

      {status?.enabled ? (
        <>
          <section className="card" style={{ padding: 20, display: "grid", gap: 12 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <h2 style={{ margin: 0, fontSize: 16 }}>Test on your data</h2>
              <button
                type="button"
                className="btn"
                onClick={runTest}
                disabled={testing || Boolean(status.problem) || dirty}
              >
                <FlaskConical size={14} /> {testing ? "Testing…" : "Test on 20 expenses"}
              </button>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              Asks the model about recent expenses you already categorized (one per merchant) and
              compares its answers with yours. Nothing is changed.
            </p>
            {report ? (
              <div style={{ display: "grid", gap: 10 }}>
                <div style={{ display: "flex", gap: 24, flexWrap: "wrap", fontSize: 14 }}>
                  <div>
                    <strong style={{ fontSize: 22 }}>{pct(report.accuracy)}</strong> correct (
                    {report.correct}/{report.sampled})
                  </div>
                  <div>
                    At {Math.round(threshold)}%: <strong>{report.wouldAutoApply}</strong> applied
                    automatically, <strong>{report.correctWhenAutoApplied}</strong> of them correct
                  </div>
                  <div className="muted">
                    ~{report.averageMs} ms each · {report.model}
                  </div>
                </div>
                <table className="tbl" style={{ fontSize: 13, textAlign: "left" }}>
                  <thead>
                    <tr>
                      <th />
                      <th>Merchant</th>
                      <th>Your category</th>
                      <th>Model</th>
                      <th style={{ textAlign: "right" }}>Sure</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.items.map((i, idx) => (
                      <tr key={idx}>
                        <td>
                          {i.correct ? (
                            <Check size={14} color="#36a902" />
                          ) : (
                            <X size={14} color="#c0392b" />
                          )}
                        </td>
                        <td>{i.vendor}</td>
                        <td>{i.actual}</td>
                        <td>{i.predicted}</td>
                        <td style={{ textAlign: "right" }}>{pct(i.probability)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>

          <section
            className="card"
            style={{ padding: 20, display: "grid", gap: 12 }}
            aria-labelledby="ai-background-title"
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <h2 id="ai-background-title" style={{ margin: 0, fontSize: 16 }}>
                Background categorization: {autoOn ? "on" : "off"}
              </h2>
              {autoOn ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setBackground(false)}
                  disabled={togglingAuto}
                >
                  {togglingAuto ? "Turning off…" : "Turn off"}
                </button>
              ) : null}
            </div>
            {autoOn ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                New uncategorized expenses are sent to {recipient} as they come in, and categorized
                when the model is at least {Math.round(threshold)}% sure. The rest wait for your
                review below.
              </p>
            ) : (
              <>
                <p style={{ margin: 0, fontSize: 13.5 }}>
                  When it&apos;s on, {APP_NAME} sends every uncategorized expense to{" "}
                  <strong>{recipient}</strong>: <strong>{status.pending}</strong> right away, then
                  each new one as it arrives (bank imports included). For each expense it sends the
                  merchant, the description with card and account numbers removed, the amount,
                  currency and date. The provider&apos;s own terms apply to that data.
                </p>
                {!report ? (
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    Run &ldquo;Test on your data&rdquo; above first, so you know how well this model
                    does before it changes anything.
                  </p>
                ) : null}
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 13.5,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={consent}
                    disabled={!report}
                    onChange={(e) => setConsent(e.target.checked)}
                    style={{ marginTop: 3 }}
                  />
                  <span>I understand that uncategorized expenses will be sent to {recipient}.</span>
                </label>
                <div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setBackground(true)}
                    disabled={
                      !report || !consent || togglingAuto || Boolean(status.problem) || dirty
                    }
                  >
                    {togglingAuto ? "Turning on…" : "Turn on background categorization"}
                  </button>
                </div>
              </>
            )}
          </section>

          <section
            className="card"
            style={{ padding: 20, display: "grid", gap: 12 }}
            aria-labelledby="ai-receipts-title"
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <h2 id="ai-receipts-title" style={{ margin: 0, fontSize: 16 }}>
                Receipt scanning: {scanOn ? "on" : "off"}
              </h2>
              {scanOn ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => setScanning(false)}
                  disabled={togglingScan}
                >
                  {togglingScan ? "Turning off…" : "Turn off"}
                </button>
              ) : null}
            </div>
            {scanOn ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                Receipts you upload in &ldquo;Create Expense from Receipt&rdquo; or email in are
                read by {recipient}
                {scanQuery.data?.model ? (
                  <>
                    {" "}
                    (<code>{scanQuery.data.model}</code>)
                  </>
                ) : null}
                , and the merchant, date, total, tax and currency are filled in for you to review.
                {scanQuery.data?.reason ? ` ${scanQuery.data.reason}` : ""}
              </p>
            ) : (
              <>
                <p style={{ margin: 0, fontSize: 13.5 }}>
                  Fill in new expenses from a photo or PDF of the receipt, like FreshBooks. When
                  it&apos;s on, {APP_NAME} sends each receipt you upload or email in (the whole
                  image or PDF) to <strong>{recipient}</strong> to read the merchant, date, total,
                  tax and currency. The provider&apos;s own terms apply to that data.
                </p>
                {scanQuery.data?.reason && !/turn it on/i.test(scanQuery.data.reason) ? (
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    {scanQuery.data.reason}
                  </p>
                ) : null}
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 13.5,
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={scanConsent}
                    onChange={(e) => setScanConsent(e.target.checked)}
                    style={{ marginTop: 3 }}
                  />
                  <span>I understand that receipts will be sent to {recipient}.</span>
                </label>
                <div>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setScanning(true)}
                    disabled={
                      !scanConsent ||
                      togglingScan ||
                      dirty ||
                      Boolean(scanQuery.data?.reason && !/turn it on/i.test(scanQuery.data.reason))
                    }
                  >
                    {togglingScan ? "Turning on…" : "Turn on receipt scanning"}
                  </button>
                </div>
              </>
            )}
          </section>

          <section className="card" style={{ padding: 20, display: "grid", gap: 12 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <h2 style={{ margin: 0, fontSize: 16 }}>Status</h2>
              <div style={{ display: "flex", gap: 8 }}>
                {status.counts.failed ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => runNow(true)}
                    disabled={running || Boolean(status.problem)}
                  >
                    Retry {status.counts.failed} failed
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => runNow(false)}
                  disabled={running || Boolean(status.problem)}
                >
                  <Play size={14} /> {running ? "Categorizing…" : "Categorize uncategorized now"}
                </button>
              </div>
            </div>
            {status.problem ? <div className="notice warn">{status.problem}</div> : null}
            {status.lastError ? (
              <div className="notice warn">
                Background categorization stopped: {status.lastError.message}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 24, flexWrap: "wrap", fontSize: 14 }}>
              <div>
                <strong>{status.pending}</strong> uncategorized, not yet looked at
              </div>
              <div>
                <strong>{status.counts.applied + status.counts.accepted}</strong> categorized by AI
              </div>
              <div>
                <strong>{status.counts.suggested + status.counts.none}</strong> to review
              </div>
              <div className="muted">
                {status.counts.rejected} rejected · {status.counts.failed} failed
              </div>
            </div>
          </section>

          <section className="card" style={{ padding: 20, display: "grid", gap: 12 }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <h2
                style={{
                  margin: 0,
                  fontSize: 16,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Sparkles size={16} /> Review suggestions
              </h2>
              {suggestions.length ? (
                <button
                  type="button"
                  className="btn"
                  onClick={acceptAll}
                  disabled={busyRow !== null}
                >
                  Accept all shown
                </button>
              ) : null}
            </div>
            {suggestions.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                Nothing to review. Suggestions the model was less than {Math.round(threshold)}% sure
                about show up here.
              </p>
            ) : (
              <table className="tbl" style={{ fontSize: 13, textAlign: "left" }}>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Merchant</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                    <th>Category</th>
                    <th style={{ textAlign: "right" }}>Sure</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {suggestions.map((s) => (
                    <tr key={s.expenseSourceId}>
                      <td>{s.date}</td>
                      <td title={s.notes ?? undefined}>{s.vendor || "—"}</td>
                      <td style={{ textAlign: "right" }}>{money(s.amount, s.currencyCode)}</td>
                      <td>
                        <select
                          className="input"
                          style={{ minWidth: 180 }}
                          value={chosen[s.expenseSourceId] ?? s.categorySourceId ?? ""}
                          onChange={(e) =>
                            setChosen((c) => ({ ...c, [s.expenseSourceId]: e.target.value }))
                          }
                        >
                          <option value="">
                            {s.status === "none" ? "No category fits: pick one" : "Pick a category"}
                          </option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {s.status === "none" ? "—" : pct(s.probability)}
                      </td>
                      <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => decideRow(s, "accept")}
                          disabled={
                            busyRow === s.expenseSourceId ||
                            !(chosen[s.expenseSourceId] || s.categorySourceId)
                          }
                        >
                          <Check size={13} /> Accept
                        </button>{" "}
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => decideRow(s, "reject")}
                          disabled={busyRow === s.expenseSourceId}
                        >
                          <X size={13} /> Skip
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
