// The comment thread a client sees on an invoice or estimate: on its share page (by token) and in
// the client portal (signed in), and a project's discussion in the client portal. Comments are plain text: React renders them as text, never HTML.
import { useEffect, useState } from "react";
import type { Translate } from "../../../shared/document-i18n";
import { publicGet, publicPost } from "./portal-data";

export type ClientComment = {
  id: string;
  fromClient: boolean;
  author: string;
  body: string;
  createdAt: string;
};

/** Matches the server (src/server/ops/document-comments.ts). */
export const MAX_COMMENT_LENGTH = 2000;

function formatWhen(iso: string, locale?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

export function ClientComments({
  t,
  locale,
  business,
  listUrl,
  postUrl,
  extraBody,
  title,
  intro,
}: {
  t: Translate;
  locale?: string;
  business: string;
  /** GET: { data: ClientComment[] } */
  listUrl: string;
  /** POST { body, ...extraBody }: { data: ClientComment[] } */
  postUrl: string;
  extraBody?: Record<string, unknown>;
  /** Heading and intro line; default: the document's comments. */
  title?: string;
  intro?: string;
}) {
  const [comments, setComments] = useState<ClientComment[] | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    publicGet<{ data: ClientComment[] }>(listUrl)
      .then((res) => setComments(res.data))
      .catch(() => setComments([]));
  }, [listUrl]);

  const tooLong = text.length > MAX_COMMENT_LENGTH;
  const send = async () => {
    if (!text.trim() || tooLong) return;
    setSending(true);
    setError(null);
    try {
      const res = await publicPost<{ data?: ClientComment[]; code?: string }>(postUrl, {
        ...extraBody,
        body: text,
      });
      if (res.ok && res.data.data) {
        setComments(res.data.data);
        setText("");
      } else if (res.status === 429) setError(t("tooManyAttempts"));
      else if (res.data.code === "comment_too_long")
        setError(t("commentTooLong", { max: MAX_COMMENT_LENGTH }));
      else setError(t("commentError"));
    } catch {
      setError(t("commentError"));
    }
    setSending(false);
  };

  return (
    <section
      className="card pad no-print"
      aria-label={title ?? t("comments")}
      style={{ maxWidth: 860, margin: "20px 0 0", padding: 20 }}
    >
      <h3 style={{ marginTop: 0 }}>{title ?? t("comments")}</h3>
      <p className="muted" style={{ marginTop: 0, fontSize: 13.5 }}>
        {intro ?? t("commentsIntro", { business })}
      </p>
      {comments === null ? null : comments.length === 0 ? (
        <p className="muted" style={{ fontSize: 13.5 }}>
          {t("noComments")}
        </p>
      ) : (
        <ol style={{ listStyle: "none", padding: 0, margin: "0 0 12px" }}>
          {comments.map((c) => (
            <li
              key={c.id}
              style={{
                padding: "10px 12px",
                borderRadius: 8,
                marginBottom: 8,
                background: c.fromClient ? "#f1f5f9" : "#eff6ff",
              }}
            >
              <div style={{ fontSize: 12.5, marginBottom: 4 }}>
                <strong>{c.fromClient ? t("commentYou") : c.author}</strong>
                <span className="muted"> · {formatWhen(c.createdAt, locale)}</span>
              </div>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 14 }}>
                {c.body}
              </div>
            </li>
          ))}
        </ol>
      )}
      <textarea
        aria-label={t("commentPlaceholder")}
        className="input"
        rows={3}
        placeholder={t("commentPlaceholder")}
        value={text}
        maxLength={MAX_COMMENT_LENGTH + 100}
        onChange={(e) => setText(e.target.value)}
        style={{ width: "100%", resize: "vertical" }}
      />
      {tooLong ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13, marginTop: 6 }}>
          {t("commentTooLong", { max: MAX_COMMENT_LENGTH })}
        </div>
      ) : null}
      {error ? (
        <div role="alert" style={{ color: "#b91c1c", fontSize: 13, marginTop: 6 }}>
          {error}
        </div>
      ) : null}
      <button
        type="button"
        className="btn primary"
        style={{ marginTop: 8 }}
        disabled={sending || !text.trim() || tooLong}
        onClick={send}
      >
        {sending ? t("postingComment") : t("postComment")}
      </button>
    </section>
  );
}
