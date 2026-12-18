/**
 * Comment threads on invoices and estimates (FreshBooks: clients comment on an invoice or estimate
 * from the client view, and the business replies from the document;
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * Three ways in, one thread per document:
 * - The share page (/view/invoice/:token): whoever holds the private link is the client, as for
 *   paying or accepting. GET / POST /api/public/{invoices|estimates}/:token/comments.
 * - The client portal (/portal): the signed-in client, only on their own documents.
 *   GET / POST /api/portal/comments.
 * - The app: team members who can see the document. GET / POST /api/{invoices|estimates}/:id/comments.
 *
 * Project discussions use the same threads (FreshBooks: a project's Discuss tab, where the team and
 * the invited client post; the client reaches it from the Projects section of their client account,
 * https://support.freshbooks.com/hc/en-us/articles/227401948). The team posts from the project
 * page (GET / POST /api/projects/:id/comments, for members who may see the project); an invited
 * client posts from the client portal (GET / POST /api/portal/projects/:id/comments). There's no
 * share-page link for a project: the client signs in.
 *
 * Comments are plain text (never HTML: the pages render them as text, emails are plain text),
 * trimmed, at most 2,000 characters, without control characters. Client comments are rate limited
 * per IP and per document. A new comment emails the other side: the business owners (Settings →
 * Notifications → "A client comments on an invoice, estimate or project, or shares a project file") or the client.
 */
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { clients, documentComments, estimates, invoices, projects } from "../../db/schema";
import { getOrCreatePublicToken, rateLimit } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { APP_NAME } from "../../shared/app-info";
import { clientDisplayName, requirePortalAuth } from "./client-portal";
import { sessionOf } from "./domain-shared";
import {
  findEstimateByToken,
  findInvoiceByToken,
  isInvoiceDraft,
  publicRateLimit,
} from "./public-shared";
import { clientProject, projectIsDeleted } from "./projects";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const MAX_COMMENT_LENGTH = 2000;
const ONE_HOUR = 60 * 60 * 1000;

export type CommentKind = "invoice" | "estimate";
/** What a thread belongs to: an invoice, an estimate or a project (its discussion). */
export type ThreadKind = CommentKind | "project";
type InvoiceRow = typeof invoices.$inferSelect;
type EstimateRow = typeof estimates.$inferSelect;
type DocumentRow = InvoiceRow | EstimateRow;
type CommentRow = typeof documentComments.$inferSelect;
/** The record a comment is on. */
type ThreadTarget = { sourceId: string; clientSourceId: string | null };

const Kind = z.enum(["invoice", "estimate"]);
const StaffKind = z.enum(["invoice", "estimate", "project"]);
const Body = z.unknown().transform((v) => (typeof v === "string" ? v : ""));

/** The comment as stored: plain text, control characters removed, trimmed. Throws when empty or too long. */
export function cleanCommentBody(value: string): string {
  const body = value
    .replaceAll(/\r\n?/g, "\n")
    // Control characters (keeping newlines and tabs), and bidi overrides that could disguise text.
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/g, "")
    .trim();
  if (!body) throw new OpError(400, "Write a comment first.", { code: "comment_empty" });
  if (body.length > MAX_COMMENT_LENGTH)
    throw new OpError(400, `Comments can be up to ${MAX_COMMENT_LENGTH} characters.`, {
      code: "comment_too_long",
      max: MAX_COMMENT_LENGTH,
    });
  return body;
}

function isDraftEstimate(est: EstimateRow): boolean {
  return [est.status, est.uiStatus, est.displayStatus, est.v3Status].some(
    (s) =>
      String(s ?? "")
        .trim()
        .toLowerCase() === "draft",
  );
}

/** Clients only comment on documents they were sent: not drafts, not deleted. */
function clientVisible(kind: CommentKind, doc: DocumentRow | null): DocumentRow | null {
  if (!doc || (doc.visibilityState ?? 0) === 1) return null;
  if (kind === "invoice" ? isInvoiceDraft(doc as InvoiceRow) : isDraftEstimate(doc as EstimateRow))
    return null;
  return doc;
}

function docBySourceId(ctx: OpContext, kind: CommentKind, sourceId: string): DocumentRow | null {
  const table = kind === "invoice" ? invoices : estimates;
  return (ctx.db.select().from(table).where(eq(table.sourceId, sourceId)).get() ??
    null) as DocumentRow | null;
}

function listFor(ctx: OpContext, kind: ThreadKind, sourceId: string): CommentRow[] {
  return ctx.db
    .select()
    .from(documentComments)
    .where(
      and(eq(documentComments.entityType, kind), eq(documentComments.entitySourceId, sourceId)),
    )
    .orderBy(asc(documentComments.createdAt), asc(documentComments.sourceId))
    .all();
}

/** What a client sees: the team's comments carry the business name, never a team member's. */
function clientDto(ctx: OpContext, rows: CommentRow[]) {
  const business = getBusinessProfile(ctx.db).name || APP_NAME;
  return rows.map((c) => ({
    id: c.sourceId,
    fromClient: c.authorType === "client",
    author: c.authorType === "client" ? c.authorName : business,
    body: c.body,
    createdAt: c.createdAt,
  }));
}

function staffDto(rows: CommentRow[]) {
  return rows.map((c) => ({
    id: c.sourceId,
    fromClient: c.authorType === "client",
    author: c.authorName,
    authorEmail: c.authorEmail,
    body: c.body,
    createdAt: c.createdAt,
  }));
}

function insertComment(
  ctx: OpContext,
  kind: ThreadKind,
  doc: ThreadTarget,
  author: {
    type: "client" | "staff";
    name: string;
    email?: string | null;
    userSourceId?: string | null;
  },
  body: string,
  via: string,
): CommentRow {
  const row: CommentRow = {
    sourceId: `comment-${crypto.randomUUID()}`,
    entityType: kind,
    entitySourceId: doc.sourceId,
    clientSourceId: doc.clientSourceId ?? null,
    authorType: author.type,
    authorName: author.name.slice(0, 200) || (author.type === "client" ? "Client" : "Team"),
    authorEmail: author.email ?? null,
    userSourceId: author.userSourceId ?? null,
    body,
    createdAt: new Date().toISOString(),
  };
  ctx.db.insert(documentComments).values(row).run();
  ctx.services.recordEvent("document.comment_added", via, {
    commentSourceId: row.sourceId,
    entityType: kind,
    entitySourceId: doc.sourceId,
    clientSourceId: row.clientSourceId,
    authorType: author.type,
  });
  return row;
}

/** Client comments: a few per minute from one IP, and a cap per document per hour. */
function limitClientComment(ctx: OpContext, kind: ThreadKind, sourceId: string) {
  if (
    !rateLimit(`comment-ip:${ctx.request.clientIp}`, 5, 60 * 1000) ||
    !rateLimit(`comment-doc:${kind}:${sourceId}`, 20, ONE_HOUR)
  )
    throw new OpError(429, "Too many comments. Please wait a few minutes.", {
      code: "rate_limited",
    });
}

function clientNameOf(ctx: OpContext, doc: DocumentRow): string {
  const client = doc.clientSourceId
    ? ctx.db.select().from(clients).where(eq(clients.sourceId, doc.clientSourceId)).get()
    : undefined;
  if (client) return clientDisplayName(client);
  return (
    doc.organization?.trim() ||
    [doc.firstName, doc.lastName].filter(Boolean).join(" ").trim() ||
    "Client"
  );
}

// ---------------------------------------------------------------------------
// Share page (token)
// ---------------------------------------------------------------------------

export const PublicCommentsInput = z.object({ kind: Kind, token: z.string().min(1).max(200) });
export const PublicCommentInput = PublicCommentsInput.extend({ body: Body });

function docByToken(ctx: OpContext, kind: CommentKind, token: string): DocumentRow {
  const doc = clientVisible(
    kind,
    kind === "invoice" ? findInvoiceByToken(ctx, token) : findEstimateByToken(ctx, token),
  );
  if (!doc) throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  return doc;
}

export const publicList = defineOp({
  access: "public",
  input: PublicCommentsInput,
  run: (ctx, { kind, token }) => {
    publicRateLimit(ctx, "comments");
    const doc = docByToken(ctx, kind, token);
    return { ok: true as const, data: clientDto(ctx, listFor(ctx, kind, doc.sourceId)) };
  },
});

export const publicCreate = defineOp({
  access: "public",
  input: PublicCommentInput,
  run: (ctx, { kind, token, body }) => {
    publicRateLimit(ctx, "comments");
    const doc = docByToken(ctx, kind, token);
    const text = cleanCommentBody(body);
    limitClientComment(ctx, kind, doc.sourceId);
    insertComment(
      ctx,
      kind,
      doc,
      { type: "client", name: clientNameOf(ctx, doc) },
      text,
      "share-page",
    );
    return { ok: true as const, data: clientDto(ctx, listFor(ctx, kind, doc.sourceId)) };
  },
});

// ---------------------------------------------------------------------------
// Client portal (signed-in client)
// ---------------------------------------------------------------------------

export const PortalCommentsInput = z.object({ kind: Kind, token: z.string().min(1).max(200) });
export const PortalCommentInput = PortalCommentsInput.extend({ body: Body });

/** The signed-in client's own document; another client's answers exactly like an unknown one. */
function portalDoc(ctx: OpContext, kind: CommentKind, token: string) {
  const auth = requirePortalAuth(ctx);
  const doc = clientVisible(
    kind,
    kind === "invoice" ? findInvoiceByToken(ctx, token) : findEstimateByToken(ctx, token),
  );
  if (!doc || doc.clientSourceId !== auth.client.sourceId)
    throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  return { auth, doc };
}

export const portalList = defineOp({
  access: "public",
  input: PortalCommentsInput,
  run: (ctx, { kind, token }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { doc } = portalDoc(ctx, kind, token);
    return { ok: true as const, data: clientDto(ctx, listFor(ctx, kind, doc.sourceId)) };
  },
});

export const portalCreate = defineOp({
  access: "public",
  input: PortalCommentInput,
  run: (ctx, { kind, token, body }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { auth, doc } = portalDoc(ctx, kind, token);
    const text = cleanCommentBody(body);
    limitClientComment(ctx, kind, doc.sourceId);
    insertComment(
      ctx,
      kind,
      doc,
      { type: "client", name: clientDisplayName(auth.client), email: auth.session.email },
      text,
      "client-portal",
    );
    return { ok: true as const, data: clientDto(ctx, listFor(ctx, kind, doc.sourceId)) };
  },
});

// ---------------------------------------------------------------------------
// The app (team members)
// ---------------------------------------------------------------------------

export const StaffCommentsInput = z.object({
  kind: StaffKind,
  sourceId: z.string().min(1).max(200),
});
export const StaffCommentInput = StaffCommentsInput.extend({ body: Body });

function staffDoc(ctx: OpContext, kind: ThreadKind, sourceId: string): ThreadTarget {
  if (kind === "project") {
    const project = ctx.db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
    if (!project || projectIsDeleted(project)) throw new OpError(404, "Project not found");
    assertVisible(ctx, "projects", project);
    return project;
  }
  const doc = docBySourceId(ctx, kind, sourceId);
  if (!doc || (doc.visibilityState ?? 0) === 1)
    throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  // 404 like the rest of the API when the document is outside the member's records.
  assertVisible(ctx, kind === "invoice" ? "invoices" : "estimates", doc);
  return doc;
}

export const staffList = defineOp({
  access: "session",
  input: StaffCommentsInput,
  run: (ctx, { kind, sourceId }) => {
    const doc = staffDoc(ctx, kind, sourceId);
    return {
      ok: true as const,
      data: staffDto(listFor(ctx, kind, doc.sourceId)),
      // The page the client sees, for "View as client" (a project's client signs in instead).
      shareUrl:
        kind === "project"
          ? null
          : `/view/${kind}/${getOrCreatePublicToken(ctx.sqlite, kind, doc.sourceId)}`,
    };
  },
});

export const staffCreate = defineOp({
  access: "session",
  input: StaffCommentInput,
  run: (ctx, { kind, sourceId, body }) => {
    const auth = sessionOf(ctx);
    if (auth.readOnly) throw new OpError(403, "This access token is read-only");
    const doc = staffDoc(ctx, kind, sourceId);
    const text = cleanCommentBody(body);
    const member = auth.member;
    const name =
      [member.firstName, member.lastName].filter(Boolean).join(" ").trim() ||
      member.email ||
      "Team";
    insertComment(
      ctx,
      kind,
      doc,
      { type: "staff", name, email: member.email, userSourceId: auth.userSourceId },
      text,
      "domain-api",
    );
    return { ok: true as const, data: staffDto(listFor(ctx, kind, doc.sourceId)) };
  },
});

// ---------------------------------------------------------------------------
// Project discussions in the client portal (signed-in, invited client)
// ---------------------------------------------------------------------------

export const PortalProjectCommentsInput = z.object({ projectSourceId: z.string().min(1).max(200) });
export const PortalProjectCommentInput = PortalProjectCommentsInput.extend({ body: Body });

/** The signed-in client's invited project; any other answers exactly like an unknown one. */
function portalProject(ctx: OpContext, projectSourceId: string) {
  const auth = requirePortalAuth(ctx);
  const project = clientProject(ctx, auth.client.sourceId, projectSourceId);
  if (!project) throw new OpError(404, "Project not found");
  return { auth, project };
}

export const portalProjectList = defineOp({
  access: "public",
  input: PortalProjectCommentsInput,
  run: (ctx, { projectSourceId }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { project } = portalProject(ctx, projectSourceId);
    return {
      ok: true as const,
      data: clientDto(ctx, listFor(ctx, "project", project.sourceId)),
    };
  },
});

export const portalProjectCreate = defineOp({
  access: "public",
  input: PortalProjectCommentInput,
  run: (ctx, { projectSourceId, body }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { auth, project } = portalProject(ctx, projectSourceId);
    const text = cleanCommentBody(body);
    limitClientComment(ctx, "project", project.sourceId);
    insertComment(
      ctx,
      "project",
      project,
      { type: "client", name: clientDisplayName(auth.client), email: auth.session.email },
      text,
      "client-portal",
    );
    return {
      ok: true as const,
      data: clientDto(ctx, listFor(ctx, "project", project.sourceId)),
    };
  },
});

export const documentCommentOps = {
  "comments.publicList": publicList,
  "comments.publicCreate": publicCreate,
  "comments.portalList": portalList,
  "comments.portalCreate": portalCreate,
  "comments.portalProjectList": portalProjectList,
  "comments.portalProjectCreate": portalProjectCreate,
  "comments.list": staffList,
  "comments.create": staffCreate,
} as const;
