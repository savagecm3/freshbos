/**
 * Encryption at rest for secrets stored in the database (SMTP password, API keys, webhook secrets).
 *
 * Set the SETTINGS_ENCRYPTION_KEY Worker secret (any string of 32+ characters, e.g.
 * `openssl rand -base64 32`) to enable it. The database Durable Object passes it in with
 * configureSecretKey() on startup; this module never reads process.env.
 *
 * Values are stored as `enc:v1:<base64(iv | tag | ciphertext)>` using AES-256-GCM with a key
 * derived from SETTINGS_ENCRYPTION_KEY via SHA-256. Without a key, secrets are stored as before
 * (plaintext in the database) and the Durable Object logs a warning.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

let configuredKey: string | null = null;

/** Sets the key (the Durable Object passes its secret binding). `null`/empty disables encryption. */
export function configureSecretKey(key: string | null | undefined): void {
  configuredKey = key && key.trim() ? key.trim() : null;
}

function rawKey(): string | null {
  return configuredKey;
}

function derivedKey(): Buffer | null {
  const k = rawKey();
  return k ? createHash("sha256").update(k, "utf-8").digest() : null;
}

export function isEncryptionEnabled(): boolean {
  return rawKey() !== null;
}

export function isEncryptedValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Encrypts a secret when a key is configured; otherwise returns it unchanged. */
export function sealSecret(plain: string): string {
  const key = derivedKey();
  if (!key || isEncryptedValue(plain)) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ct]).toString("base64");
}

/**
 * Decrypts a stored secret. Plaintext values pass through. Returns null when the value is encrypted
 * but cannot be decrypted (missing or wrong key), so the secret reads as "not set".
 */
export function openSecret(stored: string): string | null {
  if (!isEncryptedValue(stored)) return stored;
  const key = derivedKey();
  if (!key) return null;
  try {
    const buf = Buffer.from(stored.slice(PREFIX.length), "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf-8");
  } catch {
    return null;
  }
}
