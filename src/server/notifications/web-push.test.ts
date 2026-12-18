import { describe, expect, it } from "vite-plus/test";
import {
  base64UrlDecode,
  base64UrlEncode,
  encryptPushPayload,
  generateVapidKeys,
  isAllowedPushEndpoint,
  sendWebPush,
  vapidAuthorization,
} from "./web-push";

type Bytes = Uint8Array<ArrayBuffer>;

const enc = new TextEncoder();

// RFC 8291 section 5 ("Push Message Encryption Example").
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

function jwkFromRaw(publicRaw: Bytes, d?: string): JsonWebKey {
  return {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(publicRaw.slice(1, 33)),
    y: base64UrlEncode(publicRaw.slice(33, 65)),
    ...(d ? { d } : {}),
  };
}

/** Decrypts an aes128gcm push body as the browser would (the receiving side of RFC 8291). */
async function decrypt(body: Bytes, uaPrivate: CryptoKey, uaPublic: Bytes, auth: Bytes) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey(
    "jwk",
    jwkFromRaw(asPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaPrivate, 256),
  );
  const hkdf = async (salt: Bytes, ikm: Bytes, info: Bytes, len: number) => {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(
      await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8),
    );
  };
  const keyInfo = new Uint8Array([...enc.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(auth, ecdh, keyInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext),
  );
  expect(plain[plain.length - 1]).toBe(2);
  return new TextDecoder().decode(plain.slice(0, -1));
}

describe("Web Push encryption (RFC 8291)", () => {
  it("matches the RFC 8291 example byte for byte", async () => {
    const body = await encryptPushPayload(
      enc.encode(RFC.plaintext),
      { p256dh: RFC.uaPublic, auth: RFC.authSecret },
      {
        salt: base64UrlDecode(RFC.salt),
        senderPrivateKeyJwk: jwkFromRaw(base64UrlDecode(RFC.asPublic), RFC.asPrivate),
      },
    );
    expect(base64UrlEncode(body)).toBe(RFC.body);
  });

  it("encrypts a message the subscriber can decrypt", async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const uaPublic = new Uint8Array(
      (await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer,
    );
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const message = JSON.stringify({ title: "Acme Inc. has paid invoice 0001" });
    const body = await encryptPushPayload(enc.encode(message), {
      p256dh: base64UrlEncode(uaPublic),
      auth: base64UrlEncode(auth),
    });
    expect(new DataView(body.buffer).getUint32(16)).toBe(4096);
    expect(await decrypt(body, ua.privateKey, uaPublic, auth)).toBe(message);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("signs an ES256 JWT for the push service's origin that verifies with the public key", async () => {
    const keys = await generateVapidKeys();
    expect(base64UrlDecode(keys.publicKey)).toHaveLength(65);
    const header = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc",
      keys,
      "mailto:jane@example.com",
      1_800_000_000,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(match[4]).toBe(keys.publicKey);
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(match[2])));
    expect(claims).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_800_000_000 + 12 * 3600,
      sub: "mailto:jane@example.com",
    });
    const pub = await crypto.subtle.importKey(
      "raw",
      base64UrlDecode(keys.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      base64UrlDecode(match[3]),
      enc.encode(`${match[1]}.${match[2]}`),
    );
    expect(ok).toBe(true);
  });
});

describe("sendWebPush", () => {
  const sub = async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    return {
      endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
      p256dh: base64UrlEncode(
        new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer),
      ),
      auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
    };
  };

  it("posts an encrypted body with the Web Push headers", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const result = await sendWebPush(
      await sub(),
      { title: "Test" },
      {
        vapid: await generateVapidKeys(),
        subject: "https://books.example.com",
        topic: "invoice:paid/1",
        fetch: (async (url: string, init: RequestInit) => {
          calls.push({ url, init });
          return new Response(null, { status: 201 });
        }) as typeof fetch,
      },
    );
    expect(result).toMatchObject({ ok: true, gone: false, retry: false });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers.TTL).toBe("86400");
    expect(headers.Topic).toBe("invoicepaid1");
    expect(headers.Authorization).toMatch(/^vapid t=.+, k=.+$/);
  });

  it("reports expired subscriptions and retryable errors", async () => {
    const vapid = await generateVapidKeys();
    const send = async (status: number) =>
      sendWebPush(
        await sub(),
        {},
        {
          vapid,
          subject: "mailto:jane@example.com",
          fetch: (async () => new Response("nope", { status })) as unknown as typeof fetch,
        },
      );
    expect(await send(410)).toMatchObject({ ok: false, gone: true, retry: false });
    expect(await send(503)).toMatchObject({ ok: false, gone: false, retry: true });
    expect(await send(400)).toMatchObject({ ok: false, gone: false, retry: false });
  });

  it("only allows browser push service endpoints", () => {
    expect(isAllowedPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isAllowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(
      true,
    );
    expect(isAllowedPushEndpoint("https://web.push.apple.com/x")).toBe(true);
    expect(isAllowedPushEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isAllowedPushEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(isAllowedPushEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(isAllowedPushEndpoint("https://evil.example.com/fcm.googleapis.com")).toBe(false);
  });
});
