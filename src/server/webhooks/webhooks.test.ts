import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { checkDestination, checkWebhookUrl } from "./destination";
import {
  deliverWebhooks,
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  SIGNATURE_HEADER,
  verifyWebhookSignature,
  webhookEventsFor,
  webhooksPendingAt,
} from "./webhooks";
import type { DeliveryRow } from "./webhooks";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const URL_OK = "https://hooks.example.com/freshbos";
/** Every host resolves to a public documentation-free address in tests. */
const publicDns = async () => ["93.184.215.14"];

type Call = { url: string; init: RequestInit };

function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url, init: init ?? {} };
    calls.push(call);
    return answer(call);
  });
  return { fn, calls };
}

async function setup() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  return t;
}

async function invite(app: NonNullable<typeof t>, role: string, email: string) {
  const res = await app.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  const before = app.getCookie();
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  app.setCookie("");
  await app.request("POST", "/api/auth/reset-password", {
    token,
    password: `pw-${crypto.randomUUID()}`,
  });
  const cookie = app.getCookie();
  app.setCookie(before);
  return { member: res.json.data, cookie };
}

async function addWebhook(app: NonNullable<typeof t>, events: string[], url = URL_OK) {
  const res = await app.request("POST", "/api/integrations/webhooks", { url, events });
  expect(res.status).toBe(201);
  return res.json as { data: { id: string }; secret: string };
}

function deliveries(app: NonNullable<typeof t>): DeliveryRow[] {
  return app.sqlite.prepare("SELECT * FROM webhook_deliveries ORDER BY id").all() as DeliveryRow[];
}

describe("webhook destinations (SSRF)", () => {
  it("accepts public https URLs only", () => {
    expect(checkWebhookUrl(URL_OK).ok).toBe(true);
    expect(checkWebhookUrl("https://hooks.zapier.com/hooks/catch/1/abc/").ok).toBe(true);
    expect(checkWebhookUrl("https://93.184.215.14/hook").ok).toBe(true);
    for (const bad of [
      "http://hooks.example.com/x",
      "ftp://hooks.example.com/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "https://localhost/x",
      "https://app.localhost/x",
      "https://printer.local/x",
      "https://db.internal/x",
      "https://intranet/x",
      "https://127.0.0.1/x",
      "https://2130706433/x",
      "https://0x7f.1/x",
      "https://10.1.2.3/x",
      "https://172.20.0.1/x",
      "https://192.168.1.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/x",
      "https://0.0.0.0/x",
      "https://[::1]/x",
      "https://[::]/x",
      "https://[fd00::1]/x",
      "https://[fe80::1]/x",
      "https://[::ffff:127.0.0.1]/x",
      "https://[::ffff:a9fe:a9fe]/x",
      "not a url",
    ]) {
      expect({ bad, ok: checkWebhookUrl(bad).ok }).toEqual({ bad, ok: false });
    }
  });

  it("refuses a host name that resolves to a private address", async () => {
    const res = await checkDestination(URL_OK, async () => ["93.184.215.14", "10.0.0.5"]);
    expect(res.ok).toBe(false);
    expect((await checkDestination(URL_OK, async () => ["fd12::1"])).ok).toBe(false);
    expect((await checkDestination(URL_OK, async () => [])).ok).toBe(false);
    expect((await checkDestination(URL_OK, publicDns)).ok).toBe(true);
  });
});

describe("app events to webhook events", () => {
  it("maps changes, payments, actions and background jobs", () => {
    const names = (type: string, p: Record<string, unknown>) =>
      webhookEventsFor(type, p).map((e) => `${e.noun}.${e.action}:${e.objectId}`);
    expect(names("invoices.create", { sourceId: "i1" })).toEqual(["invoice.create:i1"]);
    expect(names("timeEntries.delete", { sourceId: "t1" })).toEqual(["time_entry.delete:t1"]);
    expect(names("expenses.update", { sourceId: "e1" })).toEqual(["expense.update:e1"]);
    expect(names("invoice.paid", { paymentSourceId: "p1", invoiceSourceId: "i1" })).toEqual([
      "payment.create:p1",
      "invoice.update:i1",
    ]);
    expect(
      names("estimates.convert_to_invoice", {
        action: "convert_to_invoice",
        ok: true,
        sourceId: "est1",
        invoiceSourceId: "i9",
      }),
    ).toEqual(["estimate.update:est1", "invoice.create:i9"]);
    expect(
      names("estimates.convert_to_project", { sourceId: "est1", projectSourceId: "p7" }),
    ).toEqual(["estimate.update:est1", "project.create:p7"]);
    expect(
      names("estimates.convert_to_project", {
        sourceId: "est1",
        projectSourceId: "p7",
        assigned: true,
      }),
    ).toEqual(["estimate.update:est1", "project.update:p7"]);
    expect(
      names("invoices.share_link", { action: "share_link", ok: true, sourceId: "i1" }),
    ).toEqual([]);
    expect(names("recurring.issued", { invoiceSourceIds: ["i2", "i3"] })).toEqual([
      "invoice.create:i2",
      "invoice.create:i3",
    ]);
    expect(names("clients.merged", { clientSourceId: "c1", mergedClientSourceId: "c2" })).toEqual([
      "client.update:c1",
      "client.delete:c2",
    ]);
    // Not record types webhooks cover.
    expect(names("team_members.create", { sourceId: "u1" })).toEqual([]);
    expect(names("settings.emails.update", {})).toEqual([]);
    expect(names("bankTransactions.create", { sourceId: "b1" })).toEqual([]);
  });
});

describe("webhook settings API", () => {
  it("is for owners and admins only, and answers the secret once", async () => {
    const app = await setup();
    const owner = app.getCookie();
    const created = await addWebhook(app, ["invoice"]);
    expect(created.secret).toMatch(/^whsec_/);

    const list = await app.request("GET", "/api/integrations/webhooks");
    expect(list.status).toBe(200);
    expect(list.json.data[0].events).toEqual([
      "invoice.create",
      "invoice.update",
      "invoice.delete",
    ]);
    expect(JSON.stringify(list.json)).not.toContain(created.secret);

    expect(
      (
        await app.request("POST", "/api/integrations/webhooks", {
          url: "http://x.example.com",
          events: ["invoice"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request("POST", "/api/integrations/webhooks", {
          url: URL_OK,
          events: ["nope.create"],
        })
      ).status,
    ).toBe(400);

    const { cookie: adminCookie } = await invite(app, "admin", "admin@example.com");
    const { cookie: managerCookie } = await invite(app, "manager", "manager@example.com");
    app.setCookie(adminCookie);
    expect((await app.request("GET", "/api/integrations/webhooks")).status).toBe(200);
    app.setCookie(managerCookie);
    expect((await app.request("GET", "/api/integrations/webhooks")).status).toBe(403);
    expect(
      (await app.request("POST", "/api/integrations/webhooks", { url: URL_OK, events: ["*"] }))
        .status,
    ).toBe(403);
    app.setCookie(owner);
  });
});

describe("webhook delivery", () => {
  it("queues a signed delivery with the record, minus raw data, and sends it", async () => {
    const app = await setup();
    const { secret } = await addWebhook(app, ["client.create"]);
    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "ap@example.com",
      })
    ).json.data as { sourceId: string };
    // Not subscribed: nothing queued for the update.
    await app.request("PUT", `/api/resources/clients/${client.sourceId}`, {
      organization: "Globex",
    });

    const queued = deliveries(app);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ event_name: "client.create", status: "pending" });
    const payload = JSON.parse(queued[0]!.payload);
    expect(payload).toMatchObject({
      name: "client.create",
      object: "client",
      action: "create",
      object_id: client.sourceId,
    });
    expect(payload.data.organization).toBe("Acme Inc.");
    expect(JSON.stringify(payload.data)).not.toMatch(/rawJson|raw_json/);
    expect(webhooksPendingAt(app.sqlite)).not.toBeNull();

    const { fn, calls } = fakeFetch(() => new Response("ok", { status: 200 }));
    await deliverWebhooks({ db: app.db, sqlite: app.sqlite }, { fetch: fn, resolve: publicDns });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(URL_OK);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const headers = init.headers as Record<string, string>;
    expect(headers["Freshbos-Event"]).toBe("client.create");
    expect(verifyWebhookSignature(secret, headers[SIGNATURE_HEADER]!, String(init.body))).toBe(
      true,
    );
    expect(
      verifyWebhookSignature("whsec_wrong", headers[SIGNATURE_HEADER]!, String(init.body)),
    ).toBe(false);
    // An old signature is a replay.
    expect(
      verifyWebhookSignature(secret, headers[SIGNATURE_HEADER]!, String(init.body), {
        now: Date.now() + 10 * 60_000,
      }),
    ).toBe(false);
    expect(deliveries(app)[0]).toMatchObject({
      status: "succeeded",
      response_status: 200,
      attempts: 1,
    });
    expect(webhooksPendingAt(app.sqlite)).toBeNull();
  });

  it("retries with backoff, then gives up; redelivery sends the same event again", async () => {
    const app = await setup();
    const { data } = await addWebhook(app, ["item.create"]);
    await app.request("POST", "/api/resources/items", { name: "Widget", unitCost: 5 });
    const { fn } = fakeFetch(() => new Response("down", { status: 503 }));
    let now = Date.now();
    for (let i = 1; i <= MAX_ATTEMPTS; i += 1) {
      await deliverWebhooks(
        { db: app.db, sqlite: app.sqlite },
        { fetch: fn, resolve: publicDns, now: new Date(now) },
      );
      const row = deliveries(app)[0]!;
      expect(row.attempts).toBe(i);
      if (i < MAX_ATTEMPTS) {
        expect(row.status).toBe("pending");
        const wait = Date.parse(row.next_attempt_at!) - Date.now();
        expect(wait).toBeGreaterThan(RETRY_DELAYS_MS[i - 1]! - 5000);
        now = Date.parse(row.next_attempt_at!) + 1;
      } else {
        expect(row).toMatchObject({ status: "failed", response_status: 503 });
      }
    }
    expect(fn).toHaveBeenCalledTimes(MAX_ATTEMPTS);

    const original = deliveries(app)[0]!;
    const res = await app.request(
      "POST",
      `/api/integrations/webhook-deliveries/${original.source_id}/redeliver`,
    );
    expect(res.status).toBe(201);
    const again = deliveries(app)[1]!;
    expect(again).toMatchObject({
      event_id: original.event_id,
      payload: original.payload,
      redelivery_of: original.source_id,
      status: "pending",
    });
    const log = await app.request("GET", `/api/integrations/webhooks/${data.id}/deliveries`);
    expect(log.json.data.map((d: { status: string }) => d.status)).toEqual(["pending", "failed"]);
  });

  it("refuses redirects and private destinations without retrying", async () => {
    const app = await setup();
    const { data } = await addWebhook(app, ["tax.create"]);
    expect((await app.request("POST", `/api/integrations/webhooks/${data.id}/test`)).status).toBe(
      200,
    );
    const redirect = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/" } }),
    );
    await deliverWebhooks(
      { db: app.db, sqlite: app.sqlite },
      { fetch: redirect.fn, resolve: publicDns },
    );
    expect(redirect.calls).toHaveLength(1);
    expect(deliveries(app)[0]).toMatchObject({ status: "failed", event_name: "webhook.test" });
    expect(deliveries(app)[0]!.last_error).toMatch(/redirect/i);

    expect((await app.request("POST", `/api/integrations/webhooks/${data.id}/test`)).status).toBe(
      200,
    );
    const never = fakeFetch(() => new Response("ok"));
    await deliverWebhooks(
      { db: app.db, sqlite: app.sqlite },
      { fetch: never.fn, resolve: async () => ["192.168.0.10"] },
    );
    expect(never.calls).toHaveLength(0);
    expect(deliveries(app)[1]).toMatchObject({ status: "failed" });
    expect(deliveries(app)[1]!.last_error).toMatch(/private/);
  });

  it("sends nothing once the member who set it up is no longer an owner or admin", async () => {
    const app = await setup();
    const owner = app.getCookie();
    const { member, cookie } = await invite(app, "admin", "admin@example.com");
    app.setCookie(cookie);
    await addWebhook(app, ["client.create"]);
    app.setCookie(owner);
    await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." });
    expect(deliveries(app)).toHaveLength(1);

    const demoted = await app.request("PUT", `/api/team-members/${member.sourceId}`, {
      role: "employee",
    });
    expect(demoted.status).toBe(200);
    await app.request("POST", "/api/resources/clients", { organization: "Globex" });
    expect(deliveries(app)).toHaveLength(1);
    // The one already queued isn't sent either.
    const { fn } = fakeFetch(() => new Response("ok"));
    await deliverWebhooks({ db: app.db, sqlite: app.sqlite }, { fetch: fn, resolve: publicDns });
    expect(fn).not.toHaveBeenCalled();
    expect(deliveries(app)[0]).toMatchObject({ status: "failed" });
  });

  it("skips turned-off webhooks and deletes the log with the webhook", async () => {
    const app = await setup();
    const { data } = await addWebhook(app, ["client"]);
    await app.request("PUT", `/api/integrations/webhooks/${data.id}`, { active: false });
    await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." });
    expect(deliveries(app)).toHaveLength(0);
    await app.request("PUT", `/api/integrations/webhooks/${data.id}`, { active: true });
    await app.request("POST", "/api/resources/clients", { organization: "Globex" });
    expect(deliveries(app)).toHaveLength(1);
    expect((await app.request("DELETE", `/api/integrations/webhooks/${data.id}`)).status).toBe(200);
    expect(deliveries(app)).toHaveLength(0);
  });
});
