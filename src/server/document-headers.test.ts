import { describe, expect, it } from "vite-plus/test";
import { withDocumentHeaders } from "./document-headers";

describe("document headers", () => {
  it("stop other sites from framing HTML pages", () => {
    const res = withDocumentHeaders(
      new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    );
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("leave other responses alone", () => {
    const res = withDocumentHeaders(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});
