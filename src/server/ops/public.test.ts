import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { checkoutLinks, estimates, files, invoices } from "../../db/schema";
import { createServices } from "../app-context";
import type { RuntimeEnv } from "../app-context";
import { createTypedResource, executeResourceAction } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  createSession,
  ensureAuthTables,
  getOrCreatePublicToken,
  SESSION_COOKIE_NAME,
} from "../services/auth-store";
import { createMemoryStorage, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { executeOp } from "./execute";
import { appBaseUrl, checkoutLinkPricing, totalsFor } from "./public-shared";
import type { RequestMeta } from "./types";

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

let ipCounter = 0;

async function setup(envOverrides: Partial<RuntimeEnv> = {}) {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  ensureAuthTables(database.sqlite);
  closers.push(() => database.sqlite.close());
  const services = createServices({
    db: database.db,
    sqlite: database.sqlite,
    storage: createMemoryStorage(),
    env: {
      runtime: "worker",
      appUrl: "https://books.example.com",
      production: true,
      allowedOrigins: [],
      stripeSecretKey: null,
      stripeWebhookSecret: null,
      ...envOverrides,
    },
  });
  const storage = services.storage as ReturnType<typeof createMemoryStorage>;
  const deps = { services, adminToken: null };
  // Each test gets its own client IP so the in-memory rate limiter doesn't leak between tests.
  const clientIp = `10.0.0.${++ipCounter}`;
  let cookie: string | null = null;
  const meta = (method: string, path: string): RequestMeta => ({
    method,
    url: `https://books.example.com${path}`,
    cookie,
    authorization: null,
    userAgent: "vitest",
    forwardedProto: null,
    clientIp,
  });
  const run = (op: string, input: unknown, method: string, path: string) =>
    executeOp(deps, op, input, meta(method, path));
  const done = await run(
    "setup.complete",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    "POST",
    "/api/setup",
  );
  expect(done.ok).toBe(true);
  const signedIn = (done.headers.find(([k]) => k === "Set-Cookie")?.[1] ?? "").split(";")[0];
  cookie = signedIn;
  return {
    storage,
    services,
    db: database.db,
    sqlite: database.sqlite,
    run,
    signOut: () => {
      cookie = null;
    },
    /** Signs in as a new active team member with `role`. */
    signInAs: (role: string) => {
      const member = createTeamMemberRecord(
        database.db,
        { email: `${role}@example.com`, firstName: role, role },
        { status: "Active" },
      );
      cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(database.sqlite, member.userSourceId).token)}`;
    },
  };
}

function data<T = any>(res: { ok: boolean } & Record<string, any>): T {
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.data as T;
}

describe("share links", () => {
  it("need a session, and build URLs from APP_URL", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        rawJson: {},
      })
      .run();
    const share = data(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    );
    expect(share.url).toMatch(/^https:\/\/books\.example\.com\/view\/invoice\/[A-Za-z0-9_-]{32,}$/);
    expect(share.url.endsWith(share.token)).toBe(true);
    // Stable: asking again returns the same token.
    const again = data(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    );
    expect(again.token).toBe(share.token);

    expect(
      await t.run(
        "public.shareLink",
        { kind: "estimate", sourceId: "nope" },
        "GET",
        "/api/estimates/nope/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 404,
      error: "Estimate not found",
    });
    t.signOut();
    expect(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("are refused for roles without the module", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25", rawJson: {} })
      .run();
    t.signInAs("employee");
    expect(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      await t.run(
        "public.shareLink",
        { kind: "checkout_link", sourceId: "cl1" },
        "GET",
        "/api/checkout-links/cl1/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    // No token was created for the refused requests.
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM public_tokens").get()).toEqual({ n: 0 });
  });

  it("fall back to the request origin when APP_URL is not set", async () => {
    const t = await setup({ appUrl: null });
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25", rawJson: {} })
      .run();
    const share = data(
      await t.run(
        "public.shareLink",
        { kind: "checkout_link", sourceId: "cl1" },
        "GET",
        "/api/checkout-links/cl1/share-link",
      ),
    );
    expect(share.url).toMatch(/^https:\/\/books\.example\.com\/checkout\/[A-Za-z0-9_-]{32,}$/);
    expect(appBaseUrl("https://app.example.com/", "http://localhost:5173/api/x")).toBe(
      "https://app.example.com",
    );
    expect(appBaseUrl(null, "http://localhost:5173/api/x")).toBe("http://localhost:5173");
  });
});

describe("public invoice portal", () => {
  it("serves invoices only by unguessable token, with a minimal DTO and no fake payments", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        outstanding: "100.00",
        currencyCode: "USD",
        organization: "Client Co",
        rawJson: { secret: "internal" },
      })
      .run();
    t.signOut();
    expect(
      await t.run("public.invoice", { token: "1001" }, "GET", "/api/public/invoices/1001"),
    ).toMatchObject({ ok: false, status: 404 });
    expect(
      await t.run("public.invoice", { token: "0001" }, "GET", "/api/public/invoices/0001"),
    ).toMatchObject({ ok: false, status: 404 });

    const token = getOrCreatePublicToken(t.sqlite, "invoice", "1001");
    const pub = data(
      await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`),
    );
    expect(pub.ok).toBe(true);
    expect(pub.data.invoice.invoiceNumber).toBe("0001");
    expect(pub.data.invoice.outstanding).toBe("100.00");
    expect(JSON.stringify(pub)).not.toContain("internal");
    expect(pub.data.invoice.sourceId).toBeUndefined();
    expect(pub.data.onlinePayment.available).toBe(false);
    expect(pub.data.business.name).toBe(TEST_BUSINESS.name);

    const pay = await t.run(
      "public.invoiceCheckout",
      { token, amount: 100 },
      "POST",
      `/api/public/invoices/${token}/pay`,
    );
    expect(pay).toMatchObject({ ok: false, status: 501 });
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n).toBe(
      0,
    );

    expect(pub.data.pdfUrl).toBe(`/api/public/invoices/${token}/pdf`);
    expect(pub.data.checkoutEnabled).toBe(false);
    const viewed = await t.run(
      "public.invoiceViewed",
      { token },
      "POST",
      `/api/public/invoices/${token}/viewed`,
    );
    expect(viewed).toMatchObject({ ok: true, data: { ok: true } });
    const row = t.db.select().from(invoices).all()[0];
    expect(row.displayStatus).toBe("viewed");
  });

  it("renders the invoice PDF", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1002",
        invoiceNumber: "0002",
        status: "sent",
        amount: "10.00",
        rawJson: {},
      })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "invoice", "1002");
    t.signOut();
    const pdf = data<{ bytes: Uint8Array; filename: string }>(
      await t.run("public.invoicePdf", { token }, "GET", `/api/public/invoices/${token}/pdf`),
    );
    expect(pdf.filename).toBe("Invoice-0002.pdf");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe("%PDF-");
  });
});

describe("public estimate portal", () => {
  it("only accepts sent estimates, with a typed signer name", async () => {
    const t = await setup();
    t.db
      .insert(estimates)
      .values({ sourceId: "e1", estimateNumber: "E1", status: "draft", amount: "50", rawJson: {} })
      .run();
    t.db
      .insert(estimates)
      .values({ sourceId: "e2", estimateNumber: "E2", status: "sent", amount: "50", rawJson: {} })
      .run();
    const draftToken = getOrCreatePublicToken(t.sqlite, "estimate", "e1");
    const sentToken = getOrCreatePublicToken(t.sqlite, "estimate", "e2");
    t.signOut();
    const accept = (token: string, body: Record<string, unknown>) =>
      t.run(
        "public.estimateAccept",
        { token, ...body },
        "POST",
        `/api/public/estimates/${token}/accept`,
      );
    expect(await accept(draftToken, { signerName: "A" })).toMatchObject({ status: 409 });
    expect(await accept(sentToken, {})).toMatchObject({ status: 400 });
    expect(await accept(sentToken, { signerName: "Pat Client" })).toMatchObject({
      status: 200,
      data: { ok: true, data: { accepted: true } },
    });
    expect(await accept(sentToken, { signerName: "Pat Client" })).toMatchObject({ status: 409 });

    const row = t.sqlite.prepare("SELECT raw_json FROM estimates WHERE source_id = 'e2'").get() as {
      raw_json: string;
    };
    expect(JSON.parse(row.raw_json).signature).toMatchObject({
      name: "Pat Client",
      userAgent: "vitest",
    });

    const pdf = data<{ bytes: Uint8Array; filename: string }>(
      await t.run(
        "public.estimatePdf",
        { token: sentToken },
        "GET",
        `/api/public/estimates/${sentToken}/pdf`,
      ),
    );
    expect(pdf.filename).toBe("Estimate-E2.pdf");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe("%PDF-");

    const est = data(
      await t.run(
        "public.estimate",
        { token: sentToken },
        "GET",
        `/api/public/estimates/${sentToken}`,
      ),
    );
    expect(est.data.pdfUrl).toBe(`/api/public/estimates/${sentToken}/pdf`);
    expect(est.data.estimate).toMatchObject({
      accepted: true,
      acceptable: false,
      acceptedBy: { name: "Pat Client" },
    });
  });
});

describe("public checkout links", () => {
  it("serve by share token and refuse payment without Stripe", async () => {
    const t = await setup();
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25.00", rawJson: {} })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "checkout_link", "cl1");
    t.signOut();
    expect(
      await t.run("public.checkoutLink", { slug: "cl1" }, "GET", "/api/public/checkout-links/cl1"),
    ).toMatchObject({ status: 404 });
    const link = data(
      await t.run(
        "public.checkoutLink",
        { slug: token },
        "GET",
        `/api/public/checkout-links/${token}`,
      ),
    );
    expect(link.data).toMatchObject({
      name: "Deposit",
      amount: "25.00",
      currencyCode: "USD",
      onlinePayment: { available: false },
    });
    expect(
      await t.run(
        "public.checkoutLinkCheckout",
        { slug: token },
        "POST",
        `/api/public/checkout-links/${token}/checkout`,
      ),
    ).toMatchObject({
      status: 501,
    });
  });

  it("prices in integer minor units", async () => {
    const t = await setup();
    const link = (values: Record<string, unknown>) =>
      ({ amount: null, taxSourceId: null, currencyCode: "USD", ...values }) as any;
    expect(() => checkoutLinkPricing(t, link({}), { amount: 0 })).toThrow(/greater than 0/);
    expect(checkoutLinkPricing(t, link({ amount: "0.1", currencyCode: "usd" }), {})).toMatchObject({
      base: 0.1,
      total: 0.1,
      currency: "USD",
    });
    expect(checkoutLinkPricing(t, link({}), { amount: "1.005" })).toMatchObject({
      base: 1.01,
      total: 1.01,
    });
    expect(totalsFor([{ amount: "0.10" }, { amount: "0.20" }] as any, null, null)).toMatchObject({
      subtotal: "0.30",
      total: "0.30",
    });
  });
});

describe("public portal visibility and Pay now", () => {
  it("hides deleted invoices and estimates but keeps archived ones viewable", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "d1",
        invoiceNumber: "D1",
        status: "deleted",
        visibilityState: 1,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "a1",
        invoiceNumber: "A1",
        status: "sent",
        visibilityState: 2,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(estimates)
      .values({
        sourceId: "e1",
        estimateNumber: "E1",
        status: "deleted",
        visibilityState: 1,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    const deleted = getOrCreatePublicToken(t.sqlite, "invoice", "d1");
    const archived = getOrCreatePublicToken(t.sqlite, "invoice", "a1");
    const deletedEstimate = getOrCreatePublicToken(t.sqlite, "estimate", "e1");
    t.signOut();
    expect(
      await t.run("public.invoice", { token: deleted }, "GET", `/api/public/invoices/${deleted}`),
    ).toMatchObject({ status: 404 });
    expect(
      await t.run(
        "public.invoicePdf",
        { token: deleted },
        "GET",
        `/api/public/invoices/${deleted}/pdf`,
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await t.run(
        "public.estimate",
        { token: deletedEstimate },
        "GET",
        `/api/public/estimates/${deletedEstimate}`,
      ),
    ).toMatchObject({ status: 404 });
    expect(
      data(
        await t.run(
          "public.invoice",
          { token: archived },
          "GET",
          `/api/public/invoices/${archived}`,
        ),
      ).data.invoice.invoiceNumber,
    ).toBe("A1");
  });

  it("offers Pay now only when Stripe is switched on and the webhook secret is set", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: null });
    t.db
      .insert(invoices)
      .values({
        sourceId: "p1",
        invoiceNumber: "P1",
        status: "sent",
        amount: "10.00",
        outstanding: "10.00",
        rawJson: {},
      })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "invoice", "p1");
    const available = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .onlinePayment.available;

    writeSettingsSection(t.db, "payments", { stripe: true });
    expect(await available()).toBe(false); // no webhook secret: payments would never be recorded
    expect(
      await t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`),
    ).toMatchObject({ status: 501 });

    writeSettingsSection(t.db, "payments", { stripeWebhookSecret: "whsec_saved" });
    expect(await available()).toBe(true);
    const settings = data(await t.run("settings.getAll", undefined, "GET", "/api/settings"));
    expect(settings.payments).toMatchObject({
      stripeConfigured: true,
      stripeWebhookSecretConfigured: true,
      stripeWebhookSecret: "",
    });

    writeSettingsSection(t.db, "payments", { stripe: false });
    expect(await available()).toBe(false); // switched off in Settings
  });
});

describe("notifications", () => {
  it("only show events covered by the caller's modules", async () => {
    const t = await setup();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    insert.run(
      "invoice.paid",
      JSON.stringify({ invoiceNumber: "0007", organization: "Client Co", amount: "50" }),
      new Date().toISOString(),
    );
    insert.run("settings.emails.update", "{}", new Date().toISOString());
    const owner = await t.run("notifications.list", undefined, "GET", "/api/notifications");
    expect(JSON.stringify(owner)).toContain("Client Co");
    t.signInAs("employee");
    const employee = await t.run("notifications.list", undefined, "GET", "/api/notifications");
    expect(employee.ok, JSON.stringify(employee)).toBe(true);
    expect(JSON.stringify(employee)).not.toContain("Client Co");
    expect(JSON.stringify(employee)).not.toContain("settings.emails.update");
  });
});

describe("deposit on the share page", () => {
  it("sends the deposit a document requests, from the editor's fields or a FreshBooks import's", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1003",
        invoiceNumber: "0003",
        status: "sent",
        amount: "200.00",
        outstanding: "200.00",
        currencyCode: "USD",
        depositPercentage: "50",
        depositAmount: "100.00",
        rawJson: { depositPercent: 50, depositAmount: 100 },
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1004",
        invoiceNumber: "0004",
        status: "sent",
        amount: "200.00",
        outstanding: "200.00",
        currencyCode: "USD",
        depositAmount: "75.00",
        rawJson: { deposit_amount: { amount: "75.00", code: "USD" } },
      })
      .run();
    t.db
      .insert(estimates)
      .values({
        sourceId: "e3",
        estimateNumber: "E3",
        status: "sent",
        amount: "200",
        rawJson: { depositPercent: 25, depositAmount: 50 },
      })
      .run();
    t.signOut();
    const invoice = async (sourceId: string) => {
      const token = getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
      return data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`))
        .data.invoice;
    };
    expect(await invoice("1003")).toMatchObject({ depositPercent: 50, depositAmount: "100.00" });
    expect(await invoice("1004")).toMatchObject({ depositPercent: null, depositAmount: "75.00" });
    const token = getOrCreatePublicToken(t.sqlite, "estimate", "e3");
    expect(
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .estimate,
    ).toMatchObject({ depositPercent: 25, depositAmount: "50.00" });
  });
});

describe("Stripe webhook", () => {
  it("records payments only from signature-verified events, once", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId: "2001",
        invoiceNumber: "0002",
        status: "sent",
        amount: "80.00",
        outstanding: "80.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: { freshbos_kind: "invoice", invoice_source_id: "2001" },
        },
      },
    });
    const hook = (signature: string | null) =>
      t.run("stripe.webhook", { rawBody: event, signature }, "POST", "/api/webhooks/stripe");
    expect(await hook("t=1,v1=00")).toMatchObject({
      ok: false,
      status: 400,
      error: "Invalid signature",
    });
    expect(await hook(null)).toMatchObject({ ok: false, status: 400 });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(await hook(`t=${ts},v1=${sig}`)).toMatchObject({ ok: true, data: { ok: true } });
    expect(await hook(`t=${ts},v1=${sig}`)).toMatchObject({ ok: true, data: { duplicate: true } });
    const payments = t.sqlite
      .prepare("SELECT amount FROM payments WHERE invoice_source_id = '2001'")
      .all() as Array<{ amount: string }>;
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(80);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM online_payment_orders").get() as { n: number })
        .n,
    ).toBe(1);
  });

  it("records a payment once when Stripe retries after a failure partway through", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId: "2002",
        invoiceNumber: "0003",
        status: "sent",
        amount: "80.00",
        outstanding: "80.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_2",
          metadata: { freshbos_kind: "invoice", invoice_source_id: "2002" },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    const hook = () =>
      t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      );
    // The activity log write fails after the payment is saved: Stripe gets an error and sends the event again.
    const recordEvent = t.services.recordEvent;
    t.services.recordEvent = () => {
      throw new Error("activity log unavailable");
    };
    expect(await hook()).toMatchObject({ ok: false });
    t.services.recordEvent = recordEvent;
    expect(await hook()).toMatchObject({ ok: true, data: { ok: true } });
    expect(
      t.sqlite.prepare("SELECT amount FROM payments WHERE invoice_source_id = '2002'").all(),
    ).toHaveLength(1);
    expect(
      t.sqlite.prepare("SELECT outstanding FROM invoices WHERE source_id = '2002'").get(),
    ).toEqual({ outstanding: "0.00" });
  });

  it("is 501 when no webhook secret is configured", async () => {
    const t = await setup();
    t.signOut();
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: "{}", signature: "t=1,v1=00" },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ status: 501 });
  });
});

describe("public logo", () => {
  it("is 404 without a logo and serves the configured image", async () => {
    const t = await setup();
    expect(await t.run("public.logo", undefined, "GET", "/api/public/logo")).toMatchObject({
      ok: false,
      status: 404,
    });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await t.storage.put("logos/logo.png", png, "image/png");
    t.db
      .insert(files)
      .values({
        sourceId: "f1",
        originalFilename: "logo.png",
        localPath: "logos/logo.png",
        mediaType: "image/png",
        storageStatus: "stored",
        rawJson: {},
      })
      .run();
    writeSettingsSection(t.db, "business", { logoFileSourceId: "f1" });
    const logo = data<{ bytes: Uint8Array; mediaType: string }>(
      await t.run("public.logo", undefined, "GET", "/api/public/logo"),
    );
    expect(logo.mediaType).toBe("image/png");
    expect(Array.from(logo.bytes)).toEqual(Array.from(png));
  });
});

describe("Stripe webhook for checkout links", () => {
  it("creates the client, invoice and payment, and updates the link totals", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(checkoutLinks)
      .values({
        sourceId: "cl9",
        name: "Workshop",
        amount: "40.00",
        totalCollected: "0",
        paymentsCount: 0,
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 4500,
          currency: "usd",
          payment_intent: "pi_2",
          customer_details: {
            email: "Sam@Example.com",
            name: "Sam Lee",
            address: { city: "Springfield" },
          },
          metadata: {
            freshbos_kind: "checkout_link",
            checkout_link_source_id: "cl9",
            base_amount: "40.00",
            tip_amount: "5.00",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({
      ok: true,
      data: { ok: true },
    });
    const link = t.db.select().from(checkoutLinks).all()[0];
    expect(link).toMatchObject({ paymentsCount: 1, totalCollected: "45.00" });
    const client = t.sqlite.prepare("SELECT email, organization FROM clients").get() as {
      email: string;
      organization: string;
    };
    expect(client).toEqual({ email: "sam@example.com", organization: "Sam Lee" });
    const payment = t.sqlite.prepare("SELECT amount, gateway FROM payments").get() as {
      amount: string;
      gateway: string;
    };
    expect(Number(payment.amount)).toBe(45);
    expect(payment.gateway).toBe("Stripe");
  });
});

describe("Stripe Checkout for an invoice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type FakeSession = {
    status: string;
    amount_total: number;
    currency: string;
    payment_status: string;
    pi_status: string;
  };

  /** A stand-in for Stripe's Checkout Sessions API that remembers each session's state. */
  function fakeStripe() {
    const sessions = new Map<string, FakeSession>();
    const created: number[] = [];
    /** What paying a session does: a card pays at once; a bank debit completes the session and then clears or fails. */
    const pay = (id: string, outcome: "paid" | "processing" | "failed") =>
      Object.assign(sessions.get(id)!, {
        status: "complete",
        payment_status: outcome === "paid" ? "paid" : "unpaid",
        pi_status: {
          paid: "succeeded",
          processing: "processing",
          failed: "requires_payment_method",
        }[outcome],
      });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const { pathname: path, searchParams } = new URL(String(url));
        if ((init?.method ?? "GET") === "POST" && path === "/v1/checkout/sessions") {
          const id = `cs_${sessions.size + 1}`;
          const body = new URLSearchParams(String(init?.body));
          const amount = Number(body.get("line_items[0][price_data][unit_amount]"));
          sessions.set(id, {
            status: "open",
            amount_total: amount,
            currency: String(body.get("line_items[0][price_data][currency]")),
            payment_status: "unpaid",
            pi_status: "requires_payment_method",
          });
          created.push(amount);
          return Response.json({ id, url: `https://checkout.stripe.com/c/${id}` });
        }
        const m = path.match(/^\/v1\/checkout\/sessions\/(cs_\d+)(\/expire)?$/);
        const s = m ? sessions.get(m[1]) : undefined;
        if (!m || !s)
          return Response.json({ error: { message: "No such checkout session" } }, { status: 404 });
        if (m[2]) {
          if (s.status !== "open")
            return Response.json(
              { error: { message: "Only open sessions can be expired" } },
              { status: 400 },
            );
          s.status = "expired";
        }
        const { pi_status, ...session } = s;
        // Like Stripe, only an expanded payment_intent carries its status.
        const expanded = searchParams.getAll("expand[]").includes("payment_intent");
        return Response.json({
          id: m[1],
          ...session,
          payment_intent: expanded ? { id: `pi_${m[1]}`, status: pi_status } : `pi_${m[1]}`,
          url: s.status === "open" ? `https://checkout.stripe.com/c/${m[1]}` : null,
        });
      }),
    );
    return { sessions, created, pay };
  }

  function payable(t: Awaited<ReturnType<typeof setup>>, sourceId: string, amount: string) {
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId,
        status: "sent",
        amount,
        outstanding: amount,
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  }

  it("reuses the open Checkout, so a double click or a second tab can't charge twice", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p2", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    const [a, b] = await Promise.all([pay(), pay()]);
    expect([data(a).url, data(b).url]).toEqual([
      "https://checkout.stripe.com/c/cs_1",
      "https://checkout.stripe.com/c/cs_1",
    ]);
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    expect(stripe.created).toEqual([8000]);

    // Paid in Stripe, but the webhook hasn't been recorded yet: no second Checkout.
    stripe.pay("cs_1", "paid");
    expect(await pay()).toMatchObject({ ok: false, status: 409 });
    expect(stripe.created).toEqual([8000]);
  });

  it("closes an open Checkout for another amount before starting one, and starts fresh once a payment is recorded", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "p3", "80.00");
    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    // A partial payment of 30.00: the 80.00 Checkout is expired so it can't also be paid.
    expect(data(await pay(30)).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");

    // cs_2 is paid and recorded; the remaining 50.00 gets a new Checkout.
    stripe.pay("cs_2", "paid");
    const event = JSON.stringify({
      id: "evt_p3",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 3000,
          currency: "usd",
          payment_intent: "pi_p3",
          metadata: { freshbos_kind: "invoice", invoice_source_id: "p3" },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_3");
    expect(stripe.created).toEqual([8000, 3000, 5000]);
  });

  it("Payment Options: partial payments and tips only when turned on; a tip is Other Income, not invoice payment", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "p9", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const portal = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data;
    const pay = (body: Record<string, unknown>) =>
      t.run(
        "public.invoiceCheckout",
        { token, ...body },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );

    // Off (the default): the portal offers neither, a partial amount is refused, and a tip is ignored.
    expect((await portal()).paymentOptions).toMatchObject({
      allowPartialPayments: false,
      allowTips: false,
    });
    expect(await pay({ amount: 30, tipAmount: 5 })).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay({ tipAmount: 5 })).url).toContain("cs_1");
    expect(stripe.created).toEqual([8000]);

    writeSettingsSection(t.db, "payment-options", { allowPartial: true, allowTips: true });
    expect((await portal()).paymentOptions).toMatchObject({
      allowPartialPayments: true,
      allowTips: true,
    });
    expect(await pay({ amount: 90 })).toMatchObject({ ok: false, status: 400 });
    expect(await pay({ tipAmount: -1 })).toMatchObject({ ok: false, status: 400 });
    // 30.00 of the invoice plus a 5.00 tip.
    expect(data(await pay({ amount: "30.00", tipAmount: "5.00" })).url).toContain("cs_2");
    expect(stripe.created).toEqual([8000, 3500]);

    const event = JSON.stringify({
      id: "evt_p9",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 3500,
          currency: "usd",
          payment_intent: "pi_p9",
          metadata: { freshbos_kind: "invoice", invoice_source_id: "p9", tip_amount: "5.00" },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
    const paid = t.sqlite
      .prepare("SELECT amount FROM payments WHERE invoice_source_id = 'p9'")
      .all() as Array<{ amount: string }>;
    expect(paid.map((p) => Number(p.amount))).toEqual([30]);
    const inv = t.db.select().from(invoices).where(eq(invoices.sourceId, "p9")).get()!;
    expect(Number(inv.outstanding)).toBe(50);
    const tips = t.sqlite
      .prepare("SELECT category_name, amount, currency_code FROM other_incomes")
      .all() as Array<{ category_name: string; amount: string; currency_code: string }>;
    expect(tips).toEqual([{ category_name: "Tips", amount: "5.00", currency_code: "USD" }]);
  });

  it("waits while a bank debit clears, and lets the client pay again when it fails", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p4", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "processing");
    expect(await pay()).toMatchObject({ ok: false, status: 409 });
    stripe.pay("cs_1", "failed");
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([8000, 8000]);
  });

  it("doesn't reuse an open Checkout after the invoice's currency changed", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p5", "100.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    t.db.update(invoices).set({ currencyCode: "CAD" }).where(eq(invoices.sourceId, "p5")).run();
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");
    expect(stripe.sessions.get("cs_2")!.currency).toBe("cad");
  });

  /** Records a Checkout payment of `amountMinor` on `invoiceSourceId` through the signed webhook. */
  async function webhookPaid(
    t: Awaited<ReturnType<typeof setup>>,
    sessionId: string,
    invoiceSourceId: string,
    amountMinor: number,
  ) {
    const event = JSON.stringify({
      id: `evt_${sessionId}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          amount_total: amountMinor,
          currency: "usd",
          payment_intent: `pi_${sessionId}`,
          metadata: { freshbos_kind: "invoice", invoice_source_id: invoiceSourceId },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
  }

  it("charges a partial amount only when partial payments are on, between the minimum and the balance", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "pp1", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number | string) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    const options = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .paymentOptions;

    // Off by default: only the whole balance.
    expect(await options()).toMatchObject({ allowPartialPayments: false, outstanding: "80.00" });
    expect(await pay(30)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay("80.00")).url).toBe("https://checkout.stripe.com/c/cs_1");

    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    expect(await options()).toMatchObject({ allowPartialPayments: true, minimum: "0.50" });
    for (const bad of [0, 0.49, 80.01, -5, "abc"]) {
      expect(await pay(bad)).toMatchObject({ ok: false, status: 400 });
    }
    expect(data(await pay(30)).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([8000, 3000]);

    // Recorded as a partial payment: the invoice is partly paid and 50.00 remains.
    stripe.pay("cs_2", "paid");
    await webhookPaid(t, "cs_2", "pp1", 3000);
    const inv = t.db.select().from(invoices).where(eq(invoices.sourceId, "pp1")).get()!;
    expect([inv.paidAmount, inv.outstanding, inv.paymentStatus]).toEqual([
      "30.00",
      "50.00",
      "partial",
    ]);
    expect(await pay(50.01)).toMatchObject({ ok: false, status: 400 });
  });

  it("lets an invoice's own setting override the Payment Options default", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const onToken = payable(t, "pp2", "80.00");
    const offToken = payable(t, "pp3", "80.00");
    t.db
      .update(invoices)
      .set({ rawJson: { allowPartialPayments: true } })
      .where(eq(invoices.sourceId, "pp2"))
      .run();
    t.db
      .update(invoices)
      .set({ rawJson: { allowPartialPayments: false } })
      .where(eq(invoices.sourceId, "pp3"))
      .run();
    t.signOut();
    fakeStripe();
    const pay = (token: string, amount: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    expect(data(await pay(onToken, 10)).url).toBeTruthy();
    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    expect(await pay(offToken, 10)).toMatchObject({ ok: false, status: 400 });
  });

  it("lets the client pay just the deposit, then the rest of the balance", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "pd1", "80.00");
    t.db
      .update(invoices)
      .set({ depositPercentage: "25", depositAmount: "20.00", rawJson: { depositPercent: 25 } })
      .where(eq(invoices.sourceId, "pd1"))
      .run();
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    const options = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .paymentOptions;

    expect(await options()).toMatchObject({
      allowPartialPayments: false,
      deposit: { amount: "20.00", due: "20.00", status: "due" },
    });
    // Partial payments are off, but the deposit can be paid on its own; other amounts can't.
    expect(await pay(10)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay(20)).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "paid");
    await webhookPaid(t, "cs_1", "pd1", 2000);

    expect(await options()).toMatchObject({
      outstanding: "60.00",
      deposit: { amount: "20.00", due: "0.00", status: "paid" },
    });
    // The deposit is paid: the rest is due as usual, in full.
    expect(await pay(20)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([2000, 6000]);
  });

  it("pays an accepted estimate's deposit on the invoice it becomes", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    const est = createTypedResource(t.db, "estimates", {
      currencyCode: "USD",
      depositAmount: 30,
      lines: [{ name: "Design", qty: 1, unitCost: "100.00" }],
    }) as Record<string, any>;
    await executeResourceAction(t.db, "estimates", String(est.sourceId), "mark_sent");
    const token = getOrCreatePublicToken(t.sqlite, "estimate", String(est.sourceId));
    t.signOut();
    const stripe = fakeStripe();
    const payDeposit = (pay?: "deposit" | "full") =>
      t.run(
        "public.estimateCheckout",
        { token, pay },
        "POST",
        `/api/public/estimates/${token}/checkout`,
      );
    const deposit = async () =>
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .deposit;

    expect(await deposit()).toMatchObject({
      amount: "30.00",
      due: "30.00",
      status: "due",
      payable: false,
    });
    // Accept first.
    expect(await payDeposit()).toMatchObject({ ok: false, status: 409 });
    expect(
      await t.run(
        "public.estimateAccept",
        { token, signerName: "Pat Client" },
        "POST",
        `/api/public/estimates/${token}/accept`,
      ),
    ).toMatchObject({ ok: true });
    expect(await deposit()).toMatchObject({ payable: true, invoiceUrl: null });

    const first = data(await payDeposit());
    expect(first.url).toBe("https://checkout.stripe.com/c/cs_1");
    // A second click reuses the invoice and its open Checkout.
    expect(data(await payDeposit()).url).toBe("https://checkout.stripe.com/c/cs_1");
    expect(stripe.created).toEqual([3000]);

    const inv = t.db
      .select()
      .from(invoices)
      .where(eq(invoices.estimateSourceId, String(est.sourceId)))
      .all();
    expect(inv).toHaveLength(1);
    expect([inv[0].amount, inv[0].displayStatus, inv[0].depositAmount]).toEqual([
      "100.00",
      "sent",
      "30.00",
    ]);
    expect(first.invoiceUrl).toContain("/view/invoice/");

    stripe.pay("cs_1", "paid");
    await webhookPaid(t, "cs_1", inv[0].sourceId, 3000);
    expect(await deposit()).toMatchObject({ due: "0.00", status: "paid", payable: false });
    const after = t.db.select().from(invoices).where(eq(invoices.sourceId, inv[0].sourceId)).get()!;
    expect([after.paidAmount, after.outstanding]).toEqual(["30.00", "70.00"]);
  });
});
