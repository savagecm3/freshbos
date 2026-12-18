import { describe, expect, it, vi } from "vite-plus/test";

// rpc.ts reads Worker bindings and exports from "cloudflare:workers"; these helpers never touch them.
vi.mock("cloudflare:workers", () => ({ env: {}, exports: {} }));

const { decodeBase64, documentResponse, fileResponse, readStatement, readUpload, wantsBinaryPdf } =
  await import("./domain-http");

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const ok = <T>(data: T) => ({
  ok: true as const,
  status: 200,
  data,
  headers: [] as Array<[string, string]>,
});

describe("domain HTTP helpers", () => {
  it("serves files and PDFs with safe download headers", async () => {
    const file = fileResponse(ok({ bytes: PNG, mediaType: "image/png", filename: "r e.png" }));
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(file.headers.get("content-disposition")).toBe('inline; filename="r_e.png"');
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("cache-control")).toMatch(/private/);
    const html = fileResponse(ok({ bytes: PNG, mediaType: "text/html", filename: "x.html" }));
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toMatch(/^attachment/);

    const pdf = documentResponse(
      ok({ kind: "pdf" as const, bytes: new Uint8Array([1, 2]), filename: "Invoice-1/2.pdf" }),
    );
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toBe('attachment; filename="Invoice-1_2.pdf"');
    const doc = documentResponse(
      ok({ kind: "html" as const, html: "<p>x</p>", csp: "default-src 'none'" }),
    );
    expect(doc.headers.get("content-security-policy")).toBe("default-src 'none'");
    const missing = documentResponse({
      ok: false,
      status: 404,
      error: "Invoice not found",
      headers: [],
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ ok: false, error: "Invoice not found" });
  });

  it("detects PDF requests", () => {
    expect(wantsBinaryPdf(new Request("https://x.test/api/invoices/1/pdf?download=1"))).toBe(true);
    expect(
      wantsBinaryPdf(
        new Request("https://x.test/api/invoices/1/pdf", {
          headers: { Accept: "application/pdf" },
        }),
      ),
    ).toBe(true);
    expect(wantsBinaryPdf(new Request("https://x.test/api/invoices/1/pdf?print=1"))).toBe(false);
  });

  it("reads uploads from multipart forms and base64 JSON", async () => {
    const form = new FormData();
    form.append("file", new File([PNG], "receipt.png", { type: "image/png" }));
    form.append("expenseSourceId", "exp-1");
    const multipart = await readUpload(
      new Request("https://x.test/api/files/upload", { method: "POST", body: form }),
    );
    expect(multipart).toMatchObject({
      filename: "receipt.png",
      entityType: "expense",
      entitySourceId: "exp-1",
      relation: "receipt",
    });
    expect(Array.from(multipart.bytes)).toEqual(Array.from(PNG));

    const b64 = btoa(String.fromCharCode(...PNG));
    const json = await readUpload(
      new Request("https://x.test/api/files/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: "a.png",
          dataUrl: `data:image/png;base64,${b64}`,
          entityType: "business",
        }),
      }),
    );
    expect(json).toMatchObject({ filename: "a.png", entityType: "business", entitySourceId: null });
    expect(Array.from(json.bytes)).toEqual(Array.from(PNG));
    await expect(
      readUpload(
        new Request("https://x.test/api/files/upload", {
          method: "POST",
          headers: { "Content-Length": String(50 * 1024 * 1024) },
          body: "x",
        }),
      ),
    ).rejects.toMatchObject({ status: 413 });
  });

  it("reads statements from multipart forms and JSON", async () => {
    const form = new FormData();
    form.append("statement", new File(["Date,Amount\n"], "s.csv"));
    form.append("autoConvertExpenses", "false");
    const fromForm = await readStatement(
      new Request("https://x.test/api/banking/parse-preview", { method: "POST", body: form }),
    );
    expect(fromForm).toMatchObject({
      content: "Date,Amount\n",
      filename: "s.csv",
      autoConvertExpenses: false,
    });
    const fromJson = await readStatement(
      new Request("https://x.test/api/banking/parse-preview", {
        method: "POST",
        body: JSON.stringify({
          base64: btoa("Date,Amount\n"),
          currencyCode: "EUR",
          connectionSourceId: "bank-1",
        }),
      }),
    );
    expect(fromJson).toMatchObject({
      content: "Date,Amount\n",
      defaultCurrency: "EUR",
      bankConnectionSourceId: "bank-1",
      autoConvertExpenses: true,
    });
    await expect(
      readStatement(new Request("https://x.test/x", { method: "POST", body: "{bad" })),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("decodes standard and URL-safe base64", () => {
    expect(Array.from(decodeBase64("+/8="))).toEqual([251, 255]);
    expect(Array.from(decodeBase64("-_8"))).toEqual([251, 255]);
    expect(decodeBase64("%%%").byteLength).toBe(0);
  });
});
