// Safe previews for uploaded files (receipts, documents).
//
// Uploaded files are served from the app's own origin, so loading one directly in an <iframe> or a
// new tab would run any HTML/SVG it contains with access to the signed-in session. Images go through
// <img> (which never runs scripts). PDFs are fetched, checked for the "%PDF-" signature, and shown
// from a blob forced to application/pdf, so the browser can only open them in its PDF viewer.
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";

/** Raster image types that are safe to show with <img>. SVG is deliberately excluded. */
const SAFE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"];

export function isSafeImageType(mediaType: string | null | undefined): boolean {
  return SAFE_IMAGE_TYPES.includes(
    String(mediaType ?? "")
      .toLowerCase()
      .split(";")[0]
      .trim(),
  );
}

type PdfState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error"; message: string };

/** Fetches a PDF and renders it from a verified application/pdf blob. */
export function SafePdfFrame({
  src,
  title,
  style,
}: {
  src: string;
  title: string;
  style?: CSSProperties;
}) {
  const [state, setState] = useState<PdfState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ status: "loading" });
    (async () => {
      try {
        const res = await fetch(src, { credentials: "same-origin" });
        if (!res.ok) throw new Error(`Could not load the file (HTTP ${res.status}).`);
        const buf = await res.arrayBuffer();
        const head = new TextDecoder("ascii").decode(new Uint8Array(buf.slice(0, 1024)));
        if (!head.includes("%PDF-"))
          throw new Error("This file is not a valid PDF, so it can't be previewed.");
        if (cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }));
        setState({ status: "ready", url: objectUrl });
      } catch (err) {
        if (!cancelled) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Could not load the file.",
          });
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);

  if (state.status === "ready") {
    return <iframe src={state.url} title={title} style={style} />;
  }
  return (
    <div
      role={state.status === "error" ? "alert" : "status"}
      style={{ color: "#cbd5e1", fontSize: 13, padding: 24, textAlign: "center" }}
    >
      {state.status === "error" ? state.message : "Loading preview…"}
    </div>
  );
}

/** Shown instead of a preview when a file type can't be displayed safely. */
export function NoPreview({ filename }: { filename?: string | null }) {
  return (
    <div style={{ color: "#cbd5e1", fontSize: 13, padding: 24, textAlign: "center" }}>
      No preview is available for {filename ? <strong>{filename}</strong> : "this file"}. Download
      it to open it.
    </div>
  );
}
