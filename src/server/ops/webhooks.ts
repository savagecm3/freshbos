/**
 * Settings → Webhooks: outbound webhooks (src/server/webhooks/webhooks.ts). Owners and admins only:
 * the /api/integrations/* paths aren't in any role's module list, so the RBAC table
 * (src/shared/api-permissions.ts) already denies everyone below admin; each op checks again.
 *
 *   GET    /api/integrations/webhooks                          list
 *   POST   /api/integrations/webhooks                          create (answers the secret once)
 *   PUT    /api/integrations/webhooks/:id                      change URL, events, description, on/off
 *   DELETE /api/integrations/webhooks/:id                      delete (and its delivery log)
 *   POST   /api/integrations/webhooks/:id/roll-secret          new signing secret (answered once)
 *   POST   /api/integrations/webhooks/:id/test                 queue a webhook.test event
 *   GET    /api/integrations/webhooks/:id/deliveries           the delivery log, newest first
 *   POST   /api/integrations/webhook-deliveries/:id/redeliver  send a logged event again
 */
import { z } from "zod";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { normalizeWebhookEvents } from "../../shared/webhook-events";
import { isEncryptionEnabled } from "../security/secret-box";
import { getTeamMemberByUserId } from "../services/auth-service";
import { checkWebhookUrl } from "../webhooks/destination";
import {
  generateWebhookSecret,
  LOG_RETENTION_DAYS,
  MAX_ATTEMPTS,
  newId,
  parseEvents,
  queueRedelivery,
  queueTestDelivery,
  sealWebhookSecret,
  SIGNATURE_HEADER,
  webhookOwner,
} from "../webhooks/webhooks";
import type { DeliveryRow, WebhookRow } from "../webhooks/webhooks";
import { PathId, sessionOf } from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** At most this many webhooks per install. */
const MAX_WEBHOOKS = 25;
const DELIVERY_PAGE = 50;

function requireAdmin(ctx: OpContext) {
  const auth = sessionOf(ctx);
  if (auth.member.permissions.level < ROLE_DEFINITIONS.admin.level)
    throw new OpError(403, "Only owners and admins can manage webhooks");
  return auth;
}

function loadWebhook(ctx: OpContext, id: string): WebhookRow {
  const row = ctx.sqlite
    .prepare("SELECT * FROM webhook_subscriptions WHERE source_id = ?")
    .get(id) as WebhookRow | undefined;
  if (!row) throw new OpError(404, "Webhook not found");
  return row;
}

function validUrl(url: string): string {
  const check = checkWebhookUrl(url);
  if (!check.ok) throw new OpError(400, check.error);
  return check.url.toString();
}

function validEvents(list: string[]): string[] {
  const { events, unknown } = normalizeWebhookEvents(list);
  if (unknown.length) throw new OpError(400, `Unknown event: ${unknown.join(", ")}`);
  if (!events.length) throw new OpError(400, "Choose at least one event");
  return events;
}

export type WebhookView = {
  id: string;
  url: string;
  description: string;
  events: string[];
  active: boolean;
  /** The owner or admin the webhook acts for: payloads hold only what they can see. */
  actingFor: { name: string; active: boolean };
  createdAt: string;
  updatedAt: string;
  lastDelivery: { status: DeliveryRow["status"]; at: string; responseStatus: number | null } | null;
  pending: number;
  failedLast24h: number;
};

function view(ctx: OpContext, row: WebhookRow): WebhookView {
  const member = getTeamMemberByUserId(ctx.db, row.created_by_user_source_id);
  const last = ctx.sqlite
    .prepare(
      "SELECT status, updated_at, response_status FROM webhook_deliveries WHERE webhook_source_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(row.source_id) as
    | { status: DeliveryRow["status"]; updated_at: string; response_status: number | null }
    | undefined;
  const counts = ctx.sqlite
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('pending', 'sending') THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'failed' AND updated_at >= ? THEN 1 ELSE 0 END) AS failed
       FROM webhook_deliveries WHERE webhook_source_id = ?`,
    )
    .get(new Date(Date.now() - 86_400_000).toISOString(), row.source_id) as {
    pending: number | null;
    failed: number | null;
  };
  return {
    id: row.source_id,
    url: row.url,
    description: row.description ?? "",
    events: parseEvents(row),
    active: Boolean(row.active),
    actingFor: {
      name: member ? member.fullName || member.email : "A removed team member",
      active: Boolean(webhookOwner(ctx.db, row.created_by_user_source_id)),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDelivery: last
      ? { status: last.status, at: last.updated_at, responseStatus: last.response_status }
      : null,
    pending: Number(counts.pending ?? 0),
    failedLast24h: Number(counts.failed ?? 0),
  };
}

export const list = defineOp({
  access: "session",
  run: (ctx) => {
    requireAdmin(ctx);
    const rows = ctx.sqlite
      .prepare("SELECT * FROM webhook_subscriptions ORDER BY id")
      .all() as WebhookRow[];
    return {
      data: rows.map((r) => view(ctx, r)),
      signatureHeader: SIGNATURE_HEADER,
      maxAttempts: MAX_ATTEMPTS,
      logRetentionDays: LOG_RETENTION_DAYS,
      encryption: isEncryptionEnabled(),
    };
  },
});

export const CreateWebhookInput = z.object({
  url: z.string().max(2000),
  description: z.string().max(200).optional(),
  events: z.array(z.string().max(100)).max(200),
  active: z.boolean().optional(),
});

export const create = defineOp({
  access: "session",
  input: CreateWebhookInput,
  run: (ctx, input) => {
    const auth = requireAdmin(ctx);
    const url = validUrl(input.url);
    const events = validEvents(input.events);
    const { n } = ctx.sqlite.prepare("SELECT count(*) AS n FROM webhook_subscriptions").get() as {
      n: number;
    };
    if (n >= MAX_WEBHOOKS) throw new OpError(400, `You can have up to ${MAX_WEBHOOKS} webhooks`);
    const secret = generateWebhookSecret();
    const id = newId("wh");
    const now = new Date().toISOString();
    ctx.sqlite
      .prepare(
        `INSERT INTO webhook_subscriptions
          (source_id, url, description, events, secret, active, created_by_user_source_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        url,
        input.description?.trim() || null,
        JSON.stringify(events),
        sealWebhookSecret(secret),
        input.active === false ? 0 : 1,
        auth.userSourceId,
        now,
        now,
      );
    ctx.services.recordEvent("webhooks.subscription_created", "settings-api", {
      userSourceId: auth.userSourceId,
      webhookSourceId: id,
    });
    ctx.setStatus(201);
    return { data: view(ctx, loadWebhook(ctx, id)), secret };
  },
});

export const UpdateWebhookInput = z.object({
  id: PathId,
  url: z.string().max(2000).optional(),
  description: z.string().max(200).optional(),
  events: z.array(z.string().max(100)).max(200).optional(),
  active: z.boolean().optional(),
});

export const update = defineOp({
  access: "session",
  input: UpdateWebhookInput,
  run: (ctx, input) => {
    const auth = requireAdmin(ctx);
    const row = loadWebhook(ctx, input.id);
    const url = input.url !== undefined ? validUrl(input.url) : row.url;
    const events = input.events !== undefined ? validEvents(input.events) : parseEvents(row);
    // Whoever saves the webhook is who it acts for from now on.
    ctx.sqlite
      .prepare(
        `UPDATE webhook_subscriptions SET url = ?, description = ?, events = ?, active = ?,
           created_by_user_source_id = ?, updated_at = ? WHERE source_id = ?`,
      )
      .run(
        url,
        input.description !== undefined ? input.description.trim() || null : row.description,
        JSON.stringify(events),
        input.active !== undefined ? (input.active ? 1 : 0) : row.active,
        auth.userSourceId,
        new Date().toISOString(),
        row.source_id,
      );
    return { data: view(ctx, loadWebhook(ctx, row.source_id)) };
  },
});

export const WebhookRefInput = z.object({ id: PathId });

export const remove = defineOp({
  access: "session",
  input: WebhookRefInput,
  run: (ctx, input) => {
    const auth = requireAdmin(ctx);
    const row = loadWebhook(ctx, input.id);
    ctx.sqlite
      .prepare("DELETE FROM webhook_deliveries WHERE webhook_source_id = ?")
      .run(row.source_id);
    ctx.sqlite.prepare("DELETE FROM webhook_subscriptions WHERE source_id = ?").run(row.source_id);
    ctx.services.recordEvent("webhooks.subscription_deleted", "settings-api", {
      userSourceId: auth.userSourceId,
      webhookSourceId: row.source_id,
    });
    return { ok: true as const };
  },
});

export const rollSecret = defineOp({
  access: "session",
  input: WebhookRefInput,
  run: (ctx, input) => {
    requireAdmin(ctx);
    const row = loadWebhook(ctx, input.id);
    const secret = generateWebhookSecret();
    ctx.sqlite
      .prepare("UPDATE webhook_subscriptions SET secret = ?, updated_at = ? WHERE source_id = ?")
      .run(sealWebhookSecret(secret), new Date().toISOString(), row.source_id);
    return { secret };
  },
});

export const test = defineOp({
  access: "session",
  input: WebhookRefInput,
  run: (ctx, input) => {
    requireAdmin(ctx);
    const row = loadWebhook(ctx, input.id);
    if (!row.active) throw new OpError(400, "Turn the webhook on to send a test event");
    return { deliveryId: queueTestDelivery(ctx.sqlite, row.source_id) };
  },
});

export type DeliveryView = {
  id: string;
  eventId: string;
  event: string;
  objectId: string | null;
  status: DeliveryRow["status"];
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

function deliveryView(row: DeliveryRow): DeliveryView {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = row.payload;
  }
  return {
    id: row.source_id,
    eventId: row.event_id,
    event: row.event_name,
    objectId: row.object_id,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.status === "pending" ? row.next_attempt_at : null,
    lastAttemptAt: row.last_attempt_at,
    responseStatus: row.response_status,
    responseBody: row.response_body,
    error: row.last_error,
    durationMs: row.duration_ms,
    redeliveryOf: row.redelivery_of,
    createdAt: row.created_at,
    payload,
  };
}

export const deliveries = defineOp({
  access: "session",
  input: WebhookRefInput,
  run: (ctx, input) => {
    requireAdmin(ctx);
    const row = loadWebhook(ctx, input.id);
    const rows = ctx.sqlite
      .prepare(
        "SELECT * FROM webhook_deliveries WHERE webhook_source_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(row.source_id, DELIVERY_PAGE) as DeliveryRow[];
    return { data: rows.map(deliveryView) };
  },
});

export const redeliver = defineOp({
  access: "session",
  input: WebhookRefInput,
  run: (ctx, input) => {
    requireAdmin(ctx);
    const original = ctx.sqlite
      .prepare("SELECT * FROM webhook_deliveries WHERE source_id = ?")
      .get(input.id) as DeliveryRow | undefined;
    if (!original) throw new OpError(404, "Delivery not found");
    const hook = loadWebhook(ctx, original.webhook_source_id);
    if (!hook.active) throw new OpError(400, "Turn the webhook on to redeliver events");
    if (original.status === "pending" || original.status === "sending")
      throw new OpError(409, "This delivery is still being sent");
    ctx.setStatus(201);
    return { deliveryId: queueRedelivery(ctx.sqlite, original) };
  },
});

export const webhookOps = {
  "webhooks.list": list,
  "webhooks.create": create,
  "webhooks.update": update,
  "webhooks.delete": remove,
  "webhooks.rollSecret": rollSecret,
  "webhooks.test": test,
  "webhooks.deliveries": deliveries,
  "webhooks.redeliver": redeliver,
};
