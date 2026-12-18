/**
 * Images in proposal sections (src/shared/rich-text.ts): a section refers to a stored file by id
 * (`<img data-file-id="…">`). The share page reads them through a token route that serves only the
 * files the estimate's sections refer to; the binary PDF embeds the PNG and JPEG ones.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { estimates, files } from "../../db/schema";
import { proposalSectionFileIds } from "../../shared/rich-text";
import type { FileStorage } from "../file-storage";
import { INLINE_SAFE_TYPES } from "../file-storage";
import { pdfImageFrom } from "./pdf-image";
import type { PdfImage } from "./pdf-image";

type EstimateLike = { proposalSectionsJson?: unknown; rawJson?: unknown };

/** The stored sections of an estimate (column first, then the raw record). */
export function storedProposalSections(est: EstimateLike): unknown {
  if (est.proposalSectionsJson) return est.proposalSectionsJson;
  const raw = est.rawJson;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    return r.proposalSections ?? r.proposal_sections ?? null;
  }
  return null;
}

/** The file ids an estimate's sections show as images. */
export function proposalImageIds(est: EstimateLike): string[] {
  return proposalSectionFileIds(storedProposalSections(est));
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The bytes of an image a proposal's sections refer to, or null when the file isn't referenced,
 * isn't an inline-safe image, or is missing. Only keys from the database are read.
 */
export async function readProposalImage(
  db: DatabaseClient,
  storage: FileStorage,
  est: EstimateLike,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string } | null> {
  if (!proposalImageIds(est).includes(fileSourceId)) return null;
  const row = db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  const mediaType = row?.mediaType === "image/jpg" ? "image/jpeg" : (row?.mediaType ?? "");
  if (!row?.localPath || !mediaType.startsWith("image/") || !INLINE_SAFE_TYPES.has(mediaType)) {
    return null;
  }
  const obj = await storage.get(row.localPath);
  if (!obj) return null;
  return {
    bytes: await readAll(obj.body),
    mediaType,
    filename: row.originalFilename ?? "image",
  };
}

/**
 * The PNG and JPEG images of an estimate's proposal sections, decoded for the binary PDF, by file
 * id. Images that can't be read or decoded are left out (the PDF then shows their alt text).
 */
export async function loadProposalImages(
  db: DatabaseClient,
  storage: FileStorage | null,
  estimateSourceId: string,
): Promise<Map<string, PdfImage>> {
  const out = new Map<string, PdfImage>();
  if (!storage) return out;
  const est = db.select().from(estimates).where(eq(estimates.sourceId, estimateSourceId)).get();
  if (!est) return out;
  for (const id of proposalImageIds(est).slice(0, 30)) {
    try {
      const found = await readProposalImage(db, storage, est, id);
      if (!found) continue;
      const img = await pdfImageFrom(found.bytes);
      if (img) out.set(id, img);
    } catch {
      // Unreadable image: left out.
    }
  }
  return out;
}
