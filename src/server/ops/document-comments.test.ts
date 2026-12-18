import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  createSession,
  getOrCreatePublicToken,
  resetRateLimit,
  SESSION_COOKIE_NAME,
} from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { resolveShareLinks } from "../notifications/notification-emails";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { MAX_COMMENT_LENGTH } from "./document-comments";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const nextIp = () => `10.77.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup(opts: { email?: boolean; stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe ? { stripeSecretKey: "sk_test_c", stripeWebhookSecret: "whsec_c" } : {},
  );
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  if (opts.stripe) writeSettingsSection(t.db, "payments", { stripe: true });
  const staffCookie = t.getCookie();
  const sent: Array<{ to: string[]; subject: string; text: string }> = [];
  if (opts.email !== false) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sent.push({ to: m.to, subject: m.subject, text: m.text });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }

  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", {
    organization: "Acme Inc.",
    firstName: "Ada",
    email: "ap@acme.example.com",
  });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });

  const invoice = (sourceId: string, values: Partial<typeof schema.invoices.$inferInsert>) => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        status: "sent",
        currencyCode: "USD",
        amount: "100.00",
        outstanding: "100.00",
        paidAmount: "0",
        rawJson: {},
        ...values,
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };
  const tokens = {
    a1: invoice("a1", { clientSourceId: "c-acme" }),
    aDraft: invoice("a-draft", { clientSourceId: "c-acme", status: "draft" }),
    aDeleted: invoice("a-del", { clientSourceId: "c-acme", visibilityState: 1 }),
    g1: invoice("g1", { clientSourceId: "c-globex" }),
    e1: (() => {
      t.db
        .insert(schema.estimates)
        .values({
          sourceId: "e1",
          estimateNumber: "E-1",
          clientSourceId: "c-acme",
          status: "sent",
          amount: "300.00",
          rawJson: {},
        })
        .run();
      return getOrCreatePublicToken(t.sqlite, "estimate", "e1");
    })(),
  };

  const portalCookie = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const acme = portalCookie("c-acme", "ap@acme.example.com");
  const globex = portalCookie("c-globex", "billing@globex.example.com");

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    opts2: { cookie?: string; ip?: string } = {},
  ) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": opts2.ip ?? nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts2.cookie ? { Cookie: opts2.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const staff = (method: string, path: string, body?: unknown, cookie = staffCookie) =>
    call(method, path, body, { cookie });
  const signInAs = (role: string) => {
    const member = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(createSession(t.sqlite, member.userSourceId).token)}`;
  };
  const outbox = () => t.db.select().from(schema.notificationEmails).all();
  const comments = () => t.db.select().from(schema.documentComments).all();

  return { t, sent, tokens, acme, globex, call, staff, signInAs, outbox, comments, staffCookie };
}

describe("comments from the share page", () => {
  it("lets the holder of the link read and add comments; the team shows as the business", async () => {
    const s = await setup();
    const path = `/api/public/invoices/${s.tokens.a1}/comments`;
    expect((await s.call("GET", path)).json.data).toEqual([]);

    const posted = await s.call("POST", path, { body: "  Can we pay in two parts?  " });
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    expect(posted.json.data).toMatchObject([
      { fromClient: true, author: "Acme Inc.", body: "Can we pay in two parts?" },
    ]);

    await s.staff("POST", "/api/invoices/a1/comments", { body: "Yes, that works." });
    const thread = (await s.call("GET", path)).json.data;
    expect(thread).toHaveLength(2);
    // The client never sees a team member's name or email.
    expect(thread[1]).toMatchObject({ fromClient: false, author: TEST_BUSINESS.name });
    expect(JSON.stringify(thread)).not.toContain(TEST_OWNER.email);
  });

  it("works on estimates, and never on drafts, deleted or unknown documents", async () => {
    const s = await setup();
    expect(
      (await s.call("POST", `/api/public/estimates/${s.tokens.e1}/comments`, { body: "Hi" }))
        .status,
    ).toBe(200);
    for (const token of [s.tokens.aDraft, s.tokens.aDeleted, "made-up-token-made-up"]) {
      expect((await s.call("GET", `/api/public/invoices/${token}/comments`)).status).toBe(404);
      expect(
        (await s.call("POST", `/api/public/invoices/${token}/comments`, { body: "Hi" })).status,
      ).toBe(404);
    }
    // An invoice token doesn't open the estimate thread.
    expect((await s.call("GET", `/api/public/estimates/${s.tokens.a1}/comments`)).status).toBe(404);
    expect(s.comments()).toHaveLength(1);
  });

  it("keeps comments plain text: trimmed, length-limited, control characters removed", async () => {
    const s = await setup();
    const path = `/api/public/invoices/${s.tokens.a1}/comments`;
    expect((await s.call("POST", path, { body: "   " })).status).toBe(400);
    expect((await s.call("POST", path, {})).status).toBe(400);
    const long = await s.call("POST", path, { body: "x".repeat(MAX_COMMENT_LENGTH + 1) });
    expect(long.status).toBe(400);
    expect(long.json).toMatchObject({ code: "comment_too_long", max: MAX_COMMENT_LENGTH });
    expect((await s.call("POST", path, { body: "y".repeat(MAX_COMMENT_LENGTH) })).status).toBe(200);

    const html = '<img src=x onerror="alert(1)"> & <b>bold</b>';
    const res = await s.call("POST", path, { body: `${html}\u0000‮\r\nline two` });
    // Stored and returned as the text the client typed: the pages render it as text, never HTML.
    expect(res.json.data.at(-1).body).toBe(`${html}\nline two`);
  });

  it("rate limits comments per IP and per document", async () => {
    const s = await setup();
    const path = `/api/public/invoices/${s.tokens.a1}/comments`;
    const ip = nextIp();
    for (let i = 0; i < 5; i++)
      expect((await s.call("POST", path, { body: `n${i}` }, { ip })).status).toBe(200);
    const limited = await s.call("POST", path, { body: "again" }, { ip });
    expect(limited.status).toBe(429);
    expect(limited.json.code).toBe("rate_limited");
    // Per document, across addresses.
    resetRateLimit(`comment-doc:invoice:a1`);
    for (let i = 0; i < 20; i++)
      expect((await s.call("POST", path, { body: `m${i}` })).status).toBe(200);
    expect((await s.call("POST", path, { body: "one more" })).status).toBe(429);
    resetRateLimit(`comment-doc:invoice:a1`);
  });
});

describe("comments in the client portal", () => {
  it("lets the signed-in client comment on their own documents only", async () => {
    const s = await setup();
    const own = await s.call(
      "POST",
      "/api/portal/comments",
      { kind: "invoice", token: s.tokens.a1, body: "Sent the PO." },
      { cookie: s.acme },
    );
    expect(own.status, JSON.stringify(own.json)).toBe(200);
    expect(s.comments()[0]).toMatchObject({
      clientSourceId: "c-acme",
      authorType: "client",
      authorEmail: "ap@acme.example.com",
    });
    const list = await s.call(
      "GET",
      `/api/portal/comments?kind=invoice&token=${s.tokens.a1}`,
      undefined,
      { cookie: s.acme },
    );
    expect(list.json.data).toHaveLength(1);

    // Globex can't read or write on Acme's invoice, and Acme can't on Globex's.
    expect(
      (
        await s.call("GET", `/api/portal/comments?kind=invoice&token=${s.tokens.a1}`, undefined, {
          cookie: s.globex,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await s.call(
          "POST",
          "/api/portal/comments",
          { kind: "invoice", token: s.tokens.g1, body: "x" },
          { cookie: s.acme },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await s.call(
          "POST",
          "/api/portal/comments",
          { kind: "invoice", token: s.tokens.aDraft, body: "x" },
          { cookie: s.acme },
        )
      ).status,
    ).toBe(404);
    expect(s.comments()).toHaveLength(1);
  });

  it("needs a client portal session", async () => {
    const s = await setup();
    const body = { kind: "estimate", token: s.tokens.e1, body: "x" };
    expect((await s.call("POST", "/api/portal/comments", body)).status).toBe(401);
    expect(
      (await s.call("POST", "/api/portal/comments", body, { cookie: s.staffCookie })).status,
    ).toBe(401);
    expect(s.comments()).toHaveLength(0);
  });
});

describe("comments in the app", () => {
  it("shows the thread to the team with who wrote what, and posts replies", async () => {
    const s = await setup();
    await s.call(
      "POST",
      "/api/portal/comments",
      { kind: "estimate", token: s.tokens.e1, body: "Is tax included?" },
      { cookie: s.acme },
    );
    const reply = await s.staff("POST", "/api/estimates/e1/comments", { body: "It is." });
    expect(reply.status).toBe(200);
    const list = await s.staff("GET", "/api/estimates/e1/comments");
    expect(list.json.data).toMatchObject([
      { fromClient: true, author: "Acme Inc.", authorEmail: "ap@acme.example.com" },
      { fromClient: false, author: `${TEST_OWNER.firstName} ${TEST_OWNER.lastName}` },
    ]);
    expect(list.json.shareUrl).toBe(`/view/estimate/${s.tokens.e1}`);
    expect((await s.staff("GET", "/api/invoices/nope/comments")).status).toBe(404);
  });

  it("follows the role's access to invoices", async () => {
    const s = await setup();
    // Without a session.
    expect((await s.call("GET", "/api/invoices/a1/comments")).status).toBe(401);
    // A role without the Invoices module.
    const employee = s.signInAs("employee");
    expect((await s.staff("GET", "/api/invoices/a1/comments", undefined, employee)).status).toBe(
      403,
    );
    expect(
      (await s.staff("POST", "/api/invoices/a1/comments", { body: "x" }, employee)).status,
    ).toBe(403);
    expect(s.comments()).toHaveLength(0);
  });
});

describe("comment notifications", () => {
  it("emails the owners about a client's comment, behind its own switch", async () => {
    const s = await setup();
    await s.call("POST", `/api/public/invoices/${s.tokens.a1}/comments`, {
      body: "Please resend the PDF.",
    });
    const [mail] = s.outbox();
    expect(mail).toMatchObject({
      kind: "client_comment",
      recipient: "owner",
      toEmail: TEST_OWNER.email,
      subject: "Acme Inc. commented on invoice A1",
    });
    expect(mail.body).toContain("> Please resend the PDF.");
    expect(mail.body).toContain("https://books.example.com/invoices/a1");
    expect(mail.body).toContain(
      "A client comments on an invoice, estimate or project, or shares a project file",
    );

    writeSettingsSection(s.t.db, "notifications", { clientComment: false });
    await s.call("POST", `/api/public/invoices/${s.tokens.a1}/comments`, { body: "Again" });
    expect(s.outbox()).toHaveLength(1);
  });

  it("emails the client about the team's reply, in the client's language, with the document's link", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    await s.staff("POST", "/api/invoices/a1/comments", { body: "Merci, c'est noté." });
    const [mail] = s.outbox();
    expect(mail).toMatchObject({
      kind: "comment_reply",
      recipient: "client",
      toEmail: "ap@acme.example.com",
      subject: `${TEST_BUSINESS.name} a répondu au sujet de Facture A1`,
    });
    expect(mail.body).toMatch(/^Bonjour Ada,/);
    expect(mail.body).toContain("Merci, c'est noté.");
    // The share link is put in when the email is sent, never stored (see resolveShareLinks).
    expect(mail.body).not.toContain(s.tokens.a1);
    expect(resolveShareLinks(mail.body).sent).toContain(
      `Voir la conversation et répondre : https://books.example.com/view/invoice/${s.tokens.a1}`,
    );
  });

  it("queues nothing when email isn't set up", async () => {
    const s = await setup({ email: false });
    await s.call("POST", `/api/public/invoices/${s.tokens.a1}/comments`, { body: "Hello" });
    await s.staff("POST", "/api/invoices/a1/comments", { body: "Hi" });
    expect(s.outbox()).toHaveLength(0);
    expect(s.comments()).toHaveLength(2);
  });
});

describe("payment errors clients see", () => {
  it("never passes Stripe's own message to the client; the owner finds it in the event log", async () => {
    const s = await setup({ stripe: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { message: "Invalid API Key provided: sk_test_***c" } },
          { status: 401 },
        ),
      ),
    );
    const single = await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {});
    expect(single.status).toBe(502);
    expect(single.json.code).toBe("payment_unavailable");
    expect(JSON.stringify(single.json)).not.toMatch(/API Key|sk_test/);

    const portal = await s.call(
      "POST",
      "/api/portal/checkout",
      { invoices: [{ token: s.tokens.a1 }] },
      { cookie: s.acme },
    );
    expect(portal.status).toBe(502);
    expect(portal.json.code).toBe("payment_unavailable");
    expect(JSON.stringify(portal.json)).not.toMatch(/API Key|sk_test/);

    const logged = s.t.db
      .select()
      .from(schema.appEvents)
      .where(eq(schema.appEvents.type, "stripe.checkout_failed"))
      .all();
    expect(logged).toHaveLength(2);
    expect(JSON.stringify(logged[0].payloadJson)).toContain("Invalid API Key");
  });

  it("labels the errors a client can act on", async () => {
    const s = await setup({ stripe: true });
    const paid = await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {
      amount: "12.34",
    });
    expect(paid.json.code).toBe("invalid_amount");
    s.t.db
      .update(schema.invoices)
      .set({ outstanding: "0", v3Status: "paid" })
      .where(eq(schema.invoices.sourceId, "a1"))
      .run();
    expect((await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {})).json.code).toBe(
      "not_payable",
    );
  });
});

describe("the sign-in email", () => {
  it("is in the client's language", async () => {
    const s = await setup();
    s.t.db
      .update(schema.clients)
      .set({ language: "de" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    resetRateLimit("portal-link-email:ap@acme.example.com");
    expect(
      (await s.call("POST", "/api/portal/request-link", { email: "ap@acme.example.com" })).status,
    ).toBe(200);
    // Sent after the response.
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    expect(s.sent[0].subject).toBe(`Anmeldung in Ihrem Kundenkonto bei ${TEST_BUSINESS.name}`);
    expect(s.sent[0].text).toContain("Der Link funktioniert einmal");
    expect(s.sent[0].text).toMatch(/\/portal#token=/);
  });
});
