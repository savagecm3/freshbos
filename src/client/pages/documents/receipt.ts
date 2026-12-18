// Expense receipt helpers: receipts live in file storage and are referenced by file id.

/** Largest receipt the client will upload (the server should enforce the same limit). */
export const MAX_RECEIPT_BYTES = 25 * 1024 * 1024;

/** Same-origin content URL for a stored file. */
export function fileContentUrl(fileSourceId: string): string {
  return `/api/files/${encodeURIComponent(fileSourceId)}/content`;
}

/**
 * Returns the URL only if it is safe to use as an href / iframe src / img src: a same-origin path
 * or an http(s) URL. Anything else (javascript:, data:, protocol-relative, garbage) returns "".
 */
export function safeReceiptUrl(url: string | null | undefined): string {
  const u = String(url ?? "").trim();
  if (!u) return "";
  if (u.startsWith("/") && !u.startsWith("//") && !u.startsWith("/\\")) return u;
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

/** Uploads a receipt to file storage. Throws with a readable message on any failure. */
export async function uploadReceipt(
  file: File,
): Promise<{ fileSourceId: string; url: string; filename: string; mediaType: string }> {
  if (file.size > MAX_RECEIPT_BYTES) {
    throw new Error(`"${file.name}" is larger than 25 MB.`);
  }
  const fd = new FormData();
  fd.append("file", file);
  fd.append("entityType", "expense");
  fd.append("relation", "receipt");
  const res = await fetch("/api/files/upload", { method: "POST", body: fd });
  let json: {
    data?: { sourceId?: string; mediaType?: string | null; originalFilename?: string | null };
    error?: string;
  } = {};
  try {
    json = await res.json();
  } catch {
    // non-JSON error page
  }
  if (!res.ok) throw new Error(json.error || `Upload failed (HTTP ${res.status})`);
  const id = json.data?.sourceId;
  if (!id) throw new Error("The server didn't return the uploaded file.");
  return {
    fileSourceId: id,
    url: fileContentUrl(id),
    filename: json.data?.originalFilename || file.name,
    mediaType: json.data?.mediaType || file.type || "application/octet-stream",
  };
}
