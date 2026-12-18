// The comment thread with the client on an invoice or estimate (FreshBooks: comments on the client
// view). Clients write from the share page or the client portal; the team replies here, and the
// client is emailed. Server side: src/server/ops/document-comments.ts. A project's discussion uses
// the same thread: the invited client posts from their client account.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { useToast } from "../../components/toast";
import { apiGet, apiSend, errorMessage } from "../../lib/api";
import { useCanRequest } from "../../lib/can";

type Comment = {
  id: string;
  fromClient: boolean;
  author: string;
  authorEmail: string | null;
  body: string;
  createdAt: string;
};

const MAX_LENGTH = 2000;

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function DocumentComments({
  kind,
  sourceId,
  clientAccess = true,
}: {
  kind: "invoice" | "estimate" | "project";
  sourceId: string;
  /** Projects: whether the client was invited (else they don't see the discussion yet). */
  clientAccess?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const can = useCanRequest();
  const path = `/api/${kind}s/${encodeURIComponent(sourceId)}/comments`;
  const key = ["document-comments", kind, sourceId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => apiGet<{ data: Comment[] }>(path).then((r) => r.data ?? []),
    enabled: can("GET", path),
  });
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  if (!can("GET", path)) return null;
  const canPost = can("POST", path);
  const comments = q.data ?? [];

  const send = async () => {
    if (!text.trim() || text.length > MAX_LENGTH) return;
    setSending(true);
    try {
      const res = await apiSend<{ data: Comment[] }>(path, "POST", { body: text });
      qc.setQueryData(key, res.data);
      setText("");
      toast(
        kind === "project" && !clientAccess ? "Posted." : "Reply sent. The client gets an email.",
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't post the comment"), "error");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="card pad"
      style={{ marginTop: 16 }}
      aria-label={kind === "project" ? "Discussion" : "Client conversation"}
    >
      <h3 style={{ margin: 0, display: "flex", alignItems: "center", gap: 6 }}>
        <MessageSquare size={16} aria-hidden />{" "}
        {kind === "project" ? "Discussion" : "Client conversation"}
        {comments.length ? <span className="muted"> ({comments.length})</span> : null}
      </h3>
      <p className="muted" style={{ margin: "4px 0 12px", fontSize: 13 }}>
        {kind === "project"
          ? clientAccess
            ? "Your team on this project and the client see these. The client reads them in their client account and gets an email for each post."
            : "Your team on this project sees these. Invite the client (Edit Project → Client Access) to share the discussion and files with them."
          : `The client sees these on the ${kind}'s page and in their client account, and gets an email for each reply. Notes for your team go in History and Comments below.`}
      </p>
      {comments.length === 0 ? (
        <p className="muted" style={{ fontSize: 13.5 }}>
          No messages yet.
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
                <strong>{c.author}</strong>
                <span className="muted">
                  {c.fromClient ? " (client)" : ""} · {when(c.createdAt)}
                </span>
              </div>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 14 }}>
                {c.body}
              </div>
            </li>
          ))}
        </ol>
      )}
      {canPost ? (
        <>
          <textarea
            aria-label={kind === "project" ? "Write a post" : "Reply to the client"}
            className="input"
            rows={3}
            placeholder={kind === "project" ? "Write a post…" : "Reply to the client…"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            style={{ width: "100%", resize: "vertical" }}
          />
          {text.length > MAX_LENGTH ? (
            <div role="alert" style={{ color: "var(--red)", fontSize: 13, marginTop: 6 }}>
              Comments can be up to {MAX_LENGTH} characters.
            </div>
          ) : null}
          <button
            type="button"
            className="btn primary sm"
            style={{ marginTop: 8 }}
            disabled={sending || !text.trim() || text.length > MAX_LENGTH}
            onClick={send}
          >
            {sending ? "Sending…" : kind === "project" ? "Post" : "Send reply"}
          </button>
        </>
      ) : null}
    </div>
  );
}
