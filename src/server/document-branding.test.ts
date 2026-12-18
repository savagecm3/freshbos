// Settings → Brand Appearance, the tax-number toggle, country names and unsupported characters reach
// every document: the printable HTML, the binary PDF and the client portal.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { files, invoices } from "../db/schema";
import { parseJpeg, parsePng } from "./services/pdf-image";
import { pdfDisplayText } from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  await t.request("PUT", "/api/settings/business", { country: "CA", name: "Maple 🍁 Studio" });
  await t.request("PUT", "/api/settings/finance", { taxNumber: "GST-123456" });
  t.db
    .insert(invoices)
    .values({
      sourceId: "1001",
      invoiceNumber: "0001",
      status: "sent",
      organization: "Example Client Inc.",
      country: "GB",
      amount: "100.00",
      outstanding: "100.00",
      currencyCode: "USD",
      createDate: "2026-01-15",
      rawJson: { lines: [{ name: "Consulting", qty: 1, unit_cost: "100.00", amount: "100.00" }] },
    })
    .run();
  return t;
}

async function pdfText(path = "/api/invoices/1001/pdf?download=1"): Promise<string> {
  const res = await t!.app.request(`https://books.example.com${path}`, {
    headers: { Cookie: t!.getCookie() },
  });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer()).toString("latin1");
}

async function htmlView(): Promise<string> {
  const res = await t!.app.request("https://books.example.com/api/invoices/1001/pdf", {
    headers: { Cookie: t!.getCookie() },
  });
  expect(res.status).toBe(200);
  return res.text();
}

async function portal(): Promise<any> {
  const share = await t!.request("GET", "/api/invoices/1001/share-link");
  expect(share.status).toBe(200);
  const res = await t!.request("GET", `/api/public/invoices/${share.json.token}`);
  expect(res.status).toBe(200);
  return res.json.data;
}

// --- a real PNG (2×1, RGBA: one opaque red pixel, one transparent) --------------------------------

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
async function tinyPng(): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, 2);
  v.setUint32(4, 1);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = new Uint8Array([0, 255, 0, 0, 255, 0, 0, 0, 0]);
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function uploadLogo(bytes: Uint8Array, mediaType = "image/png") {
  await t!.storage.put("logos/logo", bytes, mediaType);
  t!.db
    .insert(files)
    .values({
      sourceId: "logo-1",
      originalFilename: "logo",
      localPath: "logos/logo",
      mediaType,
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
  expect(
    (await t!.request("PUT", "/api/settings/business", { logoFileSourceId: "logo-1" })).status,
  ).toBe(200);
}

describe("Show Tax Number on Invoices", () => {
  it("hides the tax number on the PDF, the printable HTML and the portal when off", async () => {
    await setup();
    expect(await pdfText()).toContain("GST-123456");
    expect(await htmlView()).toContain("GST-123456");
    expect((await portal()).business.taxNumber).toBe("GST-123456");

    expect(
      (await t!.request("PUT", "/api/settings/finance", { showTaxNumberOnInvoices: false })).status,
    ).toBe(200);
    expect(await pdfText()).not.toContain("GST-123456");
    expect(await htmlView()).not.toContain("GST-123456");
    expect((await portal()).business.taxNumber).toBe("");
    // The in-app document reads the profile's documentBrand.
    expect(
      (await t!.request("GET", "/api/business-profile")).json.documentBrand.showTaxNumber,
    ).toBe(false);
  });
});

describe("Brand Appearance on documents", () => {
  it("uses the template, accent colour and font everywhere; the document's own style wins", async () => {
    await setup();
    const before = await pdfText();
    expect(before).toContain("/BaseFont /Helvetica");

    const put = await t!.request("PUT", "/api/settings/brand", {
      template: "Classic",
      accentColor: "#e11d48",
      font: "Classic",
      showLogo: true,
    });
    expect(put.status).toBe(200);

    const pdf = await pdfText();
    expect(pdf).toContain("/BaseFont /Times-Roman");
    expect(pdf).toContain("/BaseFont /Times-Bold");
    expect(pdf).toContain("0.882 0.114 0.282 rg"); // #e11d48
    const html = await htmlView();
    expect(html).toContain('class="tpl-classic"');
    expect(html).toContain("--accent: #e11d48");
    expect(html).toContain("Georgia");
    const style = (await portal()).invoice.style;
    expect(style).toMatchObject({
      accentColor: "#e11d48",
      fontFamily: "serif",
      templateStyle: "classic",
    });
    expect((await t!.request("GET", "/api/business-profile")).json.documentBrand).toMatchObject({
      accentColor: "#e11d48",
      template: "classic",
      font: "serif",
    });

    // A document saved before brand defaults existed carries the old editor defaults: it follows the brand.
    t!.db
      .update(invoices)
      .set({
        rawJson: { accentColor: "#1e293b", fontFamily: "sans", templateStyle: "modern", lines: [] },
      })
      .run();
    expect((await portal()).invoice.style).toMatchObject({
      accentColor: "#e11d48",
      fontFamily: "serif",
    });

    // A style chosen in the editor for this document wins over the business default.
    t!.db
      .update(invoices)
      .set({
        rawJson: { accentColor: "#0d9488", fontFamily: "mono", styleOverride: true, lines: [] },
      })
      .run();
    expect((await portal()).invoice.style).toMatchObject({
      accentColor: "#0d9488",
      fontFamily: "mono",
      templateStyle: "classic",
    });
    const own = await pdfText();
    expect(own).toContain("/BaseFont /Courier");
    expect(own).toContain("0.051 0.580 0.533 rg"); // #0d9488
  });

  it("puts a PNG or JPEG logo in the PDF when Show Logo is on, and leaves it out when off", async () => {
    await setup();
    await uploadLogo(await tinyPng());
    const pdf = await pdfText();
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Width 2 /Height 1");
    expect(pdf).toMatch(/\/Im1 Do/);
    expect((await portal()).business.logoUrl).toBe("/api/public/logo");
    // Estimates and statements and the public PDF too.
    const share = await t!.request("GET", "/api/invoices/1001/share-link");
    const publicPdf = await t!.app.request(
      `https://books.example.com/api/public/invoices/${share.json.token}/pdf`,
    );
    expect(Buffer.from(await publicPdf.arrayBuffer()).toString("latin1")).toContain(
      "/Subtype /Image",
    );

    expect((await t!.request("PUT", "/api/settings/brand", { showLogo: false })).status).toBe(200);
    expect(await pdfText()).not.toContain("/Subtype /Image");
    expect(await htmlView()).not.toContain("<img");
    expect((await portal()).business.logoUrl).toBe("");
    expect((await t!.request("GET", "/api/business-profile")).json.documentBrand.showLogo).toBe(
      false,
    );
  });

  it("decodes PNG (with transparency flattened on white) and reads JPEG sizes", async () => {
    const png = await parsePng(await tinyPng());
    expect(png).toMatchObject({
      width: 2,
      height: 1,
      colorSpace: "/DeviceRGB",
      filter: "/FlateDecode",
    });
    const rgb = new Uint8Array(
      await new Response(
        new Blob([png!.data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate")),
      ).arrayBuffer(),
    );
    expect(Array.from(rgb)).toEqual([255, 0, 0, 255, 255, 255]);

    // SOI, APP0 (len 16), SOF0 (len 17: 8-bit, 30 high, 40 wide, 3 components).
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff,
      0xc0, 0, 17, 8, 0, 30, 0, 40, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    ]);
    expect(parseJpeg(jpeg)).toMatchObject({
      width: 40,
      height: 30,
      colorSpace: "/DeviceRGB",
      filter: "/DCTDecode",
    });
    expect(parseJpeg(new Uint8Array([0x47, 0x49, 0x46]))).toBeNull();
  });
});

describe("document text", () => {
  it("prints the country name, not its code, and leaves emoji out of the PDF instead of '?'", async () => {
    await setup();
    const pdf = await pdfText();
    expect(pdf).toContain("(Canada)");
    expect(pdf).toContain("(United Kingdom)");
    expect(pdf).not.toMatch(/\(CA\)|\(GB\)/);
    expect(pdf).toContain("Maple Studio");
    expect(pdf).not.toContain("Maple ? Studio");
    const html = await htmlView();
    expect(html).toContain("Canada");
    expect(html).toContain("United Kingdom");
  });

  it("strips or folds what the standard PDF fonts can't draw", () => {
    expect(pdfDisplayText("Maple 🍁 Studio")).toBe("Maple Studio");
    expect(pdfDisplayText("👩‍💻 Dev Co")).toBe("Dev Co");
    expect(pdfDisplayText("Győr Kft.")).toBe("Gyor Kft.");
    expect(pdfDisplayText("Société Générale")).toBe("Société Générale");
    expect(pdfDisplayText("A → B")).toBe("A -> B");
    // A name in a script the fonts don't have keeps placeholders rather than vanishing.
    expect(pdfDisplayText("株式会社")).toBe("????");
  });
});
