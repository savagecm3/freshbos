/**
 * Web Push with Web Crypto only (runs in the Worker and in Node tests):
 * - RFC 8291 message encryption with the RFC 8188 "aes128gcm" content coding.
 * - RFC 8292 VAPID: an ES256 JWT that identifies this server to the push service.
 *
 * No library: the Workers runtime has `crypto.subtle` with ECDH and ECDSA on P-256, HKDF via HMAC
 * and AES-GCM, which is everything the two RFCs need.
 */

type Bytes = Uint8Array<ArrayBuffer>;

const enc = new TextEncoder();

export function base64UrlEncode(bytes: Bytes): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Bytes {
  const b64 = value.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** HKDF (RFC 5869) with SHA-256, for outputs of at most 32 bytes (one expand round). */
async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

/** A P-256 public key from its 65-byte uncompressed form as a JWK (x, y). */
function publicJwk(raw: Bytes): JsonWebKey {
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("Not an uncompressed P-256 public key");
  return {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(raw.slice(1, 33)),
    y: base64UrlEncode(raw.slice(33, 65)),
  };
}

/** The application server's VAPID key pair as stored: the public key raw (base64url) and the private key as a JWK. */
export type VapidKeys = { publicKey: string; privateKeyJwk: JsonWebKey };

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return {
    publicKey: base64UrlEncode(raw),
    privateKeyJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
  };
}

/**
 * The VAPID Authorization header (RFC 8292): `vapid t=<ES256 JWT>, k=<public key>`. The audience is
 * the push service's origin; `subject` is a mailto: or https: contact for the push service.
 */
export async function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const header = base64UrlEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(
    enc.encode(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: nowSeconds + 12 * 60 * 60,
        sub: subject,
      }),
    ),
  );
  const key = await crypto.subtle.importKey(
    "jwk",
    { ...keys.privateKeyJwk, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // Web Crypto's ECDSA signature is r || s (IEEE P1363), the form a JWT uses.
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      enc.encode(`${header}.${claims}`),
    ),
  );
  return `vapid t=${header}.${claims}.${base64UrlEncode(signature)}, k=${keys.publicKey}`;
}

/** Fixed sender inputs, for the RFC 8291 test vector only. */
export type EncryptOverrides = { salt?: Bytes; senderPrivateKeyJwk?: JsonWebKey };

/**
 * Encrypts a push message for one subscription (RFC 8291, aes128gcm). Returns the request body:
 * salt (16) | record size (4) | key id length (1) | sender public key (65) | ciphertext.
 */
export async function encryptPushPayload(
  payload: Bytes,
  subscription: { p256dh: string; auth: string },
  overrides: EncryptOverrides = {},
): Promise<Bytes> {
  const uaPublic = base64UrlDecode(subscription.p256dh);
  const authSecret = base64UrlDecode(subscription.auth);
  // One record: the payload plus the 0x02 delimiter and the 16-byte tag must fit in 4096 bytes.
  if (payload.length > 3993) throw new Error("Push payload is too large");

  let senderPrivate: CryptoKey;
  let senderPublicRaw: Bytes;
  if (overrides.senderPrivateKeyJwk) {
    senderPrivate = await crypto.subtle.importKey(
      "jwk",
      overrides.senderPrivateKeyJwk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const { x, y } = overrides.senderPrivateKeyJwk;
    senderPublicRaw = concat(new Uint8Array([4]), base64UrlDecode(x!), base64UrlDecode(y!));
  } else {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    senderPrivate = pair.privateKey;
    senderPublicRaw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
  }
  const uaKey = await crypto.subtle.importKey(
    "jwk",
    publicJwk(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, senderPrivate, 256),
  );

  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, senderPublicRaw);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = overrides.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      concat(payload, new Uint8Array([2])),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = senderPublicRaw.length;
  return concat(header, senderPublicRaw, ciphertext);
}

export type PushSubscriptionKeys = { endpoint: string; p256dh: string; auth: string };

export type PushSendResult = {
  status: number;
  ok: boolean;
  gone: boolean;
  retry: boolean;
  error: string | null;
};

/**
 * Sends one push message. `gone` means the subscription no longer exists (404/410) and should be
 * deleted; `retry` means the push service is busy or down (429, 5xx, network) and it may be resent.
 */
export async function sendWebPush(
  subscription: PushSubscriptionKeys,
  message: unknown,
  opts: {
    vapid: VapidKeys;
    subject: string;
    ttlSeconds?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    topic?: string;
    fetch?: typeof fetch;
  },
): Promise<PushSendResult> {
  const body = await encryptPushPayload(enc.encode(JSON.stringify(message)), subscription);
  const headers: Record<string, string> = {
    Authorization: await vapidAuthorization(subscription.endpoint, opts.vapid, opts.subject),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(opts.ttlSeconds ?? 24 * 60 * 60),
    Urgency: opts.urgency ?? "normal",
  };
  // A topic replaces an undelivered message with the same topic (max 32 base64url characters).
  if (opts.topic) headers.Topic = opts.topic.replaceAll(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  try {
    const res = await (opts.fetch ?? fetch)(subscription.endpoint, {
      method: "POST",
      headers,
      body,
    });
    const ok = res.status >= 200 && res.status < 300;
    let error: string | null = null;
    if (!ok) {
      const text = await res.text().catch(() => "");
      error = `Push service answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`;
    }
    return {
      status: res.status,
      ok,
      gone: res.status === 404 || res.status === 410,
      retry: res.status === 429 || res.status >= 500,
      error,
    };
  } catch (err) {
    return {
      status: 0,
      ok: false,
      gone: false,
      retry: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Push services Freshbos sends to: the endpoint must be https on one of these hosts. */
const PUSH_SERVICE_HOSTS = [
  /(^|\.)push\.services\.mozilla\.com$/,
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.apple\.com$/,
];

/** True for an https endpoint of a known browser push service (so the server never posts to arbitrary hosts). */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && PUSH_SERVICE_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}
