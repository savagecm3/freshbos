/**
 * POST /api/portal/download { invoices: [token], estimates: [token] }: several of the signed-in
 * client's invoices and estimates as PDFs at once (FreshBooks: in a client account, check the
 * documents, then Bulk Actions → Download PDF,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * The op renders the PDFs inside the Durable Object and the route packs them into one ZIP in the
 * Worker (src/server/services/zip.ts), so the browser gets a single download.
 *
 * Same rules as the rest of the portal: the client comes from the portal session only, and a token
 * for another client's document, a draft or a deleted document answers exactly like an unknown one.
 */
import { z } from "zod";
import { generateEstimatePdfBuffer, generateInvoicePdfBuffer } from "../services/pdf-service";
import { loadDocumentLogo } from "../services/document-assets";
import { requirePortalAuth } from "./client-portal";
import {
  findEstimateByToken,
  findInvoiceByToken,
  isInvoiceDraft,
  publicRateLimit,
} from "./public-shared";
import { defineOp, OpError } from "./types";

/** At most this many documents in one download. */
export const MAX_PORTAL_DOWNLOAD = 50;

const Tokens = z.array(z.string().min(1).max(200)).max(MAX_PORTAL_DOWNLOAD).default([]);
export const PortalDownloadInput = z.object({ invoices: Tokens, estimates: Tokens });

export type PortalDownloadFile = { name: string; bytes: Uint8Array };

const isDraft = (...values: Array<string | null | undefined>) =>
  values.some((v) => (v ?? "").trim().toLowerCase() === "draft");

/** A safe file name part: letters, digits, dot, dash and underscore. */
const safePart = (value: string | null | undefined) =>
  (value ?? "").replaceAll(/[^\p{L}\p{N}._-]+/gu, "-").replaceAll(/^[-.]+|[-.]+$/g, "") ||
  "document";

export const portalDownload = defineOp({
  access: "public",
  input: PortalDownloadInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-download", 10);
    const { client } = requirePortalAuth(ctx);
    const total = input.invoices.length + input.estimates.length;
    if (total === 0) throw new OpError(400, "Select at least one document.");
    if (total > MAX_PORTAL_DOWNLOAD)
      throw new OpError(400, `Select up to ${MAX_PORTAL_DOWNLOAD} documents at a time.`);

    // Every document is checked before any PDF is made.
    const invoiceIds = [...new Set(input.invoices)].map((token) => {
      const inv = findInvoiceByToken(ctx, token);
      if (!inv || inv.clientSourceId !== client.sourceId || isInvoiceDraft(inv))
        throw new OpError(404, "Invoice not found");
      return inv;
    });
    const estimateIds = [...new Set(input.estimates)].map((token) => {
      const est = findEstimateByToken(ctx, token);
      if (
        !est ||
        est.clientSourceId !== client.sourceId ||
        isDraft(est.status, est.uiStatus, est.displayStatus, est.v3Status)
      )
        throw new OpError(404, "Estimate not found");
      return est;
    });

    const logo = await loadDocumentLogo(ctx.db, ctx.storage);
    const used = new Set<string>();
    const nameFor = (base: string) => {
      let name = `${base}.pdf`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}.pdf`;
      used.add(name.toLowerCase());
      return name;
    };
    const files: PortalDownloadFile[] = [];
    for (const inv of invoiceIds) {
      const bytes = generateInvoicePdfBuffer(ctx.db, inv.sourceId, { logo });
      if (!bytes) throw new OpError(404, "Invoice not found");
      files.push({
        name: nameFor(`Invoice-${safePart(inv.invoiceNumber)}`),
        bytes: new Uint8Array(bytes),
      });
    }
    for (const est of estimateIds) {
      const bytes = generateEstimatePdfBuffer(ctx.db, est.sourceId, { logo });
      if (!bytes) throw new OpError(404, "Estimate not found");
      files.push({
        name: nameFor(
          `${est.isProposal ? "Proposal" : "Estimate"}-${safePart(est.estimateNumber)}`,
        ),
        bytes: new Uint8Array(bytes),
      });
    }
    ctx.services.recordEvent("client_portal.documents_downloaded", "client-portal", {
      clientSourceId: client.sourceId,
      invoices: invoiceIds.length,
      estimates: estimateIds.length,
    });
    return { ok: true as const, files };
  },
});

export const clientPortalDownloadOps = { "portal.download": portalDownload } as const;
