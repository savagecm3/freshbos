// Greek and Russian clients (FreshBooks parity, #94): their PDFs embed Noto Sans, because the standard
// PDF fonts can't draw Greek or Cyrillic, and their portal and default emails are in their language.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clients, invoices } from "../db/schema";
import { getOrCreatePublicToken, resetRateLimit } from "./services/auth-store";
import { parseTrueType } from "./services/pdf-font";
import { generateClientStatementPdfBuffer, generateInvoicePdfBuffer } from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setup() {
  t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<Record<string, any>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 });
    }),
  );
  const add = (
    id: string,
    language: string,
    country: string,
    organization: string,
    line: string,
    currency: string,
  ) => {
    t!.db
      .insert(clients)
      .values({
        sourceId: `${id}-client`,
        organization,
        firstName: "Jane",
        email: "jane@example.com",
        pCountry: country,
        currencyCode: currency,
        language,
        rawJson: {},
      })
      .run();
    t!.db
      .insert(invoices)
      .values({
        sourceId: id,
        invoiceNumber: `00${id}`,
        clientSourceId: `${id}-client`,
        status: "sent",
        currencyCode: currency,
        amount: "1234.50",
        outstanding: "1234.50",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        rawJson: { lines: [{ name: line, qty: 1, unit_cost: "1234.50", amount: "1234.50" }] },
      })
      .run();
  };
  add("51", "el", "GR", "Ακμή Α.Ε.", "Σχεδιασμός ιστοσελίδας", "EUR");
  add("52", "ru", "RU", "ООО «Акме»", "Разработка сайта", "RUB");
  return { t, sent };
}

type PdfObjects = Map<number, string>;

function pdfObjects(pdf: string): PdfObjects {
  const objects = new Map<number, string>();
  for (const m of pdf.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj\n/g))
    objects.set(Number(m[1]), m[2]);
  return objects;
}

function streamOf(obj: string): string {
  const m = /stream\n([\s\S]*)\nendstream$/.exec(obj);
  return m ? m[1] : "";
}

/**
 * The text of a PDF as a reader extracts it: each Tj's glyph ids, mapped back to Unicode with the
 * font's ToUnicode CMap. Also checks that every glyph drawn has an outline in the embedded font file.
 */
function extractText(buf: Buffer): { text: string; fonts: string[]; missing: string[] } {
  const pdf = buf.toString("latin1");
  const objects = pdfObjects(pdf);
  const fonts = new Map<
    string,
    { toUnicode: Map<number, string>; hasGlyph: (g: number) => boolean }
  >();
  const fontNames: string[] = [];
  const page = [...objects.values()].find((o) => o.includes("/Type /Page "))!;
  for (const m of page.matchAll(/\/(F\d) (\d+) 0 R/g)) {
    const type0 = objects.get(Number(m[2]))!;
    fontNames.push(/\/BaseFont \/(\S+)/.exec(type0)![1]);
    const toUnicode = new Map<number, string>();
    const cmapRef = /\/ToUnicode (\d+) 0 R/.exec(type0);
    let hasGlyph = (_g: number) => true;
    if (cmapRef) {
      const cmap = streamOf(objects.get(Number(cmapRef[1]))!);
      for (const c of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]+)>/g)) {
        const units = c[2].match(/.{4}/g)!.map((h) => Number.parseInt(h, 16));
        toUnicode.set(Number.parseInt(c[1], 16), String.fromCharCode(...units));
      }
      const cid = objects.get(Number(/\/DescendantFonts \[(\d+) 0 R\]/.exec(type0)![1]))!;
      const descriptor = objects.get(Number(/\/FontDescriptor (\d+) 0 R/.exec(cid)![1]))!;
      const file = streamOf(objects.get(Number(/\/FontFile2 (\d+) 0 R/.exec(descriptor)![1]))!);
      const font = parseTrueType(
        Uint8Array.from(file, (ch) => ch.charCodeAt(0)),
        "embedded",
      );
      hasGlyph = (g) => g > 0 && g < font.numGlyphs && font.loca[g + 1] > font.loca[g];
    }
    fonts.set(m[1], { toUnicode, hasGlyph });
  }
  let text = "";
  const missing: string[] = [];
  for (const content of [...objects.values()].filter((o) => o.includes("BT "))) {
    for (const m of content.matchAll(
      /\/(F\d) [\d.]+ Tf .*? Td (<[0-9a-f]*>|\((?:\\.|[^\\)])*\)) Tj ET/g,
    )) {
      const font = fonts.get(m[1])!;
      let line = "";
      if (m[2].startsWith("<")) {
        for (const h of m[2].slice(1, -1).match(/.{4}/g) ?? []) {
          const gid = Number.parseInt(h, 16);
          const ch = font.toUnicode.get(gid);
          if (ch === undefined) missing.push(`gid ${gid} has no Unicode`);
          else if (!/\s/u.test(ch) && !font.hasGlyph(gid)) missing.push(`${ch} has no outline`);
          line += ch ?? "�";
        }
      } else {
        line = m[2].slice(1, -1).replaceAll(/\\(.)/g, "$1");
      }
      text += `${line}\n`;
    }
  }
  return { text, fonts: fontNames, missing };
}

describe("Greek and Russian clients", () => {
  it("gives a Greek client a Greek PDF in an embedded font, with extractable text", async () => {
    const { t } = await setup();
    const pdf = generateInvoicePdfBuffer(t.db, "51")!;
    const { text, fonts, missing } = extractText(pdf);
    expect(missing).toEqual([]);
    expect(fonts).toHaveLength(2);
    for (const name of fonts) expect(name).toMatch(/^[A-Z]{6}\+NotoSans-(Regular|Bold)$/);
    expect(text).toContain("Ακμή Α.Ε.");
    expect(text).toContain("Σχεδιασμός ιστοσελίδας");
    expect(text).toContain("ΤΙΜΟΛΟΓΙΟ ΑΡ. 0051");
    expect(text).toContain("ΧΡΕΩΣΗ ΠΡΟΣ");
    expect(text).toContain("4 Απρ 2026");
    expect(text).toContain("Πληρωτέο ποσό (EUR)");
    expect(text).toContain("Μερικό σύνολο");
    expect(text).toMatch(/1\.234,50\s€/u);
    expect(text).not.toContain("?");
    expect(text).not.toContain("Billed To");
    // A subset: only the glyphs used, far smaller than the 105 KB font.
    expect(pdf.length).toBeLessThan(60_000);
  });

  it("gives a Russian client a Russian PDF, rouble sign included", async () => {
    const { t } = await setup();
    const pdf = generateInvoicePdfBuffer(t.db, "52")!;
    const { text, fonts, missing } = extractText(pdf);
    expect(missing).toEqual([]);
    expect(fonts.every((name) => name.includes("+NotoSans-"))).toBe(true);
    expect(text).toContain("ООО «Акме»");
    expect(text).toContain("Разработка сайта");
    expect(text).toContain("СЧЁТ № 0052");
    expect(text).toContain("ПЛАТЕЛЬЩИК");
    expect(text).toContain("СРОК ОПЛАТЫ");
    expect(text).toMatch(/1\s234,50\s₽/u);
    expect(text).not.toContain("RUB 1");

    const statement = extractText(generateClientStatementPdfBuffer(t.db, "52-client")!);
    expect(statement.missing).toEqual([]);
    expect(statement.text).toContain("ВЫПИСКА ПО СЧЁТУ");
    expect(statement.text).toContain("Счёт № 0052");
  });

  it("keeps the standard fonts (nothing embedded) for Western European documents", async () => {
    const { t } = await setup();
    t.db
      .insert(clients)
      .values({
        sourceId: "fr-client",
        organization: "Société Générale",
        language: "fr",
        rawJson: {},
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "53",
        invoiceNumber: "0053",
        clientSourceId: "fr-client",
        status: "sent",
        currencyCode: "EUR",
        amount: "10.00",
        createDate: "2026-03-05",
        rawJson: { lines: [{ name: "Conseil", qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    const { text, fonts } = extractText(generateInvoicePdfBuffer(t.db, "53")!);
    expect(fonts).toEqual(["Helvetica", "Helvetica-Bold"]);
    expect(text).toContain("Société Générale");
  });

  it("embeds the font for a Latin name the standard fonts can't draw (Croatian, Romanian)", async () => {
    const { t } = await setup();
    t.db
      .insert(clients)
      .values({
        sourceId: "ro-client",
        organization: "Ștefan & Đurić",
        language: "ro",
        rawJson: {},
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "54",
        invoiceNumber: "0054",
        clientSourceId: "ro-client",
        status: "sent",
        currencyCode: "EUR",
        amount: "10.00",
        createDate: "2026-03-05",
        rawJson: { lines: [{ name: "Consultanță", qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    const { text, missing } = extractText(generateInvoicePdfBuffer(t.db, "54")!);
    expect(missing).toEqual([]);
    expect(text).toContain("Ștefan & Đurić");
    expect(text).toContain("Consultanță");
    expect(text).toContain("FACTURA NR. 0054");
  });

  it("shows the portal in Greek and Russian", async () => {
    const { t } = await setup();
    const el = await t.request(
      "GET",
      `/api/public/invoices/${getOrCreatePublicToken(t.sqlite, "invoice", "51")}`,
    );
    expect(el.status).toBe(200);
    expect(el.json.data.documentLocale).toEqual({ language: "el", locale: "el-GR" });
    const ru = await t.request(
      "GET",
      `/api/public/invoices/${getOrCreatePublicToken(t.sqlite, "invoice", "52")}`,
    );
    expect(ru.json.data.documentLocale).toEqual({ language: "ru", locale: "ru-RU" });

    const res = await t.app.request(
      `https://books.example.com/api/public/invoices/${getOrCreatePublicToken(t.sqlite, "invoice", "51")}/pdf`,
    );
    expect(res.status).toBe(200);
    const pdf = extractText(Buffer.from(await res.arrayBuffer()));
    expect(pdf.missing).toEqual([]);
    expect(pdf.text).toContain("ΤΙΜΟΛΟΓΙΟ ΑΡ. 0051");
  });

  it("emails a Greek and a Russian client in their language, with the PDF attached", async () => {
    const { t, sent } = await setup();
    for (const id of ["51", "52"]) {
      const res = await t.request("POST", "/api/emails/send", {
        entityType: "invoice",
        entitySourceId: id,
        attachPdf: true,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
    expect(sent[0].subject).toBe(`Τιμολόγιο 0051 – ${TEST_BUSINESS.name}`);
    expect(sent[0].text).toMatch(/^Γεια σας Jane,\n\nΣας αποστέλλουμε το τιμολόγιο 0051\./);
    expect(sent[1].subject).toBe(`Счёт 0052 – ${TEST_BUSINESS.name}`);
    expect(sent[1].text).toMatch(/^Здравствуйте, Jane!\n\nНаправляем вам счёт 0052\./);
    const attachment = sent[1].attachments?.[0];
    expect(attachment?.content).toBeTruthy();
    const { text, missing } = extractText(Buffer.from(attachment.content, "base64"));
    expect(missing).toEqual([]);
    expect(text).toContain("СЧЁТ № 0052");
  });
});

describe("emoji in PDF text", () => {
  // Neither the standard fonts nor Noto Sans have emoji: they're left out cleanly (no "?", no empty
  // .notdef boxes), while symbols the fonts can draw (©, ®, ™) stay.
  const emojiDoc = (id: string, organization: string, line: string) => {
    t!.db
      .insert(clients)
      .values({
        sourceId: `${id}-client`,
        organization,
        language: "el",
        pCountry: "GR",
        rawJson: {},
      })
      .run();
    t!.db
      .insert(invoices)
      .values({
        sourceId: id,
        invoiceNumber: id,
        clientSourceId: `${id}-client`,
        status: "sent",
        currencyCode: "EUR",
        amount: "10.00",
        outstanding: "10.00",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        rawJson: { lines: [{ name: line, qty: 1, unit_cost: "10.00", amount: "10.00" }] },
      })
      .run();
    return extractText(generateInvoicePdfBuffer(t!.db, id)!);
  };

  it("drops emoji from a document drawn in the embedded font", async () => {
    await setup();
    const { text, fonts, missing } = emojiDoc(
      "61",
      "Ακμή 🍁 Α.Ε. 🇬🇷",
      "Σχεδιασμός 👩🏽‍💻 ιστοσελίδας ✅ 1️⃣ © Acme® ™",
    );
    expect(missing).toEqual([]);
    expect(fonts.every((name) => name.includes("+NotoSans-"))).toBe(true);
    expect(text).toContain("Ακμή Α.Ε.");
    expect(text).toContain("Σχεδιασμός ιστοσελίδας 1 © Acme® ™");
    expect(text).not.toContain("?");
    const pictographs = [...text.matchAll(/\p{Extended_Pictographic}/gu)].map((m) => m[0]);
    expect(pictographs.every((ch) => "©®™".includes(ch))).toBe(true);
    expect(text).not.toMatch(/[\u{1F1E6}-\u{1F1FF}]|\u200D|\uFE0F/u);
  });

  it("drops emoji from a document drawn in the standard fonts", async () => {
    await setup();
    const pdf = generateInvoicePdfBuffer(
      (() => {
        t!.db
          .insert(clients)
          .values({ sourceId: "62-client", organization: "Acme 🚀 Inc. © 2026", rawJson: {} })
          .run();
        t!.db
          .insert(invoices)
          .values({
            sourceId: "62",
            invoiceNumber: "62",
            clientSourceId: "62-client",
            status: "sent",
            currencyCode: "USD",
            amount: "10.00",
            outstanding: "10.00",
            createDate: "2026-03-05",
            dueDate: "2026-04-04",
            rawJson: {
              lines: [{ name: "Design 🎨 work ✨", qty: 1, unit_cost: "10", amount: "10" }],
            },
          })
          .run();
        return t!.db;
      })(),
      "62",
    )!;
    const raw = pdf.toString("latin1");
    expect(raw).not.toContain("NotoSans");
    expect(raw).toContain("(Acme Inc. \u00a9 2026)");
    expect(raw).toContain("(Design work)");
    expect(raw).not.toMatch(/\(Acme \?|Design \?/);
  });
});
