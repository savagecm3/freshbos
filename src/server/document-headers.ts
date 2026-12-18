/**
 * Headers for HTML documents (the app, login and the public portal). API responses get theirs in
 * apiHandlers (src/server/rpc.ts). Pages may only be framed by this origin (the app previews its
 * own files in iframes), which stops clickjacking of the login, settings and estimate-accept pages.
 */
export function withDocumentHeaders(response: Response): Response {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return response;
  const res = new Response(response.body, response);
  res.headers.set("X-Frame-Options", "SAMEORIGIN");
  if (!res.headers.has("Content-Security-Policy"))
    res.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
  res.headers.set("X-Content-Type-Options", "nosniff");
  if (!res.headers.has("Referrer-Policy")) res.headers.set("Referrer-Policy", "same-origin");
  return res;
}
