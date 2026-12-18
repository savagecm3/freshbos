import { describe, expect, it } from "vite-plus/test";
import { base64UrlToString, bytesToBase64Url, decodeJwtPayload, sourceId } from "./context";

describe("Workers-compatible encoding helpers", () => {
  it("encodes base64url exactly like Node's Buffer", () => {
    for (const text of [
      "",
      "a",
      "ab",
      "abc",
      "héllo wörld ✓",
      JSON.stringify({ name: "Acme GmbH", n: 1 }),
    ]) {
      const bytes = new TextEncoder().encode(text);
      expect(bytesToBase64Url(bytes)).toBe(Buffer.from(text).toString("base64url"));
      expect(base64UrlToString(Buffer.from(text).toString("base64url"))).toBe(text);
    }
  });

  it("keeps the fallback source id of records without an id stable", () => {
    const raw = {
      label: "Globex Corp",
      note: "no id field here, so the id is derived from the JSON",
    };
    expect(sourceId(raw)).toBe(Buffer.from(JSON.stringify(raw)).toString("base64url").slice(0, 48));
  });

  it("decodes JWT payloads", () => {
    const jwt = `h.${Buffer.from(JSON.stringify({ original_filename: "receipt.pdf" })).toString("base64url")}.s`;
    expect(decodeJwtPayload(jwt)).toEqual({ original_filename: "receipt.pdf" });
    expect(decodeJwtPayload("not-a-jwt")).toBeNull();
  });
});
