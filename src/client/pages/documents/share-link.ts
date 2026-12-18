// Share links for the public client portal. The server issues an unguessable per-document token;
// never build a portal URL from a sequential id.
import { apiGet } from "../../lib/api";

export async function fetchShareLink(
  kind: "invoices" | "estimates" | "checkout-links",
  sourceId: string,
): Promise<string> {
  const res = await apiGet<{ url?: string }>(
    `/api/${kind}/${encodeURIComponent(sourceId)}/share-link`,
  );
  if (!res?.url) throw new Error("The server did not return a share link.");
  return new URL(res.url, window.location.origin).toString();
}
