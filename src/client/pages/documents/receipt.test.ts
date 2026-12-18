import { describe, expect, it } from "vite-plus/test";
import { fileContentUrl, safeReceiptUrl } from "./receipt";

describe("safeReceiptUrl", () => {
  it("allows same-origin paths and http(s) URLs", () => {
    expect(safeReceiptUrl("/api/files/abc/content")).toBe("/api/files/abc/content");
    expect(safeReceiptUrl("https://files.example.com/r.png")).toBe(
      "https://files.example.com/r.png",
    );
  });
  it("rejects scripts, data URLs and protocol-relative URLs", () => {
    expect(safeReceiptUrl("javascript:alert(1)")).toBe("");
    expect(safeReceiptUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe("");
    expect(safeReceiptUrl("//evil.example.com/x")).toBe("");
    expect(safeReceiptUrl("")).toBe("");
  });
  it("builds encoded content URLs", () => {
    expect(fileContentUrl("local-file:1-2")).toBe("/api/files/local-file%3A1-2/content");
  });
});
