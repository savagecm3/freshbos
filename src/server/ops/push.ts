/**
 * Push notifications under Your account (src/client/components/push-settings.tsx): the signed-in
 * user's subscribed devices, adding and removing one, and a test push. See
 * src/server/notifications/push.ts.
 */
import { z } from "zod";
import {
  deleteSubscription,
  getVapidPublicKey,
  listUserSubscriptions,
  MAX_SUBSCRIPTIONS_PER_USER,
  pushToSubscription,
  saveSubscription,
} from "../notifications/push";
import { base64UrlDecode, isAllowedPushEndpoint } from "../notifications/web-push";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Device summary for the list. The endpoint is returned so the page can mark "This device". */
function view(row: ReturnType<typeof listUserSubscriptions>[number]) {
  let service = "";
  try {
    service = new URL(row.endpoint).hostname;
  } catch {
    service = "";
  }
  return {
    id: row.id,
    endpoint: row.endpoint,
    deviceLabel: row.deviceLabel,
    service,
    createdAt: row.createdAt,
    lastSuccessAt: row.lastSuccessAt,
    lastError: row.lastError,
  };
}

/** Only owners get the owner notification events; others can still subscribe and test. */
function receivesEvents(ctx: OpContext): boolean {
  return ctx.session!.member.role === "owner";
}

function interactive(ctx: OpContext) {
  const auth = ctx.session!;
  if (auth.apiTokenId || auth.oauthGrantId)
    throw new OpError(403, "Push notifications are managed from a signed-in browser");
  return auth;
}

/** GET /api/auth/push: the VAPID public key (made on first use) and this user's devices. */
export const status = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    const publicKey = await getVapidPublicKey(ctx);
    return {
      publicKey,
      receivesEvents: receivesEvents(ctx),
      subscriptions: listUserSubscriptions(ctx.db, auth.userSourceId).map(view),
    };
  },
});

const b64url = /^[A-Za-z0-9_-]+={0,2}$/;
const decodedLength = (value: string) => {
  try {
    return base64UrlDecode(value).length;
  } catch {
    return -1;
  }
};

export const SubscribeInput = z.object({
  endpoint: z.string().trim().max(2048),
  keys: z.object({
    p256dh: z
      .string()
      .max(200)
      .regex(b64url)
      .refine((v) => decodedLength(v) === 65, "Not a P-256 public key"),
    auth: z
      .string()
      .max(100)
      .regex(b64url)
      .refine((v) => decodedLength(v) === 16, "Not a 16-byte auth secret"),
  }),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
  /** The subscription this one replaces (the browser renewed it). */
  oldEndpoint: z.string().trim().max(2048).nullable().optional(),
});

/** POST /api/auth/push: save this browser's push subscription for the signed-in user. */
export const subscribe = defineOp({
  access: "session",
  input: SubscribeInput,
  run: (ctx, input) => {
    const auth = interactive(ctx);
    if (!isAllowedPushEndpoint(input.endpoint))
      throw new OpError(400, "This browser's push service isn't supported.");
    const mine = listUserSubscriptions(ctx.db, auth.userSourceId);
    if (
      !mine.some((s) => s.endpoint === input.endpoint || s.endpoint === input.oldEndpoint) &&
      mine.length >= MAX_SUBSCRIPTIONS_PER_USER
    ) {
      throw new OpError(
        400,
        `You can turn on push notifications on up to ${MAX_SUBSCRIPTIONS_PER_USER} devices. Remove one first.`,
      );
    }
    let appOrigin: string | null = null;
    try {
      appOrigin = new URL(ctx.request.url).origin;
    } catch {
      appOrigin = null;
    }
    const row = saveSubscription(ctx.db, {
      userSourceId: auth.userSourceId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      deviceLabel: input.deviceLabel || null,
      appOrigin,
      replacesEndpoint: input.oldEndpoint ?? null,
    });
    ctx.services.recordEvent("auth.push.subscribe", "auth-api", {
      userSourceId: auth.userSourceId,
      subscriptionId: row.id,
    });
    return { ok: true as const, subscription: view(row) };
  },
});

/** DELETE /api/auth/push/:id: remove one of the signed-in user's devices. */
export const unsubscribe = defineOp({
  access: "session",
  input: z.object({ id: z.string().trim().min(1).max(100) }),
  run: (ctx, { id }) => {
    const auth = interactive(ctx);
    if (!deleteSubscription(ctx.db, auth.userSourceId, id))
      throw new OpError(404, "Device not found");
    ctx.services.recordEvent("auth.push.unsubscribe", "auth-api", {
      userSourceId: auth.userSourceId,
      subscriptionId: id,
    });
    return { ok: true as const };
  },
});

/** POST /api/auth/push/test { id? }: send a test notification now to one device, or all of the user's. */
export const test = defineOp({
  access: "session",
  input: z.object({ id: z.string().trim().max(100).nullable().optional() }),
  run: async (ctx, { id }) => {
    const auth = interactive(ctx);
    const subs = listUserSubscriptions(ctx.db, auth.userSourceId).filter((s) => !id || s.id === id);
    if (!subs.length) throw new OpError(404, "No device has push notifications turned on.");
    const results = [];
    for (const sub of subs) {
      const r = await pushToSubscription(
        { db: ctx.db, sqlite: ctx.sqlite, appUrl: ctx.env.appUrl, fetch: ctx.services.fetch },
        sub,
        {
          title: "Push notifications are on",
          body: "You'll be notified here when a client pays, accepts an estimate or comments.",
          url: "/",
          tag: "test",
        },
        { urgency: "high" },
      );
      results.push({ id: sub.id, ok: r.ok, removed: r.gone, error: r.error });
    }
    return { ok: results.every((r) => r.ok), results };
  },
});
