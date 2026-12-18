import { and, asc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bills,
  clients,
  estimates,
  expenseAttachments,
  expenses,
  fileLinks,
  files,
  invoices,
  projects,
} from "../../db/schema";

/** Entity types an uploaded file can be attached to. */
export const FILE_ENTITY_TYPES = [
  "expense",
  "invoice",
  "estimate",
  "client",
  "bill",
  "business",
  "logo",
  "project",
] as const;
export type FileEntityType = (typeof FILE_ENTITY_TYPES)[number];

export function isFileEntityType(value: string): value is FileEntityType {
  return (FILE_ENTITY_TYPES as readonly string[]).includes(value);
}

/** Normalizes a link relation name ("receipt", "attachment", ...). */
export function cleanRelation(relation: string | null | undefined): string {
  return (
    String(relation ?? "")
      .replaceAll(/[^a-z0-9_-]/gi, "")
      .slice(0, 40) || "attachment"
  );
}

/** True when the entity exists (entity types without a table of their own always pass). */
export function fileEntityExists(
  db: DatabaseClient,
  entityType: FileEntityType,
  entitySourceId: string,
): boolean {
  const table =
    entityType === "expense"
      ? expenses
      : entityType === "invoice"
        ? invoices
        : entityType === "estimate"
          ? estimates
          : entityType === "client"
            ? clients
            : entityType === "bill"
              ? bills
              : entityType === "project"
                ? projects
                : null;
  if (!table) return true;
  return Boolean(
    db.select({ id: table.id }).from(table).where(eq(table.sourceId, entitySourceId)).get(),
  );
}

/**
 * Links a stored file to an entity. For expenses it also records the receipt attachment and
 * flags the expense as having a receipt. Linking the same file to the same entity twice is a no-op.
 */
export function linkFileToEntity(
  db: DatabaseClient,
  input: {
    fileSourceId: string;
    entityType: FileEntityType;
    entitySourceId: string;
    relation?: string | null;
  },
): { created: boolean } {
  const file = db.select().from(files).where(eq(files.sourceId, input.fileSourceId)).get();
  if (!file) throw Object.assign(new Error("File not found"), { status: 404 });
  const relation = cleanRelation(input.relation);
  const existing = db
    .select({ id: fileLinks.id })
    .from(fileLinks)
    .where(
      and(
        eq(fileLinks.fileSourceId, input.fileSourceId),
        eq(fileLinks.entityType, input.entityType),
        eq(fileLinks.entitySourceId, input.entitySourceId),
      ),
    )
    .get();
  if (existing) return { created: false };

  // An expense has one receipt: attaching a new receipt replaces (detaches) the previous one.
  if (input.entityType === "expense" && relation === "receipt")
    detachExpenseReceipts(db, input.entitySourceId);

  db.insert(fileLinks)
    .values({
      fileSourceId: input.fileSourceId,
      entityType: input.entityType,
      entitySourceId: input.entitySourceId,
      relation,
    })
    .run();
  if (input.entityType === "expense") {
    const id = crypto.randomUUID();
    db.insert(expenseAttachments)
      .values({
        sourceId: id,
        expenseSourceId: input.entitySourceId,
        jwt: null,
        mediaType: file.mediaType,
        fileSourceId: input.fileSourceId,
        rawJson: { id, media_type: file.mediaType, jwt: null, localPath: file.localPath },
      })
      .run();
    db.update(expenses)
      .set({ hasReceipt: true, updatedAt: new Date().toISOString() })
      .where(eq(expenses.sourceId, input.entitySourceId))
      .run();
  }
  return { created: true };
}

/**
 * Detaches every receipt/attachment from an expense: removes the attachment rows and the expense's
 * file links and clears has_receipt. The files themselves stay in Uploads (they can be deleted there).
 */
export function detachExpenseReceipts(db: DatabaseClient, expenseSourceId: string): void {
  db.delete(expenseAttachments)
    .where(eq(expenseAttachments.expenseSourceId, expenseSourceId))
    .run();
  db.delete(fileLinks)
    .where(and(eq(fileLinks.entityType, "expense"), eq(fileLinks.entitySourceId, expenseSourceId)))
    .run();
  db.update(expenses)
    .set({ hasReceipt: false, updatedAt: new Date().toISOString() })
    .where(eq(expenses.sourceId, expenseSourceId))
    .run();
}

/**
 * Attaches an already stored file as the expense's receipt (replacing any previous receipt), or
 * detaches the receipt when `fileSourceId` is null.
 */
export function setExpenseReceipt(
  db: DatabaseClient,
  expenseSourceId: string,
  fileSourceId: string | null,
): void {
  if (!fileSourceId) {
    detachExpenseReceipts(db, expenseSourceId);
    return;
  }
  if (!db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get()) {
    throw Object.assign(new Error("Receipt file not found"), { status: 404 });
  }
  linkFileToEntity(db, {
    fileSourceId,
    entityType: "expense",
    entitySourceId: expenseSourceId,
    relation: "receipt",
  });
}

/** Entity types whose files are part of the business setup and can't be deleted from Uploads. */
const PROTECTED_FILE_ENTITIES = new Set<string>(["logo", "business"]);

/**
 * Deletes a stored file's database rows: the file, its links and any expense attachments that point
 * at it (those expenses lose their receipt flag when no other attachment is left). Returns the
 * storage key to delete, or null when the file isn't stored locally.
 */
export function deleteFileRecord(
  db: DatabaseClient,
  fileSourceId: string,
): { storageKey: string | null } {
  const file = db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  if (!file) throw Object.assign(new Error("File not found"), { status: 404 });
  const links = db.select().from(fileLinks).where(eq(fileLinks.fileSourceId, fileSourceId)).all();
  if (links.some((l) => PROTECTED_FILE_ENTITIES.has(l.entityType))) {
    throw Object.assign(
      new Error(
        "This file is used by your business profile (logo). Replace it in Settings instead.",
      ),
      { status: 409 },
    );
  }
  const attachmentRows = db
    .select()
    .from(expenseAttachments)
    .where(eq(expenseAttachments.fileSourceId, fileSourceId))
    .all();
  db.delete(expenseAttachments).where(eq(expenseAttachments.fileSourceId, fileSourceId)).run();
  db.delete(fileLinks).where(eq(fileLinks.fileSourceId, fileSourceId)).run();
  db.delete(files).where(eq(files.sourceId, fileSourceId)).run();
  for (const expenseSourceId of new Set(attachmentRows.map((a) => a.expenseSourceId))) {
    const left = db
      .select({ id: expenseAttachments.id })
      .from(expenseAttachments)
      .where(eq(expenseAttachments.expenseSourceId, expenseSourceId))
      .get();
    if (!left) {
      db.update(expenses)
        .set({ hasReceipt: false, updatedAt: new Date().toISOString() })
        .where(eq(expenses.sourceId, expenseSourceId))
        .run();
    }
  }
  return { storageKey: file.localPath ?? null };
}

/** Documents that carry client-facing attachments (FreshBooks: invoice and estimate attachments). */
export type AttachmentDocumentKind = "invoice" | "estimate";

/** Records with a list of files: invoices and estimates, projects (project files) and bills (the vendor's bill). */
export type AttachmentOwnerKind = AttachmentDocumentKind | "project" | "bill";

/** The link relation of a file attached to an invoice or estimate. */
export const DOCUMENT_ATTACHMENT_RELATION = "attachment";

export type DocumentAttachment = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  /** Storage key: never sent to a client. */
  localPath: string | null;
  uploadedAt: string | null;
  /** The client who uploaded it from the client portal (project files); null for the team's. */
  uploadedByClient: string | null;
  /** The email address they were signed in with. */
  uploadedByEmail: string | null;
};

function rawText(raw: unknown, key: string): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = (raw as Record<string, unknown>)[key];
  return typeof v === "string" && v ? v : null;
}

/** The files attached to an invoice, estimate or project, oldest first. */
export function listDocumentAttachments(
  db: DatabaseClient,
  kind: AttachmentOwnerKind,
  documentSourceId: string,
): DocumentAttachment[] {
  return db
    .select({ file: files })
    .from(fileLinks)
    .innerJoin(files, eq(files.sourceId, fileLinks.fileSourceId))
    .where(
      and(
        eq(fileLinks.entityType, kind),
        eq(fileLinks.entitySourceId, documentSourceId),
        eq(fileLinks.relation, DOCUMENT_ATTACHMENT_RELATION),
      ),
    )
    .orderBy(asc(files.id))
    .all()
    .map(({ file }) => ({
      fileSourceId: file.sourceId ?? "",
      filename: file.originalFilename || "file",
      mediaType: file.mediaType === "image/jpg" ? "image/jpeg" : (file.mediaType ?? ""),
      byteLength: file.byteLength ?? null,
      localPath: file.localPath ?? null,
      uploadedAt: file.downloadedAt ?? null,
      uploadedByClient: rawText(file.rawJson, "uploadedByClient"),
      uploadedByEmail: rawText(file.rawJson, "uploadedByEmail"),
    }));
}

/**
 * Removes a file from an invoice or estimate. The file itself (and its stored bytes) is deleted
 * when nothing else links to it; otherwise only this link goes. Returns the storage key to delete.
 */
export function detachDocumentAttachment(
  db: DatabaseClient,
  kind: AttachmentOwnerKind,
  documentSourceId: string,
  fileSourceId: string,
): { storageKey: string | null } {
  const linkWhere = and(
    eq(fileLinks.fileSourceId, fileSourceId),
    eq(fileLinks.entityType, kind),
    eq(fileLinks.entitySourceId, documentSourceId),
    eq(fileLinks.relation, DOCUMENT_ATTACHMENT_RELATION),
  );
  if (!db.select({ id: fileLinks.id }).from(fileLinks).where(linkWhere).get()) {
    throw Object.assign(new Error("Attachment not found"), { status: 404 });
  }
  const others = db
    .select({ id: fileLinks.id })
    .from(fileLinks)
    .where(eq(fileLinks.fileSourceId, fileSourceId))
    .all();
  if (others.length > 1) {
    db.delete(fileLinks).where(linkWhere).run();
    return { storageKey: null };
  }
  return deleteFileRecord(db, fileSourceId);
}
