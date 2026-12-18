/**
 * Client portal accounts: a client signs in with a one-time email link and sees all of their own
 * invoices, estimates, payments and credits in one place (FreshBooks' client account,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548), and the projects they were
 * invited to, with each project's discussion and files.
 *
 * Security model:
 * - Every op is `access: "public"` as far as staff auth goes, and authenticates the CLIENT itself
 *   from the `freshbos_client_portal` cookie (client-portal-store.ts). A client session never becomes
 *   `ctx.session`, so it never passes staff RBAC, and a staff session never opens the portal.
 * - The client comes only from the session row on the server. No op takes a client id as input, and
 *   every query is filtered by that id.
 * - The session is re-checked on every request: the client must still exist and the session's
 *   email must still be the client's email, one of its contacts' emails, or a member of the client's
 *   own portal team (client-portal-team.ts). Team members see the same documents but can't manage
 *   the team or remove the saved card.
 * - Sign-in requests always get the same answer, whether or not the address belongs to a client.
 *   The email goes out after the response, so both answers take the same time. Links are
 *   single-use, expire in 15 minutes, are stored hashed, and are not written to the sent-email log.
 * - The per-document share links (/view/invoice/:token) keep working on their own; the portal links
 *   to them.
 */
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  clientContacts,
  clientPortalMembers,
  clients,
  creditNotes,
  estimates,
  invoices,
  payments,
  sentEmails,
} from "../../db/schema";
import { defaultClientEmail, documentTranslator } from "../../shared/document-i18n";
import {
  appendSignature,
  fillEmailTemplate,
  resolveEmailTemplate,
  usesField,
} from "../../shared/email-templates";
import { clientDocumentLocale } from "../document-locale";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { formatMinor, parseMinor } from "../../shared/money";
import { getOrCreatePublicToken, rateLimit } from "../services/auth-store";
import {
  CLIENT_PORTAL_INVITE_TTL_MS,
  CLIENT_PORTAL_COOKIE_NAME,
  CLIENT_PORTAL_COOKIE_PATH,
  CLIENT_PORTAL_SESSION_TTL_MS,
  consumeClientPortalLinkToken,
  createClientPortalLinkToken,
  createClientPortalSession,
  getClientPortalSession,
  parseClientPortalCookie,
  revokeClientPortalSession,
} from "../services/client-portal-store";
import type { ClientPortalSession } from "../services/client-portal-store";
import {
  createEmailTransport,
  EMAIL_NOT_CONFIGURED_MESSAGE,
  isEmailConfigured,
  parseAddress,
  resolveEmailTransportConfig,
} from "../services/email-service";
import { getBusinessProfile, readSettings } from "../settings-store";
import { emailLinkBase } from "./session";
import { invoicePaymentChoices } from "./public";
import {
  getStripeCheckoutConfig,
  invoiceOutstandingMinor,
  isInvoiceDraft,
  isInvoicePayable,
  publicBusiness,
  publicRateLimit,
} from "./public-shared";
import { sessionOf } from "./domain-shared";
import {
  detachDocumentAttachment,
  DOCUMENT_ATTACHMENT_RELATION,
  listDocumentAttachments,
} from "../repositories/files";
import { attachmentDto, MAX_PROJECT_FILES, readDocumentAttachment } from "./document-attachments";
import { storeUpload } from "./domain-files";
import { clientProject, clientProjects } from "./projects";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
/** At most this many client accounts get a link for one address. */
const MAX_CLIENTS_PER_EMAIL = 10;

export const GENERIC_LINK_MESSAGE =
  "If that address belongs to a client account, we've emailed a sign-in link. It works once and expires in 15 minutes.";
const INVALID_LINK = "This sign-in link is invalid, expired or already used. Request a new one.";

type ClientRow = typeof clients.$inferSelect;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

export function normalizeEmail(value: unknown): string | null {
  const email = lc(value);
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function isDeleted(row: { visibilityState: number | null }): boolean {
  return row.visibilityState === 1;
}

export function clientDisplayName(client: ClientRow): string {
  return (
    client.organization?.trim() ||
    [client.firstName, client.lastName].filter(Boolean).join(" ").trim() ||
    client.email ||
    "Client"
  );
}

/** Client ids (not deleted) whose own email, or one of whose contacts' emails, is `email`. */
export function clientsForEmail(ctx: Pick<OpContext, "db">, email: string): ClientRow[] {
  const byClientEmail = ctx.db
    .select()
    .from(clients)
    .where(sql`lower(trim(${clients.email})) = ${email}`)
    .all();
  const contactClientIds = ctx.db
    .select({ clientSourceId: clientContacts.clientSourceId })
    .from(clientContacts)
    .where(sql`lower(trim(${clientContacts.email})) = ${email}`)
    .all()
    .map((r) => r.clientSourceId);
  const memberClientIds = ctx.db
    .select({ clientSourceId: clientPortalMembers.clientSourceId })
    .from(clientPortalMembers)
    .where(eq(clientPortalMembers.email, email))
    .all()
    .map((r) => r.clientSourceId);
  const otherIds = [...contactClientIds, ...memberClientIds];
  const byContact = otherIds.length
    ? ctx.db.select().from(clients).where(inArray(clients.sourceId, otherIds)).all()
    : [];
  const seen = new Set<string>();
  const out: ClientRow[] = [];
  for (const c of [...byClientEmail, ...byContact]) {
    if (isDeleted(c) || seen.has(c.sourceId)) continue;
    seen.add(c.sourceId);
    out.push(c);
  }
  return out;
}

/**
 * How an address reaches a client's account: "holder" for the client's own email and the contacts
 * the business added (they manage the client's portal team), "member" for someone the client invited.
 */
export type PortalRole = "holder" | "member";

/** The client and the address's role, if the client still exists and `email` still belongs to it. */
export function activeClientFor(
  ctx: Pick<OpContext, "db">,
  clientSourceId: string,
  email: string,
): { client: ClientRow; role: PortalRole } | null {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client || isDeleted(client)) return null;
  if (lc(client.email) === email) return { client, role: "holder" };
  const contact = ctx.db
    .select({ id: clientContacts.id })
    .from(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`lower(trim(${clientContacts.email})) = ${email}`,
      ),
    )
    .get();
  if (contact) return { client, role: "holder" };
  const member = ctx.db
    .select({ sourceId: clientPortalMembers.sourceId })
    .from(clientPortalMembers)
    .where(
      and(
        eq(clientPortalMembers.clientSourceId, clientSourceId),
        eq(clientPortalMembers.email, email),
      ),
    )
    .get();
  return member ? { client, role: "member" } : null;
}

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------

function isHttps(ctx: Pick<OpContext, "env" | "request">): boolean {
  if (ctx.env.appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(ctx.request.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return ctx.request.forwardedProto === "https";
}

function setPortalCookie(ctx: OpContext, value: string, maxAgeSeconds: number) {
  ctx.appendHeader(
    "Set-Cookie",
    `${CLIENT_PORTAL_COOKIE_NAME}=${value}; Path=${CLIENT_PORTAL_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(ctx) ? "; Secure" : ""}`,
  );
}

const clearPortalCookie = (ctx: OpContext) => setPortalCookie(ctx, "", 0);

export type PortalAuth = {
  session: ClientPortalSession;
  client: ClientRow;
  role: PortalRole;
  token: string;
};

/** The signed-in client, or null. Only the portal cookie counts: never a bearer token or staff cookie. */
function portalAuth(ctx: OpContext): PortalAuth | null {
  const token = parseClientPortalCookie(ctx.request.cookie);
  if (!token) return null;
  const session = getClientPortalSession(ctx.sqlite, token);
  if (!session) return null;
  const access = activeClientFor(ctx, session.clientSourceId, session.email);
  if (!access) {
    // The client was deleted or this address was removed from it: end the session for good.
    revokeClientPortalSession(ctx.sqlite, token);
    return null;
  }
  return { session, client: access.client, role: access.role, token };
}

export function requirePortalAuth(ctx: OpContext): PortalAuth {
  const auth = portalAuth(ctx);
  if (!auth) {
    if (parseClientPortalCookie(ctx.request.cookie)) clearPortalCookie(ctx);
    throw new OpError(401, "Please sign in to your client account.");
  }
  return auth;
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

export const RequestLinkInput = z.object({
  email: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/portal/request-link { email }: emails a one-time sign-in link to a client. The answer
 * is the same whether or not the address belongs to a client.
 */
export const requestLink = defineOp({
  access: "public",
  input: RequestLinkInput,
  run: (ctx, input) => {
    const generic = { ok: true as const, message: GENERIC_LINK_MESSAGE };
    const email = normalizeEmail(input.email);
    if (!email) throw new OpError(400, "Enter a valid email address.");

    if (!rateLimit(`portal-link-ip:${ctx.request.clientIp}`, 5, FIFTEEN_MIN))
      throw new OpError(429, "Too many sign-in requests. Try again in a few minutes.");
    // Per address: quietly stop sending, so the limit says nothing about whether the account exists.
    if (!rateLimit(`portal-link-email:${email}`, 3, ONE_HOUR)) return generic;

    // Install-wide problems are reported the same way for every address.
    if (!isEmailConfigured(ctx.db)) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Client portal sign-in requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(503, "Client sign-in links are not available: APP_URL is not set.");
    }

    const matches = clientsForEmail(ctx, email).slice(0, MAX_CLIENTS_PER_EMAIL);
    if (matches.length === 0) return generic;

    const links = matches.map((client) => {
      const { token } = createClientPortalLinkToken(ctx.sqlite, client.sourceId, email);
      return { client, url: `${base}/portal#token=${encodeURIComponent(token)}` };
    });
    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    const linkText =
      links.length === 1
        ? links[0].url
        : links.map((l) => `${clientDisplayName(l.client)}:\n${l.url}`).join("\n\n");
    // In the (first) client's language, like the documents they're sent.
    const t = documentTranslator(clientDocumentLocale(ctx.db, links[0].client.sourceId).language);
    const body = [
      t("emailGreetingNoName"),
      t(links.length === 1 ? "portalSignInIntro" : "portalSignInIntroMany", {
        business: businessName,
      }),
      linkText,
      t("portalSignInExpiry"),
      businessName,
    ].join("\n\n");

    // Sent after the response, so a request for a real client answers as fast as one for an
    // unknown address. Straight through the transport, not sendEmail(): the sign-in link must not
    // be stored in the sent-email log, where staff could read and use it.
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    const from = config.from;
    if (transport && from) {
      runAfterResponse(ctx.services, "Client portal sign-in email", () =>
        transport.send({
          from,
          fromName: config.fromName,
          replyTo: config.replyTo,
          to: [email],
          cc: [],
          subject: t("portalSignInSubject", { business: businessName }),
          body,
        }),
      );
    }
    for (const { client } of links) {
      ctx.services.recordEvent("client_portal.link_requested", "client-portal", {
        clientSourceId: client.sourceId,
      });
    }
    return generic;
  },
});

export const VerifyLinkInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
});

/** POST /api/portal/verify { token }: trades a sign-in link for a client session cookie. */
export const verifyLink = defineOp({
  access: "public",
  input: VerifyLinkInput,
  run: (ctx, { token }) => {
    if (!rateLimit(`portal-verify-ip:${ctx.request.clientIp}`, 20, FIFTEEN_MIN))
      throw new OpError(429, "Too many attempts. Try again in a few minutes.");
    if (!token) throw new OpError(400, INVALID_LINK);
    const consumed = consumeClientPortalLinkToken(ctx.sqlite, token);
    if (!consumed) throw new OpError(400, INVALID_LINK);
    const access = activeClientFor(ctx, consumed.clientSourceId, consumed.email);
    if (!access) throw new OpError(400, INVALID_LINK);
    const { client, role } = access;

    // A stale portal session in this browser is replaced, never reused.
    const previous = parseClientPortalCookie(ctx.request.cookie);
    if (previous) revokeClientPortalSession(ctx.sqlite, previous);
    const created = createClientPortalSession(
      ctx.sqlite,
      client.sourceId,
      consumed.email,
      ctx.request.userAgent,
    );
    setPortalCookie(
      ctx,
      encodeURIComponent(created.token),
      Math.floor(CLIENT_PORTAL_SESSION_TTL_MS / 1000),
    );
    if (role === "member") {
      ctx.db
        .update(clientPortalMembers)
        .set({ lastSignInAt: new Date().toISOString() })
        .where(
          and(
            eq(clientPortalMembers.clientSourceId, client.sourceId),
            eq(clientPortalMembers.email, consumed.email),
          ),
        )
        .run();
    }
    ctx.services.recordEvent("client_portal.login", "client-portal", {
      clientSourceId: client.sourceId,
    });
    return sessionPayload(ctx, { client, role, email: consumed.email });
  },
});

function sessionPayload(
  ctx: OpContext,
  who: { client: ClientRow; role: PortalRole; email: string } | null,
) {
  if (!who)
    return { ok: true as const, authenticated: false as const, business: publicBusiness(ctx) };
  return {
    ok: true as const,
    authenticated: true as const,
    client: { name: clientDisplayName(who.client), email: who.email },
    // Only the client's own addresses manage the client's portal team.
    canManageTeam: who.role === "holder",
    business: publicBusiness(ctx),
  };
}

/** GET /api/portal/session: who is signed in to the client portal (if anyone). */
export const portalSession = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-session");
    const auth = portalAuth(ctx);
    if (!auth && parseClientPortalCookie(ctx.request.cookie)) clearPortalCookie(ctx);
    return sessionPayload(
      ctx,
      auth ? { client: auth.client, role: auth.role, email: auth.session.email } : null,
    );
  },
});

/** POST /api/portal/logout: ends the client portal session. Never touches a staff session. */
export const portalLogout = defineOp({
  access: "public",
  run: (ctx) => {
    const token = parseClientPortalCookie(ctx.request.cookie);
    if (token) revokeClientPortalSession(ctx.sqlite, token);
    clearPortalCookie(ctx);
    return { ok: true as const, authenticated: false as const };
  },
});

const isDraftStatus = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

function addTo(map: Map<string, number>, currency: string, minor: number) {
  if (minor === 0) return;
  map.set(currency, (map.get(currency) ?? 0) + minor);
}

const totalsList = (map: Map<string, number>) =>
  [...map.entries()]
    .filter(([, minor]) => minor !== 0)
    .map(([currencyCode, minor]) => ({ currencyCode, amount: formatMinor(minor) }));

/**
 * GET /api/portal/documents: the signed-in client's invoices, estimates, payments and credits.
 * Drafts and deleted records are never shown. Each invoice and estimate links to its share page.
 */
export const portalDocuments = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-docs", 60);
    const { client, session } = requirePortalAuth(ctx);
    const { db, sqlite } = ctx;
    const clientId = client.sourceId;
    const fallbackCurrency = client.currencyCode || getBusinessProfile(db).currency || "USD";

    const invoiceRows = db
      .select()
      .from(invoices)
      .where(eq(invoices.clientSourceId, clientId))
      .orderBy(desc(invoices.createDate), desc(invoices.id))
      .all()
      .filter((inv) => !isDeleted(inv) && !isInvoiceDraft(inv));
    const outstanding = new Map<string, number>();
    const onlinePayment = Boolean(getStripeCheckoutConfig(ctx));
    const invoiceList = invoiceRows.map((inv) => {
      const currencyCode = inv.currencyCode || fallbackCurrency;
      const outstandingMinor = Math.max(0, invoiceOutstandingMinor(inv));
      addTo(outstanding, currencyCode, outstandingMinor);
      const token = getOrCreatePublicToken(sqlite, "invoice", inv.sourceId);
      const payable = onlinePayment && isInvoicePayable(inv);
      const choices = payable ? invoicePaymentChoices(ctx, inv) : null;
      return {
        // The share token identifies the invoice when paying several at once.
        token,
        payable,
        // What may be paid on it: the balance, the deposit still due, or (partial payments on) an amount between.
        payment: choices
          ? {
              allowPartial: choices.allowPartial,
              minimum: formatMinor(choices.minimumMinor),
              depositDue: choices.depositDueMinor > 0 ? formatMinor(choices.depositDueMinor) : null,
              // A payment schedule's next installment: what's owed on it now.
              installmentDue: choices.installment
                ? formatMinor(choices.installment.dueMinor)
                : null,
            }
          : null,
        invoiceNumber: inv.invoiceNumber ?? "",
        status: inv.v3Status ?? inv.displayStatus ?? inv.status ?? "",
        createDate: inv.createDate ?? "",
        dueDate: inv.dueDate ?? "",
        amount: formatMinor(parseMinor(inv.amount)),
        paidAmount: formatMinor(parseMinor(inv.paidAmount)),
        outstanding: formatMinor(outstandingMinor),
        currencyCode,
        url: `/view/invoice/${token}`,
      };
    });

    const estimateList = db
      .select()
      .from(estimates)
      .where(eq(estimates.clientSourceId, clientId))
      .orderBy(desc(estimates.createDate), desc(estimates.id))
      .all()
      .filter(
        (est) =>
          !isDeleted(est) &&
          !isDraftStatus(est.status, est.uiStatus, est.displayStatus, est.v3Status),
      )
      .map((est) => ({
        token: getOrCreatePublicToken(sqlite, "estimate", est.sourceId),
        estimateNumber: est.estimateNumber ?? "",
        status: est.uiStatus ?? est.v3Status ?? est.displayStatus ?? est.status ?? "",
        isProposal: Boolean(est.isProposal),
        createDate: est.createDate ?? "",
        amount: formatMinor(parseMinor(est.amount)),
        currencyCode: est.currencyCode || fallbackCurrency,
        url: `/view/estimate/${getOrCreatePublicToken(sqlite, "estimate", est.sourceId)}`,
      }));

    // Payments on this client's visible invoices, plus payments recorded against the client directly.
    const invoiceNumbers = new Map(invoiceRows.map((inv) => [inv.sourceId, inv.invoiceNumber]));
    const invoiceIds = [...invoiceNumbers.keys()];
    const paymentRows = db
      .select()
      .from(payments)
      .where(
        and(
          sql`${payments.visibilityState} IS NOT 1`,
          or(
            invoiceIds.length ? inArray(payments.invoiceSourceId, invoiceIds) : sql`0`,
            and(
              sql`coalesce(${payments.invoiceSourceId}, '') = ''`,
              eq(payments.clientSourceId, clientId),
            ),
          ),
        ),
      )
      .orderBy(desc(payments.date), desc(payments.id))
      .all();
    const paymentList = paymentRows.map((p) => ({
      date: p.date ?? "",
      amount: formatMinor(parseMinor(p.amount)),
      currencyCode: p.currencyCode || fallbackCurrency,
      type: p.type ?? "",
      invoiceNumber: p.invoiceSourceId ? (invoiceNumbers.get(p.invoiceSourceId) ?? "") : "",
    }));

    const creditBalance = new Map<string, number>();
    const creditList = db
      .select()
      .from(creditNotes)
      .where(eq(creditNotes.clientSourceId, clientId))
      .orderBy(desc(creditNotes.date), desc(creditNotes.id))
      .all()
      .filter((c) => !isDeleted(c) && !isDraftStatus(c.status, c.displayStatus, c.v3Status))
      .map((c) => {
        const currencyCode = c.currencyCode || fallbackCurrency;
        const remainingMinor = Math.max(0, parseMinor(c.remainingAmount));
        addTo(creditBalance, currencyCode, remainingMinor);
        return {
          creditNumber: c.creditNumber ?? "",
          date: c.date ?? "",
          description: c.description ?? "",
          amount: formatMinor(parseMinor(c.amount)),
          remaining: formatMinor(remainingMinor),
          currencyCode,
          status: c.v3Status ?? c.displayStatus ?? c.status ?? "",
        };
      });

    return {
      ok: true as const,
      data: {
        // currencyCode: what an empty total (no balance, no credit) is shown in.
        client: { name: clientDisplayName(client), currencyCode: fallbackCurrency },
        business: publicBusiness(ctx),
        onlinePayment,
        // The client's language, for the portal's words (see shared/document-i18n.ts).
        documentLocale: clientDocumentLocale(db, clientId),
        totals: { outstanding: totalsList(outstanding), credit: totalsList(creditBalance) },
        invoices: invoiceList,
        estimates: estimateList,
        payments: paymentList,
        credits: creditList,
        // Projects the client was invited to: their discussion and files.
        projects: clientProjects(ctx, clientId).map((p) => ({
          id: p.sourceId,
          title: p.title ?? "",
          description: p.description ?? "",
          dueDate: p.dueDate ?? "",
          complete: Boolean(p.complete),
          files: portalFiles(ctx, p.sourceId, session.email),
        })),
      },
    };
  },
});

export const PortalProjectFileInput = z.object({
  projectSourceId: z.string().min(1).max(200),
  fileSourceId: z.string().min(1).max(300),
});

/**
 * GET /api/portal/projects/:projectSourceId/files/:fileSourceId: a file of a project the signed-in
 * client was invited to. Any other project or file answers 404.
 */
export const portalProjectFile = defineOp({
  access: "public",
  input: PortalProjectFileInput,
  run: (ctx, { projectSourceId, fileSourceId }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client } = requirePortalAuth(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    return readDocumentAttachment(ctx, "project", project.sourceId, fileSourceId);
  },
});

/** The client-facing list of a project's files: which ones this person shared (and may remove). */
function portalFiles(ctx: Pick<OpContext, "db">, projectSourceId: string, email: string) {
  return listDocumentAttachments(ctx.db, "project", projectSourceId).map((a) => ({
    ...attachmentDto(a),
    mine: Boolean(a.uploadedByClient) && a.uploadedByEmail === email,
  }));
}

/** Files an invited client can add to one project per hour, and from one address per 10 minutes. */
export const PORTAL_PROJECT_UPLOADS_PER_HOUR = 30;
const PORTAL_UPLOADS_PER_IP = 10;

export const PortalProjectUploadInput = z.object({
  projectSourceId: z.string().min(1).max(200),
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
});

/**
 * POST /api/portal/projects/:projectSourceId/files: an invited client shares a file on the project
 * (FreshBooks: clients post files in a project's discussion). The same checks as the team's uploads
 * (size, type sniffed from the bytes, the project's file limit), rate limited, and the owners are
 * emailed (Settings → Notifications → "A client comments…").
 */
export const portalProjectFileUpload = defineOp({
  access: "public",
  input: PortalProjectUploadInput,
  run: async (ctx, { projectSourceId, filename, bytes }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client, session } = requirePortalAuth(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    if (
      !rateLimit(
        `portal-upload-ip:${ctx.request.clientIp}`,
        PORTAL_UPLOADS_PER_IP,
        10 * 60 * 1000,
      ) ||
      !rateLimit(
        `portal-upload-project:${project.sourceId}`,
        PORTAL_PROJECT_UPLOADS_PER_HOUR,
        ONE_HOUR,
      )
    )
      throw new OpError(429, "Too many uploads. Please wait a few minutes.", {
        code: "rate_limited",
      });
    if (listDocumentAttachments(ctx.db, "project", project.sourceId).length >= MAX_PROJECT_FILES)
      throw new OpError(400, `A project can have at most ${MAX_PROJECT_FILES} files.`, {
        code: "too_many_files",
      });
    const file = await storeUpload(
      ctx,
      {
        filename,
        bytes,
        entityType: "project",
        entitySourceId: project.sourceId,
        relation: DOCUMENT_ATTACHMENT_RELATION,
      },
      { uploadedByClient: client.sourceId, uploadedByEmail: session.email },
    );
    ctx.services.recordEvent("project.client_file_added", "client-portal", {
      projectSourceId: project.sourceId,
      clientSourceId: client.sourceId,
      fileSourceId: file.sourceId,
      filename: file.originalFilename,
      authorName: clientDisplayName(client),
      authorEmail: session.email,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: portalFiles(ctx, project.sourceId, session.email) };
  },
});

/**
 * DELETE /api/portal/projects/:projectSourceId/files/:fileSourceId: a client removes a file they
 * shared. The team's files, and files someone else at the client shared, can't be removed here.
 */
export const portalProjectFileDelete = defineOp({
  access: "public",
  input: PortalProjectFileInput,
  run: async (ctx, { projectSourceId, fileSourceId }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client, session } = requirePortalAuth(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    const file = listDocumentAttachments(ctx.db, "project", project.sourceId).find(
      (a) => a.fileSourceId === fileSourceId,
    );
    if (!file) throw new OpError(404, "File not found");
    if (file.uploadedByClient !== client.sourceId || file.uploadedByEmail !== session.email)
      throw new OpError(403, "You can only remove files you shared.", { code: "not_yours" });
    const { storageKey } = detachDocumentAttachment(
      ctx.db,
      "project",
      project.sourceId,
      fileSourceId,
    );
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    ctx.services.recordEvent("project.client_file_removed", "client-portal", {
      projectSourceId: project.sourceId,
      clientSourceId: client.sourceId,
      fileSourceId,
    });
    return { ok: true as const, data: portalFiles(ctx, project.sourceId, session.email) };
  },
});

export const PortalInviteInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * POST /api/clients/:sourceId/portal-invite: emails the client a one-time link to their client
 * account (FreshBooks invites clients to create an account from the documents they're sent). Owners
 * and admins only. The link works once and expires in 7 days; the email is sent straight through the
 * transport, and the copy kept in the client's email history has the link left out, so nobody on
 * the team can sign in as the client.
 */
export const portalInvite = defineOp({
  access: "session",
  input: PortalInviteInput,
  run: async (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can send portal invites");
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    if (!client || isDeleted(client)) throw new OpError(404, "Client not found");
    assertVisible(ctx, "clients", client);
    const email = normalizeEmail(client.email);
    if (!email)
      throw new OpError(400, "Add an email address to this client before sending a portal invite.");
    if (!isEmailConfigured(ctx.db)) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base)
      throw new OpError(
        503,
        "Set APP_URL first: portal invites link to your Freshbos address, and it isn't known yet.",
      );
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    if (!transport || !config.from) throw new OpError(503, EMAIL_NOT_CONFIGURED_MESSAGE);

    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    const { token } = createClientPortalLinkToken(
      ctx.sqlite,
      client.sourceId,
      email,
      CLIENT_PORTAL_INVITE_TTL_MS,
    );
    // The Client account invite template (Settings → Email → Email templates): the built-in text in
    // the client's language, or the business's own, which must keep the sign-in link.
    const settings = readSettings(ctx.db) as Record<string, unknown>;
    const template = resolveEmailTemplate(settings, "portal_invite");
    const firstName = client.firstName?.trim();
    const clientName =
      client.organization || [client.firstName, client.lastName].filter(Boolean).join(" ") || "";
    const custom = Boolean(template.body.trim());
    const builtIn = defaultClientEmail({
      language: clientDocumentLocale(ctx.db, client.sourceId).language,
      kind: "portal_invite",
      hasName: Boolean(firstName),
    });
    const vars = (link: string): Record<string, string> => ({
      client_first_name: firstName || clientName,
      client_name: clientName,
      company_name: businessName,
      business_name: businessName,
      account_link: `${base}/portal`,
      sign_in_link: link,
      signature: template.effectiveSignature || (custom ? "" : businessName),
    });
    const compose = (link: string) => {
      const bodyTemplate = custom ? template.body : builtIn.body;
      let body = fillEmailTemplate(bodyTemplate, vars(link));
      if (custom && !usesField(bodyTemplate, "sign_in_link")) body = `${body}\n\n${link}`;
      if (custom && !usesField(bodyTemplate, "signature"))
        body = appendSignature(body, template.effectiveSignature);
      return body;
    };
    const subject = fillEmailTemplate(
      template.subject.trim() ? template.subject : builtIn.subject,
      vars(""),
    )
      .replaceAll(/\s+/g, " ")
      .slice(0, 300);

    const sentAt = new Date().toISOString();
    let status: "sent" | "failed" = "sent";
    let errorMessage: string | null = null;
    try {
      await transport.send({
        from: config.from,
        fromName: config.fromName,
        replyTo: parseAddress(template.effectiveReplyTo) ?? config.replyTo,
        to: [email],
        cc: [],
        subject,
        body: compose(`${base}/portal#token=${encodeURIComponent(token)}`),
      });
    } catch (err) {
      status = "failed";
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const emailSourceId = `email-${crypto.randomUUID()}`;
    ctx.db
      .insert(sentEmails)
      .values({
        sourceId: emailSourceId,
        clientSourceId: client.sourceId,
        entityType: "client_portal_invite",
        entitySourceId: client.sourceId,
        toEmail: email,
        ccEmail: null,
        subject,
        body: compose("[one-time sign-in link, not stored]"),
        status,
        sentAt,
        rawJson: {
          id: emailSourceId,
          entity_type: "client_portal_invite",
          status,
          sent_at: sentAt,
          provider: transport.provider,
          delivery_detail:
            status === "sent" ? `Delivered via ${transport.label}` : `Error: ${errorMessage}`,
        },
      })
      .run();
    if (status === "failed")
      throw new OpError(502, `The invite couldn't be delivered: ${errorMessage}`);
    ctx.services.recordEvent("client_portal.invite_sent", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: client.sourceId,
    });
    return { ok: true as const, email };
  },
});

export const clientPortalOps = {
  "clients.portalInvite": portalInvite,
  "portal.requestLink": requestLink,
  "portal.verify": verifyLink,
  "portal.session": portalSession,
  "portal.logout": portalLogout,
  "portal.documents": portalDocuments,
  "portal.projectFile": portalProjectFile,
  "portal.projectFileUpload": portalProjectFileUpload,
  "portal.projectFileDelete": portalProjectFileDelete,
} as const;
