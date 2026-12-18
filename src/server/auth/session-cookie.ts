/**
 * The staff session cookie (`freshbos_session`) is Better Auth's session cookie: the session token
 * followed by `.` and a base64 HMAC-SHA256 signature made with Better Auth's secret. These
 * synchronous helpers let `executeOp` read and write it without calling into Better Auth.
 */
import { createHmac } from "node:crypto";
import { safeEqual } from "../security/passwords";

export function signSessionToken(token: string, secret: string): string {
  return `${token}.${createHmac("sha256", secret).update(token).digest("base64")}`;
}

/**
 * The session token from a cookie value. A signed value must carry a valid signature; an unsigned
 * value (a bare token, as API clients send in `Authorization: Bearer`) is returned as is: the
 * token alone is the credential, the signature only guards the cookie.
 */
export function readSessionToken(value: string, secret: string): string | null {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const dot = decoded.lastIndexOf(".");
  if (dot < 1) return decoded;
  const token = decoded.slice(0, dot);
  const signature = decoded.slice(dot + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) return null;
  return safeEqual(signSessionToken(token, secret), decoded) ? token : null;
}
