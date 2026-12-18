/**
 * Invoice and estimate attachments (FreshBooks: "Notes, Terms, and Invoice Attachments"): files the
 * business attaches to a document for the client. They're shown on the document, listed in the
 * client portal (downloadable only through the document's share token) and sent with the email.
 *
 * Project files work the same way (FreshBooks shares files on a project with its team and, once
 * invited, the client: https://support.freshbooks.com/hc/en-us/articles/227401948). Members see
 * them only on projects they may see (employees: their assigned projects); contractors only view.
 * An invited client downloads them from their client account (src/server/ops/client-portal.ts).
 *
 * Files are the same uploads as everywhere else (`files` + `file_links`, bytes in R2 or the
 * database), so they share the upload size limit, the type sniffing and the backups.
 *
 * Authenticated routes live under /api/invoices/:id/attachments and /api/estimates/:id/attachments,
 * so the invoice/estimate permissions apply (src/shared/api-permissions.ts).
 *
 * Bills keep the vendor's bill document the same way, under /api/bills/:id/files: the Bills module
 * is enough to upload, view and remove it (no Expenses access needed). A document picked in New Bill
 * is uploaded first (`uploadBillDocument`, POST /api/bills/uploads), read by bill scanning, then
 * attached once the bill is saved (`attachBillDocument`).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { bills, estimates, fileLinks, files, invoices } from "../../db/schema";
import { getResource } from "../repositories/resources";
import type { FileStorage } from "../file-storage";
import {
  DOCUMENT_ATTACHMENT_RELATION,
  detachDocumentAttachment,
  linkFileToEntity,
  listDocumentAttachments,
} from "../repositories/files";
import type { AttachmentOwnerKind, DocumentAttachment } from "../repositories/files";
import { storeUpload } from "./domain-files";
import { asClientError, PathId } from "./domain-shared";
import { assertVisible, canSeeClient, scopeWriteBody } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const Kind = z.enum(["invoice", "estimate", "project", "bill"]);
export const DocumentRefInput = z.object({ kind: Kind, sourceId: PathId });
export const AttachmentRefInput = DocumentRefInput.extend({ fileSourceId: PathId });
export const AttachmentUploadInput = DocumentRefInput.extend({
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
});

/** Most files one document can carry: keeps emails and the portal list a sensible size. */
export const MAX_DOCUMENT_ATTACHMENTS = 20;
/** Most files one project can hold. */
export const MAX_PROJECT_FILES = 200;

const LABEL: Record<AttachmentOwnerKind, string> = {
  invoice: "Invoice",
  estimate: "Estimate",
  project: "Project",
  bill: "Bill",
};

/** The client-safe description of an attachment (no storage key). */
export type AttachmentDto = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  uploadedAt: string | null;
  /** Uploaded by the client from their client account (project files). */
  fromClient: boolean;
};

export function attachmentDto(a: DocumentAttachment): AttachmentDto {
  return {
    fileSourceId: a.fileSourceId,
    filename: a.filename,
    mediaType: a.mediaType,
    byteLength: a.byteLength,
    uploadedAt: a.uploadedAt,
    fromClient: Boolean(a.uploadedByClient),
  };
}

/**
 * 404 unless the document exists and isn't deleted. A project must also be one the member may see;
 * `write` also needs the member to be able to change it (contractors only view their projects).
 */
function requireDocument(
  ctx: OpContext,
  kind: AttachmentOwnerKind,
  sourceId: string,
  write = false,
): void {
  if (kind === "project") {
    const project = getResource(ctx.db, "projects", sourceId) as
      | Record<string, unknown>
      | undefined;
    if (!project || project.visibilityState === 1) throw new OpError(404, "Project not found");
    assertVisible(ctx, "projects", project);
    if (write) scopeWriteBody(ctx, "projects", {}, project);
    return;
  }
  if (kind === "bill") {
    // Bills belong to vendors, not clients, so Client Access doesn't narrow them.
    const bill = ctx.db
      .select({ visibilityState: bills.visibilityState })
      .from(bills)
      .where(eq(bills.sourceId, sourceId))
      .get();
    if (!bill || bill.visibilityState === 1) throw new OpError(404, `${LABEL[kind]} not found`);
    return;
  }
  const table = kind === "invoice" ? invoices : estimates;
  const row = ctx.db
    .select({ visibilityState: table.visibilityState, clientSourceId: table.clientSourceId })
    .from(table)
    .where(eq(table.sourceId, sourceId))
    .get();
  // Client Access: documents of clients the member can't see answer 404 too.
  if (!row || row.visibilityState === 1 || !canSeeClient(ctx, row.clientSourceId))
    throw new OpError(404, `${LABEL[kind]} not found`);
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** The bytes of one of a document's attachments, or a 404. Only keys from the database are read. */
export async function readDocumentAttachment(
  ctx: { db: OpContext["db"]; storage: FileStorage },
  kind: AttachmentOwnerKind,
  documentSourceId: string,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string }> {
  const found = listDocumentAttachments(ctx.db, kind, documentSourceId).find(
    (a) => a.fileSourceId === fileSourceId,
  );
  if (!found?.localPath) throw new OpError(404, "Attachment not found");
  const obj = await ctx.storage.get(found.localPath);
  if (!obj) throw new OpError(404, "Attachment file is missing from storage");
  return { bytes: await readAll(obj.body), mediaType: found.mediaType, filename: found.filename };
}

/** Every attachment of a document with its bytes, for sending with the email. */
export async function loadDocumentAttachments(
  ctx: { db: OpContext["db"]; storage: FileStorage },
  kind: AttachmentOwnerKind,
  documentSourceId: string,
): Promise<Array<{ filename: string; mediaType: string; bytes: Uint8Array }>> {
  const out: Array<{ filename: string; mediaType: string; bytes: Uint8Array }> = [];
  for (const a of listDocumentAttachments(ctx.db, kind, documentSourceId)) {
    if (!a.localPath) continue;
    const obj = await ctx.storage.get(a.localPath);
    // A missing object can't be sent; the email still goes out with the rest.
    if (!obj) continue;
    out.push({ filename: a.filename, mediaType: a.mediaType, bytes: await readAll(obj.body) });
  }
  return out;
}

export const list = defineOp({
  access: "session",
  input: DocumentRefInput,
  run: (ctx, { kind, sourceId }) => {
    requireDocument(ctx, kind, sourceId);
    return { data: listDocumentAttachments(ctx.db, kind, sourceId).map(attachmentDto) };
  },
});

export const upload = defineOp({
  access: "session",
  input: AttachmentUploadInput,
  run: async (ctx, { kind, sourceId, filename, bytes }) => {
    requireDocument(ctx, kind, sourceId, true);
    const max = kind === "project" ? MAX_PROJECT_FILES : MAX_DOCUMENT_ATTACHMENTS;
    if (listDocumentAttachments(ctx.db, kind, sourceId).length >= max) {
      throw new OpError(
        400,
        kind === "project"
          ? `A project can have at most ${max} files. Remove one first.`
          : `${kind === "bill" ? "A bill" : `An ${kind}`} can have at most ${max} attachments. Remove one first.`,
      );
    }
    const file = await storeUpload(ctx, {
      filename,
      bytes,
      entityType: kind,
      entitySourceId: sourceId,
      relation: DOCUMENT_ATTACHMENT_RELATION,
    });
    ctx.services.recordEvent(`${kind}.attachment_added`, "domain-api", {
      [`${kind}SourceId`]: sourceId,
      fileSourceId: file.sourceId,
      filename: file.originalFilename,
    });
    ctx.setStatus(201);
    const added = listDocumentAttachments(ctx.db, kind, sourceId).find(
      (a) => a.fileSourceId === file.sourceId,
    );
    return { ok: true as const, data: added ? attachmentDto(added) : null };
  },
});

export const content = defineOp({
  access: "session",
  input: AttachmentRefInput,
  run: (ctx, { kind, sourceId, fileSourceId }) => {
    requireDocument(ctx, kind, sourceId);
    return readDocumentAttachment(ctx, kind, sourceId, fileSourceId);
  },
});

export const remove = defineOp({
  access: "session",
  input: AttachmentRefInput,
  run: async (ctx, { kind, sourceId, fileSourceId }) => {
    requireDocument(ctx, kind, sourceId, true);
    const { storageKey } = await asClientError(() =>
      detachDocumentAttachment(ctx.db, kind, sourceId, fileSourceId),
    );
    // The rows are gone; a storage failure only leaves an orphaned object behind.
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    ctx.services.recordEvent(`${kind}.attachment_removed`, "domain-api", {
      [`${kind}SourceId`]: sourceId,
      fileSourceId,
    });
    return { ok: true as const };
  },
});

// ---------------------------------------------------------------------------
// Bill documents uploaded before the bill exists (New Bill → Upload Bill)
// ---------------------------------------------------------------------------

export const BillUploadInput = z.object({
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
});

/** POST /api/bills/uploads: stores a vendor's bill to scan, not yet attached to a bill. */
export const uploadBillDocument = defineOp({
  access: "session",
  input: BillUploadInput,
  run: async (ctx, { filename, bytes }) => {
    const file = await storeUpload(ctx, {
      filename,
      bytes,
      entityType: "bill",
      entitySourceId: null,
      relation: DOCUMENT_ATTACHMENT_RELATION,
    });
    ctx.services.recordEvent("bill.document_uploaded", "domain-api", {
      fileSourceId: file.sourceId,
    });
    ctx.setStatus(201);
    return {
      ok: true as const,
      data: { sourceId: file.sourceId, filename: file.originalFilename },
    };
  },
});

/**
 * A file the Bills permission covers: uploaded for a bill (POST /api/bills/uploads) and linked to
 * nothing but bills. Receipts, invoice attachments and other uploads answer 404, so the Bills
 * module never opens files that need another permission.
 */
export function isBillDocument(ctx: Pick<OpContext, "db">, fileSourceId: string): boolean {
  const file = ctx.db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  if (!file) return false;
  const raw = (file.rawJson ?? {}) as Record<string, unknown>;
  const links = ctx.db
    .select({ entityType: fileLinks.entityType })
    .from(fileLinks)
    .where(eq(fileLinks.fileSourceId, fileSourceId))
    .all();
  if (links.length > 0) return links.every((l) => l.entityType === "bill");
  return raw.entityType === "bill";
}

export const AttachBillDocumentInput = z.object({ sourceId: PathId, fileSourceId: PathId });

/** POST /api/bills/:id/files/:fileSourceId: attaches a document uploaded for a bill to the saved bill. */
export const attachBillDocument = defineOp({
  access: "session",
  input: AttachBillDocumentInput,
  run: (ctx, { sourceId, fileSourceId }) => {
    requireDocument(ctx, "bill", sourceId, true);
    if (!isBillDocument(ctx, fileSourceId)) throw new OpError(404, "File not found");
    const attached = listDocumentAttachments(ctx.db, "bill", sourceId);
    if (attached.some((a) => a.fileSourceId === fileSourceId)) return { ok: true as const };
    if (attached.length >= MAX_DOCUMENT_ATTACHMENTS)
      throw new OpError(
        400,
        `A bill can have at most ${MAX_DOCUMENT_ATTACHMENTS} attachments. Remove one first.`,
      );
    linkFileToEntity(ctx.db, {
      fileSourceId,
      entityType: "bill",
      entitySourceId: sourceId,
      relation: DOCUMENT_ATTACHMENT_RELATION,
    });
    ctx.services.recordEvent("bill.attachment_added", "domain-api", {
      billSourceId: sourceId,
      fileSourceId,
    });
    ctx.setStatus(201);
    return { ok: true as const };
  },
});
