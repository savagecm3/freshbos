import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * Password hashing for Freshbos.
 *
 * Format: `scrypt$<N>$<r>$<p>$<saltB64url>$<hashB64url>`.
 * scrypt is available from `node:crypto` in Node and in Cloudflare Workers (nodejs_compat).
 * Legacy hashes (single-round salted SHA-256 stored in users.raw_json) are verified once and
 * then transparently upgraded by the caller.
 */

const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const MAX_MEM = 128 * SCRYPT_N * SCRYPT_R * 2;

import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../../shared/password-policy";

export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH };

/** The password that the original seeding code used for every account. Never accepted. */
const KNOWN_DEFAULT_PASSWORDS = new Set(["password123", "password", "1234567890", "freshbos123"]);

export function validatePasswordPolicy(
  password: unknown,
): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof password !== "string" || password.length === 0) {
    return { ok: false, error: "Password is required." };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.` };
  }
  if (KNOWN_DEFAULT_PASSWORDS.has(password.toLowerCase())) {
    return { ok: false, error: "That password is too common. Choose another one." };
  }
  return { ok: true, password };
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEM,
  });
  return [
    "scrypt",
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
}

export function verifyPasswordHash(password: string, stored: string | null | undefined): boolean {
  if (!stored || typeof password !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 2 || N > 1 << 20)
    return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length, { N, r, p, maxmem: 128 * N * r * 2 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** True when the stored hash uses weaker parameters than we now use. */
export function needsRehash(stored: string): boolean {
  const parts = stored.split("$");
  return parts[0] !== "scrypt" || Number(parts[1]) < SCRYPT_N || Number(parts[2]) < SCRYPT_R;
}

/** Verify a legacy `sha256(salt:password:freshbos-v1)` hash in constant time. */
export function verifyLegacySha256Password(
  password: string,
  salt: unknown,
  storedHex: unknown,
): boolean {
  if (
    typeof salt !== "string" ||
    typeof storedHex !== "string" ||
    !/^[a-f0-9]{64}$/i.test(storedHex)
  )
    return false;
  const candidate = createHash("sha256").update(`${salt}:${password}:freshbos-v1`).digest();
  const expected = Buffer.from(storedHex, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

/** Used to detect accounts that still have a password the old seeding code assigned. */
export function isKnownDefaultPassword(password: string): boolean {
  return KNOWN_DEFAULT_PASSWORDS.has(password.toLowerCase());
}

/** Constant-time string comparison (for tokens). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ab.length !== bb.length) {
    // Still do a comparison so timing does not leak the length mismatch early.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
