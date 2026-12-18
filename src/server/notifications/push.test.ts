import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { deliverPushNotifications, pushesPendingAt } from "./push";
import { base64UrlDecode, base64UrlEncode } from "./web-push";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

type Push = { url: string; headers: Record<string, string>; body: Uint8Array };

async function deviceKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return {
    p256dh: base64UrlEncode(raw),
    auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function setup(opts: { status?: number } = {}) {
  const pushes: Push[] = [];
  let status = opts.status ?? 201;
  const t = createTestApp(
    { stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET },
    {
      fetch: async (url, init) => {
        pushes.push({
          url,
          headers: init!.headers as Record<string, string>,
          body: init!.body as Uint8Array,
        });
        return new Response(null, { status });
      },
    },
  );
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const invoice = (amount: number) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  const paidOnline = async (invoiceId: string, cents: number, id = "cs_1") => {
    const body = JSON.stringify({
      id: `evt_${id}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id,
          payment_status: "paid",
          amount_total: cents,
          currency: "usd",
          payment_intent: `pi_${id}`,
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceId },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", JSON.parse(body), {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const subscribe = async (endpoint = "https://fcm.googleapis.com/fcm/send/device-1") =>
    t.request("POST", "/api/auth/push", {
      endpoint,
      keys: await deviceKeys(),
      deviceLabel: "Phone",
    });
  const deliver = () =>
    deliverPushNotifications({
      db: t.db,
      sqlite: t.sqlite,
      appUrl: "https://books.example.com",
      fetch: async (url, init) => {
        pushes.push({
          url,
          headers: init!.headers as Record<string, string>,
          body: init!.body as Uint8Array,
        });
        return new Response(null, { status });
      },
    });
  const queued = () => t.db.select().from(schema.notificationPushes).all();
  return {
    t,
    pushes,
    invoice,
    paidOnline,
    subscribe,
    deliver,
    queued,
    setStatus: (s: number) => (status = s),
  };
}

describe("push subscriptions (Your account)", () => {
  it("makes the VAPID key pair once and keeps it", async () => {
    const s = await setup();
    const first = (await s.t.request("GET", "/api/auth/push")).json as { publicKey: string };
    expect(base64UrlDecode(first.publicKey)).toHaveLength(65);
    const second = (await s.t.request("GET", "/api/auth/push")).json as { publicKey: string };
    expect(second.publicKey).toBe(first.publicKey);
    expect(s.t.db.select().from(schema.webPushKeys).all()).toHaveLength(1);
  });

  it("adds, lists and removes this user's devices", async () => {
    const s = await setup();
    const res = await s.subscribe();
    expect(res.status).toBe(200);
    // The browser re-sends the same subscription: still one device.
    await s.subscribe();
    const list = (await s.t.request("GET", "/api/auth/push")).json as {
      receivesEvents: boolean;
      subscriptions: Array<{ id: string; deviceLabel: string; service: string }>;
    };
    expect(list.receivesEvents).toBe(true);
    expect(list.subscriptions).toEqual([
      expect.objectContaining({ deviceLabel: "Phone", service: "fcm.googleapis.com" }),
    ]);
    const id = list.subscriptions[0].id;
    expect((await s.t.request("DELETE", `/api/auth/push/${id}`)).status).toBe(200);
    expect((await s.t.request("DELETE", `/api/auth/push/${id}`)).status).toBe(404);
  });

  it("refuses endpoints that aren't a browser push service, and bad keys", async () => {
    const s = await setup();
    expect((await s.subscribe("https://169.254.169.254/latest/meta-data")).status).toBe(400);
    const bad = await s.t.request("POST", "/api/auth/push", {
      endpoint: "https://fcm.googleapis.com/fcm/send/x",
      keys: { p256dh: "abc", auth: "def" },
    });
    expect(bad.status).toBe(400);
  });

  it("sends a test push to the user's devices", async () => {
    const s = await setup();
    await s.subscribe();
    const res = await s.t.request("POST", "/api/auth/push/test", {});
    expect(res.json).toMatchObject({ ok: true, results: [{ ok: true }] });
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0].url).toBe("https://fcm.googleapis.com/fcm/send/device-1");
    expect(s.pushes[0].headers["Content-Encoding"]).toBe("aes128gcm");
    expect(s.pushes[0].headers.Authorization).toMatch(/^vapid t=/);
  });

  it("removes a device the push service says is gone", async () => {
    const s = await setup({ status: 410 });
    await s.subscribe();
    const res = await s.t.request("POST", "/api/auth/push/test", {});
    expect(res.json).toMatchObject({ ok: false, results: [{ removed: true }] });
    expect(s.t.db.select().from(schema.pushSubscriptions).all()).toHaveLength(0);
  });
});

describe("owner notification events as push", () => {
  it("queues an online payment for each owner device and sends it once, without email set up", async () => {
    const s = await setup();
    await s.subscribe();
    await s.subscribe("https://updates.push.services.mozilla.com/wpush/v2/device-2");
    const inv = s.invoice(100);
    expect((await s.paidOnline(inv, 4000)).status).toBe(200);
    // Stripe retries the event: nothing new is queued.
    await s.paidOnline(inv, 4000);
    const rows = s.queued();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: "payment_received",
      title: expect.stringMatching(/^Globex has paid invoice /),
      body: "Paid online: $40.00. Amount outstanding: $60.00",
      url: `/invoices/${inv}`,
      status: "pending",
    });
    expect(pushesPendingAt(s.t.db)).not.toBeNull();

    await s.deliver();
    await s.deliver();
    expect(s.pushes).toHaveLength(2);
    expect(s.queued().every((r) => r.status === "sent")).toBe(true);
    expect(pushesPendingAt(s.t.db)).toBeNull();
    // No email provider: no notification emails were queued.
    expect(s.t.db.select().from(schema.notificationEmails).all()).toHaveLength(0);
  });

  it("follows the event's switch in Settings → Notifications", async () => {
    const s = await setup();
    await s.subscribe();
    writeSettingsSection(s.t.db, "notifications", { invoicePaid: false });
    await s.paidOnline(s.invoice(100), 4000);
    expect(s.queued()).toHaveLength(0);
  });

  it("queues nothing when no device is subscribed", async () => {
    const s = await setup();
    await s.paidOnline(s.invoice(100), 4000);
    expect(s.queued()).toHaveLength(0);
  });

  it("retries a busy push service, then gives up", async () => {
    const s = await setup({ status: 503 });
    await s.subscribe();
    await s.paidOnline(s.invoice(100), 4000);
    await s.deliver();
    expect(s.queued()[0]).toMatchObject({ status: "pending", attempts: 1 });
    expect(s.queued()[0].lastError).toContain("503");
  });
});
