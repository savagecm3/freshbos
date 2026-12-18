/**
 * Settings → Webhooks (`/settings/webhooks`), for owners and admins.
 *
 * Add a webhook (a public https URL and the events to send it), see its delivery log, redeliver an
 * event, send a test event, roll its signing secret, turn it off or delete it. The signing secret is
 * shown once, when the webhook is created or its secret is rolled.
 *
 * API: /api/integrations/webhooks (src/server/ops/webhooks.ts). Guide: docs/webhooks.md.
 */
import { Fragment, useState } from "react";
import type { FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Copy, Plus, RotateCcw, Send, Trash2 } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { WEBHOOK_ACTIONS, WEBHOOK_RESOURCES } from "../../shared/webhook-events";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { WEBHOOKS_GUIDE_URL } from "../lib/docs-links";
import { Loading } from "../components/ui";
import { useToast } from "../components/toast";
import { useSession } from "../lib/session";

type DeliveryStatus = "pending" | "sending" | "succeeded" | "failed";

type Webhook = {
  id: string;
  url: string;
  description: string;
  events: string[];
  active: boolean;
  actingFor: { name: string; active: boolean };
  createdAt: string;
  updatedAt: string;
  lastDelivery: { status: DeliveryStatus; at: string; responseStatus: number | null } | null;
  pending: number;
  failedLast24h: number;
};

type WebhookList = {
  data: Webhook[];
  signatureHeader: string;
  maxAttempts: number;
  logRetentionDays: number;
  encryption: boolean;
};

type Delivery = {
  id: string;
  eventId: string;
  event: string;
  objectId: string | null;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  responseStatus: number | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number | null;
  redeliveryOf: string | null;
  createdAt: string;
  payload: unknown;
};

const LIST_KEY = ["webhooks"] as const;
const deliveriesKey = (id: string) => ["webhooks", id, "deliveries"] as const;

const STATUS_LABEL: Record<DeliveryStatus, string> = {
  pending: "Queued",
  sending: "Sending",
  succeeded: "Delivered",
  failed: "Failed",
};

const STATUS_COLOR: Record<DeliveryStatus, string> = {
  pending: "#8a6100",
  sending: "#8a6100",
  succeeded: "#1f7a1f",
  failed: "#b91c1c",
};

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      });
}

function SecretBox({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="notice" role="status" style={{ display: "grid", gap: 8 }}>
      <strong>Copy the signing secret now. It won't be shown again.</strong>
      <div style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
        <code
          style={{
            flex: 1,
            minWidth: 0,
            padding: "8px 10px",
            background: "var(--surface-subtle, #f6f8fa)",
            border: "1px solid var(--border, #d8dee4)",
            borderRadius: 6,
            fontSize: 13,
            wordBreak: "break-all",
          }}
        >
          {secret}
        </code>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(secret);
              setCopied(true);
            } catch {
              // Clipboard API unavailable
            }
          }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div>
        <button type="button" className="btn btn-secondary" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

/** URL, description and the event checkboxes, for adding or editing a webhook. */
function WebhookForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial?: Pick<Webhook, "url" | "description" | "events">;
  submitLabel: string;
  onSubmit: (values: { url: string; description: string; events: string[] }) => Promise<void>;
  onCancel?: () => void;
}) {
  const [url, setUrl] = useState(initial?.url ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [events, setEvents] = useState<Set<string>>(new Set(initial?.events ?? []));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (names: string[], on: boolean) =>
    setEvents((prev) => {
      const next = new Set(prev);
      for (const n of names) {
        if (on) next.add(n);
        else next.delete(n);
      }
      return next;
    });
  const allNames = WEBHOOK_RESOURCES.flatMap((r) => WEBHOOK_ACTIONS.map((a) => `${r.noun}.${a}`));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!events.size) {
      setError("Choose at least one event.");
      return;
    }
    setSaving(true);
    try {
      await onSubmit({ url: url.trim(), description: description.trim(), events: [...events] });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} style={{ display: "grid", gap: 12 }}>
      <label style={{ display: "grid", gap: 4 }}>
        <span style={{ fontWeight: 600, fontSize: 13.5 }}>Endpoint URL</span>
        <input
          className="input"
          type="url"
          required
          placeholder="https://hooks.example.com/freshbos"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <span className="muted" style={{ fontSize: 12.5 }}>
          A public https address. Redirects aren't followed, and private or local addresses are
          refused.
        </span>
      </label>
      <label style={{ display: "grid", gap: 4 }}>
        <span style={{ fontWeight: 600, fontSize: 13.5 }}>Description (optional)</span>
        <input
          className="input"
          maxLength={200}
          placeholder="Zapier: new invoices to the team sheet"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 6 }}>
        <legend style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 6 }}>Events</legend>
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13.5 }}>
          <input
            type="checkbox"
            checked={events.size === allNames.length}
            onChange={(e) => toggle(allNames, e.target.checked)}
          />
          All events
        </label>
        <div className="table-wrap">
          <table className="tbl" style={{ fontSize: 13.5, minWidth: 420 }}>
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>Record</th>
                {WEBHOOK_ACTIONS.map((a) => (
                  <th key={a} style={{ textAlign: "center", textTransform: "capitalize" }}>
                    {a}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {WEBHOOK_RESOURCES.map((r) => (
                <tr key={r.noun}>
                  <td>
                    {r.label} <code style={{ fontSize: 11.5 }}>{r.noun}</code>
                  </td>
                  {WEBHOOK_ACTIONS.map((a) => {
                    const name = `${r.noun}.${a}`;
                    return (
                      <td key={a} style={{ textAlign: "center" }}>
                        <input
                          type="checkbox"
                          aria-label={name}
                          checked={events.has(name)}
                          onChange={(e) => toggle([name], e.target.checked)}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </fieldset>
      {error ? (
        <div className="notice warn" role="alert">
          {error}
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? "Saving…" : submitLabel}
        </button>
        {onCancel ? (
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

function DeliveryLog({ webhook }: { webhook: Webhook }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: deliveriesKey(webhook.id),
    queryFn: () =>
      apiGet<{ data: Delivery[] }>(
        `/api/integrations/webhooks/${encodeURIComponent(webhook.id)}/deliveries`,
      ),
    refetchInterval: (q) =>
      q.state.data?.data.some((d) => d.status === "pending" || d.status === "sending")
        ? 5000
        : false,
  });

  const redeliver = async (d: Delivery) => {
    try {
      await apiSend(
        `/api/integrations/webhook-deliveries/${encodeURIComponent(d.id)}/redeliver`,
        "POST",
      );
      toast("Queued for redelivery", "success");
      await qc.invalidateQueries({ queryKey: deliveriesKey(webhook.id) });
      await qc.invalidateQueries({ queryKey: LIST_KEY });
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };

  if (isLoading) return <Loading />;
  if (error)
    return (
      <div className="notice warn" role="alert">
        {errorMessage(error, "Couldn't load the delivery log.")}
      </div>
    );
  const rows = data?.data ?? [];
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: 13.5 }}>Recent deliveries</strong>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => refetch()}
          disabled={isFetching}
        >
          Refresh
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          Nothing sent yet. Send a test event, or change a record this webhook listens to.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="tbl" style={{ fontSize: 13 }}>
            <thead>
              <tr>
                <th style={{ textAlign: "left" }}>Event</th>
                <th style={{ textAlign: "left" }}>Status</th>
                <th style={{ textAlign: "left" }}>Response</th>
                <th style={{ textAlign: "left" }}>Attempts</th>
                <th style={{ textAlign: "left" }}>Queued</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <Fragment key={d.id}>
                  <tr>
                    <td>
                      <button
                        type="button"
                        onClick={() => setOpen(open === d.id ? null : d.id)}
                        aria-expanded={open === d.id}
                        style={{
                          background: "none",
                          border: 0,
                          padding: 0,
                          color: "var(--accent)",
                          cursor: "pointer",
                        }}
                      >
                        <code>{d.event}</code>
                      </button>
                      {d.redeliveryOf ? (
                        <span className="muted" style={{ fontSize: 11.5 }}>
                          {" "}
                          (redelivery)
                        </span>
                      ) : null}
                    </td>
                    <td style={{ color: STATUS_COLOR[d.status], fontWeight: 600 }}>
                      {STATUS_LABEL[d.status]}
                      {d.status === "pending" && d.attempts > 0 && d.nextAttemptAt ? (
                        <span className="muted" style={{ fontWeight: 400 }}>
                          {" "}
                          · retry {formatWhen(d.nextAttemptAt)}
                        </span>
                      ) : null}
                    </td>
                    <td>{d.responseStatus ?? (d.error ? "—" : "")}</td>
                    <td>{d.attempts}</td>
                    <td>{formatWhen(d.createdAt)}</td>
                    <td style={{ textAlign: "right" }}>
                      {d.status === "succeeded" || d.status === "failed" ? (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: "2px 8px", fontSize: 12 }}
                          onClick={() => redeliver(d)}
                          disabled={!webhook.active}
                        >
                          <RotateCcw size={12} /> Redeliver
                        </button>
                      ) : null}
                    </td>
                  </tr>
                  {open === d.id ? (
                    <tr>
                      <td colSpan={6}>
                        <div style={{ display: "grid", gap: 6 }}>
                          <div className="muted" style={{ fontSize: 12 }}>
                            Event id <code>{d.eventId}</code> · Delivery <code>{d.id}</code>
                            {d.durationMs !== null ? ` · ${d.durationMs} ms` : ""}
                          </div>
                          {d.error ? (
                            <div style={{ color: "#b91c1c", fontSize: 12.5 }}>{d.error}</div>
                          ) : null}
                          {d.responseBody ? (
                            <pre style={{ margin: 0, fontSize: 12, whiteSpace: "pre-wrap" }}>
                              {d.responseBody}
                            </pre>
                          ) : null}
                          <pre
                            style={{
                              margin: 0,
                              padding: 10,
                              fontSize: 12,
                              maxHeight: 320,
                              overflow: "auto",
                              background: "var(--surface-subtle, #f6f8fa)",
                              borderRadius: 6,
                            }}
                          >
                            {JSON.stringify(d.payload, null, 2)}
                          </pre>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function WebhookCard({ webhook, onSecret }: { webhook: Webhook; onSecret: (s: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = `/api/integrations/webhooks/${encodeURIComponent(webhook.id)}`;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: LIST_KEY });
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        border: "1px solid var(--border, #d8dee4)",
        borderRadius: 8,
        padding: 14,
        display: "grid",
        gap: 10,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 10 }}>
        <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <code style={{ wordBreak: "break-all", fontSize: 13 }}>{webhook.url}</code>
            <span className="badge">{webhook.active ? "On" : "Off"}</span>
          </div>
          {webhook.description ? <div style={{ fontSize: 13.5 }}>{webhook.description}</div> : null}
          <div className="muted" style={{ fontSize: 12 }}>
            {webhook.events.length} {webhook.events.length === 1 ? "event" : "events"} · Sends what{" "}
            {webhook.actingFor.name} can see
            {webhook.lastDelivery
              ? ` · Last delivery ${STATUS_LABEL[webhook.lastDelivery.status].toLowerCase()} ${formatWhen(webhook.lastDelivery.at)}`
              : ""}
            {webhook.pending ? ` · ${webhook.pending} queued` : ""}
            {webhook.failedLast24h ? ` · ${webhook.failedLast24h} failed today` : ""}
          </div>
          {!webhook.actingFor.active ? (
            <div style={{ color: "#b91c1c", fontSize: 12.5 }}>
              {webhook.actingFor.name} is no longer an active owner or admin, so nothing is sent.
              Save the webhook to make it act for you.
            </div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "flex-start" }}>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy || !webhook.active}
            onClick={() =>
              run(async () => {
                await apiSend(`${base}/test`, "POST");
                toast("Test event queued", "success");
                setShowLog(true);
                await qc.invalidateQueries({ queryKey: deliveriesKey(webhook.id) });
              })
            }
          >
            <Send size={13} /> Send test
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowLog((v) => !v)}
            aria-expanded={showLog}
          >
            Deliveries
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => setEditing((v) => !v)}>
            Edit
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await apiSend(base, "PUT", { active: !webhook.active });
                toast(webhook.active ? "Webhook turned off" : "Webhook turned on", "success");
              })
            }
          >
            {webhook.active ? "Turn off" : "Turn on"}
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            onClick={() => {
              if (
                !window.confirm(
                  "Roll the signing secret? The old secret stops working right away, so update your receiver too.",
                )
              )
                return;
              void run(async () => {
                const res = await apiSend<{ secret: string }>(`${base}/roll-secret`, "POST");
                onSecret(res.secret);
              });
            }}
          >
            Roll secret
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            aria-label="Delete webhook"
            onClick={() => {
              if (!window.confirm("Delete this webhook and its delivery log?")) return;
              void run(async () => {
                await apiSend(base, "DELETE");
                toast("Webhook deleted", "success");
              });
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      {editing ? (
        <WebhookForm
          initial={webhook}
          submitLabel="Save webhook"
          onCancel={() => setEditing(false)}
          onSubmit={async (values) => {
            await apiSend(base, "PUT", values);
            await qc.invalidateQueries({ queryKey: LIST_KEY });
            setEditing(false);
            toast("Webhook saved", "success");
          }}
        />
      ) : null}
      {showLog ? <DeliveryLog webhook={webhook} /> : null}
    </div>
  );
}

export function WebhooksSettingsPage() {
  const session = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const level = session.state?.permissions.level ?? 0;
  const allowed = level >= ROLE_DEFINITIONS.admin.level;
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: LIST_KEY,
    queryFn: () => apiGet<WebhookList>("/api/integrations/webhooks"),
    enabled: allowed,
  });

  if (!allowed) {
    return (
      <div className="card pad" style={{ maxWidth: 720 }}>
        Only owners and admins can manage webhooks.
      </div>
    );
  }
  if (isLoading) return <Loading />;
  const hooks = data?.data ?? [];

  return (
    <div
      style={{
        maxWidth: 900,
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gap: 20,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <Link
          to="/settings"
          className="btn btn-secondary"
          style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
        >
          <ArrowLeft size={14} /> Settings
        </Link>
        <div style={{ minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: 22 }}>Webhooks</h1>
          <p className="muted" style={{ margin: "2px 0 0", fontSize: 13.5 }}>
            Tell Zapier, Make, n8n or your own app when records are created, changed or deleted.
          </p>
        </div>
      </div>

      {error ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load webhooks.")}
        </div>
      ) : null}

      <section
        className="card"
        style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
      >
        <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
          {APP_NAME} sends a JSON <code>POST</code> for each event, signed with the webhook's secret
          in the <code>{data?.signatureHeader ?? "Freshbos-Signature"}</code> header (HMAC-SHA256 of
          the timestamp and the body). A delivery that doesn't get a 2xx answer is retried with
          backoff, up to {data?.maxAttempts ?? 8} attempts over about two days. The log keeps{" "}
          {data?.logRetentionDays ?? 30} days.{" "}
          <a href={WEBHOOKS_GUIDE_URL} target="_blank" rel="noreferrer">
            Webhooks guide
          </a>
          .
        </p>
        {data && !data.encryption ? (
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            SETTINGS_ENCRYPTION_KEY isn't set, so signing secrets are stored unencrypted.
          </p>
        ) : null}
        {secret ? <SecretBox secret={secret} onDone={() => setSecret(null)} /> : null}
        {hooks.length === 0 && !adding ? (
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            No webhooks yet.
          </p>
        ) : null}
        {hooks.map((h) => (
          <WebhookCard key={h.id} webhook={h} onSecret={setSecret} />
        ))}
        {adding ? (
          <div style={{ border: "1px solid var(--border, #d8dee4)", borderRadius: 8, padding: 14 }}>
            <WebhookForm
              submitLabel="Add webhook"
              onCancel={() => setAdding(false)}
              onSubmit={async (values) => {
                const res = await apiSend<{ secret: string }>(
                  "/api/integrations/webhooks",
                  "POST",
                  values,
                );
                setSecret(res.secret);
                setAdding(false);
                await qc.invalidateQueries({ queryKey: LIST_KEY });
                toast("Webhook added", "success");
              }}
            />
          </div>
        ) : (
          <div>
            <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
              <Plus size={14} /> Add webhook
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
