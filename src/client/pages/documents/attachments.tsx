// Invoice and estimate attachments (FreshBooks: "Notes, Terms, and Invoice Attachments"): files the
// client can download from the portal and that are sent with the email. Server side:
// src/server/ops/document-attachments.ts. Projects use the same component for their files.
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Image as ImageIcon, Paperclip, Trash2, Upload } from "lucide-react";
import { useToast } from "../../components/toast";
import { apiGet, apiSend, ensureOk, errorMessage } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { formatFileSize } from "../../lib/format";
import { RECEIPT_ACCEPT } from "../ops/shared";

export type AttachmentKind = "invoice" | "estimate" | "project";

export type DocumentAttachment = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  uploadedAt: string | null;
  /** Shared by the client from their client account (project files). */
  fromClient?: boolean;
};

/** Same limit as every other upload (src/server/file-storage.ts). */
const MAX_BYTES = 10 * 1024 * 1024;

function basePath(kind: AttachmentKind, sourceId: string): string {
  return kind === "project"
    ? `/api/projects/${encodeURIComponent(sourceId)}/files`
    : `/api/${kind}s/${encodeURIComponent(sourceId)}/attachments`;
}

export function attachmentsQueryKey(kind: AttachmentKind, sourceId: string) {
  return ["document-attachments", kind, sourceId] as const;
}

/** The files attached to an invoice or estimate. */
export function useDocumentAttachments(kind: AttachmentKind, sourceId: string | undefined) {
  const can = useCanRequest();
  const path = sourceId ? basePath(kind, sourceId) : "";
  return useQuery({
    queryKey: attachmentsQueryKey(kind, sourceId ?? ""),
    queryFn: () => apiGet<{ data: DocumentAttachment[] }>(path).then((r) => r.data ?? []),
    enabled: Boolean(sourceId) && can("GET", path),
  });
}

function AttachmentIcon({ mediaType }: { mediaType: string }) {
  return mediaType.startsWith("image/") ? <ImageIcon size={15} /> : <FileText size={15} />;
}

/**
 * The Attachments section of an invoice or estimate: list, download, add and remove files.
 * `sourceId` is undefined for a document that hasn't been saved yet.
 */
export function DocumentAttachments({
  kind,
  sourceId,
  compact = false,
}: {
  kind: AttachmentKind;
  sourceId: string | undefined;
  /** Inside the editor's paper: no card chrome. */
  compact?: boolean;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const can = useCanRequest();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const { data: attachments = [], isLoading } = useDocumentAttachments(kind, sourceId);
  const label = kind;
  const isProject = kind === "project";
  const title = isProject ? "Files" : "Attachments";

  const path = sourceId ? basePath(kind, sourceId) : "";
  const canAdd = Boolean(sourceId) && can("POST", path);
  const canRemove = Boolean(sourceId) && can("DELETE", `${path}/x`);
  const refresh = () =>
    qc.invalidateQueries({ queryKey: attachmentsQueryKey(kind, sourceId ?? "") });

  async function addFiles(list: FileList | null) {
    if (!list || !sourceId) return;
    setBusy(true);
    try {
      for (const file of Array.from(list)) {
        if (file.size > MAX_BYTES) {
          toast(`${file.name} is too large (max 10 MB)`, "error");
          continue;
        }
        const form = new FormData();
        form.append("file", file);
        try {
          await ensureOk(
            await fetch(path, { method: "POST", body: form, credentials: "same-origin" }),
          );
        } catch (err) {
          toast(`Couldn't attach ${file.name}: ${errorMessage(err)}`, "error");
        }
      }
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
      await refresh();
    }
  }

  async function remove(a: DocumentAttachment) {
    if (!sourceId) return;
    if (!window.confirm(`Remove ${a.filename} from this ${label}?`)) return;
    try {
      await apiSend(`${path}/${encodeURIComponent(a.fileSourceId)}`, "DELETE");
      toast(isProject ? "File removed" : "Attachment removed", "default");
    } catch (err) {
      toast(`Couldn't remove the attachment: ${errorMessage(err)}`, "error");
    } finally {
      await refresh();
    }
  }

  const list = (
    <>
      {attachments.length > 0 ? (
        <ul className="doc-attachments-list">
          {attachments.map((a) => (
            <li key={a.fileSourceId}>
              <a
                href={`${path}/${encodeURIComponent(a.fileSourceId)}`}
                target="_blank"
                rel="noopener noreferrer"
                title={`Open ${a.filename}`}
              >
                <AttachmentIcon mediaType={a.mediaType} />
                <span className="doc-attachments-name">{a.filename}</span>
                {a.byteLength ? (
                  <span className="doc-attachments-size">{formatFileSize(a.byteLength)}</span>
                ) : null}
                {a.fromClient ? (
                  <span className="doc-attachments-size">from the client</span>
                ) : null}
              </a>
              {canRemove ? (
                <button
                  type="button"
                  className="btn ghost sm"
                  title={`Remove ${a.filename}`}
                  aria-label={`Remove ${a.filename}`}
                  onClick={() => remove(a)}
                >
                  <Trash2 size={14} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : !isLoading ? (
        <p className="doc-attachments-empty">
          {!sourceId
            ? `Save the ${label} to attach files.`
            : isProject
              ? "No files yet. Your team on this project can open them, and so can the client once they're invited to the project."
              : `No files attached. Your client can download attached files with the ${label}, and they're sent with the email.`}
        </p>
      ) : null}
      {canAdd ? (
        <>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={RECEIPT_ACCEPT}
            hidden
            onChange={(e) => addFiles(e.target.files)}
          />
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
          >
            <Upload size={14} />{" "}
            {busy ? "Uploading…" : isProject ? "Add a file" : "Add an attachment"}
          </button>
          <span className="doc-attachments-hint">PDF or image, up to 10 MB each</span>
        </>
      ) : null}
    </>
  );

  if (compact) {
    return (
      <div className="doc-attachments compact">
        <div className="ui-paper-label">
          <Paperclip size={13} /> {title}
          {attachments.length ? ` (${attachments.length})` : ""}
        </div>
        {list}
      </div>
    );
  }
  return (
    <section className="card doc-attachments" style={{ marginBottom: 24 }}>
      <div className="card-head">
        <h2 style={{ margin: 0, fontSize: 18 }}>
          <Paperclip size={16} /> {title}
          {attachments.length ? ` (${attachments.length})` : ""}
        </h2>
      </div>
      <div style={{ padding: "14px 24px 18px" }}>{list}</div>
    </section>
  );
}
