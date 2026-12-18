import { describe, expect, it } from "vite-plus/test";
import {
  DOCUMENT_LANGUAGES,
  DOCUMENT_LANGUAGE_NAMES,
  DOCUMENT_STRINGS,
  defaultDocumentEmail,
  documentEmailAmount,
  documentTranslator,
  normalizeDocumentLanguage,
  resolveDocumentLocale,
} from "./document-i18n";
import { embeddedFontCanDraw } from "../server/services/pdf-font";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** Characters the binary PDF's standard fonts (WinAnsiEncoding) can draw. */
function isWinAnsi(text: string): boolean {
  const extras = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const ok =
      (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || extras.includes(text[i]);
    if (!ok) return false;
  }
  return true;
}

/** Languages whose text needs the PDF's embedded font (Noto Sans) instead of the standard fonts. */
const EMBEDDED_FONT_LANGUAGES = ["el", "et", "hr", "ro", "ru"];

describe("document translations", () => {
  const english = DOCUMENT_STRINGS.en;
  const keys = Object.keys(english);

  it.each(DOCUMENT_LANGUAGES)("%s has every key, filled in, with the same placeholders", (lang) => {
    const dict = DOCUMENT_STRINGS[lang] as Record<string, string>;
    expect(Object.keys(dict).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      expect(dict[key]?.trim(), `${lang}.${key}`).toBeTruthy();
      expect(placeholders(dict[key]), `${lang}.${key}`).toEqual(
        placeholders(english[key as keyof typeof english]),
      );
    }
    expect(DOCUMENT_LANGUAGE_NAMES[lang]).toBeTruthy();
  });

  it.each(DOCUMENT_LANGUAGES)("%s can be drawn by the PDF fonts", (lang) => {
    for (const [key, text] of Object.entries(DOCUMENT_STRINGS[lang])) {
      // Every string must be drawable by the embedded font; the Western European languages also by
      // the standard fonts, so their PDFs stay small (nothing embedded).
      expect(embeddedFontCanDraw(text), `${lang}.${key}: ${text}`).toBe(true);
      if (!EMBEDDED_FONT_LANGUAGES.includes(lang)) {
        expect(isWinAnsi(text), `${lang}.${key}: ${text}`).toBe(true);
      }
    }
  });

  it("uses the standard Romanian letters with a comma below (ș, ț), not a cedilla", () => {
    for (const [key, text] of Object.entries(DOCUMENT_STRINGS.ro)) {
      expect(text, `ro.${key}`).not.toMatch(/[şţŞŢ]/);
    }
  });

  it("is translated, not copied from English, for the document labels", () => {
    for (const lang of DOCUMENT_LANGUAGES.filter((l) => l !== "en")) {
      const t = documentTranslator(lang);
      expect(t("invoice"), lang).not.toBe("Invoice");
      expect(t("dueDate"), lang).not.toBe("Due Date");
      expect(t("amountDue"), lang).not.toBe("Amount Due");
    }
  });

  it("fills placeholders and falls back to English for unknown languages", () => {
    expect(documentTranslator("fr")("invoiceNo", { number: "0042" })).toBe("Facture n° 0042");
    expect(documentTranslator("de")("pageOf", { page: 1, total: 3 })).toBe("Seite 1 von 3");
    expect(documentTranslator("ja")("invoice")).toBe("Invoice");
    expect(documentTranslator(null)("invoice")).toBe("Invoice");
  });
});

describe("normalizeDocumentLanguage", () => {
  it("maps FreshBooks and BCP 47 codes onto the supported languages", () => {
    expect(normalizeDocumentLanguage("fr")).toBe("fr");
    expect(normalizeDocumentLanguage("fr-CA")).toBe("fr");
    expect(normalizeDocumentLanguage("es-419")).toBe("es");
    expect(normalizeDocumentLanguage("pt_BR")).toBe("pt");
    expect(normalizeDocumentLanguage("no")).toBe("nb");
    expect(normalizeDocumentLanguage("DE")).toBe("de");
    expect(normalizeDocumentLanguage("el")).toBe("el");
    expect(normalizeDocumentLanguage("ru-RU")).toBe("ru");
    expect(normalizeDocumentLanguage("hr")).toBe("hr");
    expect(normalizeDocumentLanguage("et")).toBe("et");
    expect(normalizeDocumentLanguage("ro_RO")).toBe("ro");
    expect(normalizeDocumentLanguage("ja")).toBeNull();
    expect(normalizeDocumentLanguage("")).toBeNull();
    expect(normalizeDocumentLanguage(undefined)).toBeNull();
  });
});

describe("resolveDocumentLocale", () => {
  it("uses the client's language, in the client's country", () => {
    expect(
      resolveDocumentLocale({
        clientLanguage: "fr",
        clientCountry: "FR",
        businessLocale: "en-US",
      }),
    ).toEqual({ language: "fr", locale: "fr-FR" });
  });

  it("uses the business's country when the client has none", () => {
    expect(resolveDocumentLocale({ clientLanguage: "fr", businessLocale: "en-CA" })).toEqual({
      language: "fr",
      locale: "fr-CA",
    });
  });

  it("keeps the business locale when the client shares its language", () => {
    expect(resolveDocumentLocale({ clientLanguage: "en", businessLocale: "en-GB" })).toEqual({
      language: "en",
      locale: "en-GB",
    });
  });

  it("falls back to the business's language when the client has none Freshbos can write", () => {
    expect(resolveDocumentLocale({ clientLanguage: null, businessLocale: "de-DE" })).toEqual({
      language: "de",
      locale: "de-DE",
    });
    expect(resolveDocumentLocale({ clientLanguage: "ja", businessLocale: "en-US" })).toEqual({
      language: "en",
      locale: "en-US",
    });
  });

  it("formats dates and numbers for the client's locale", () => {
    const { locale } = resolveDocumentLocale({ clientLanguage: "de", businessLocale: "en-US" });
    const formatted = new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(
      1234.5,
    );
    expect(formatted).toMatch(/1\.234,50/);
  });
});

describe("defaultDocumentEmail", () => {
  it("writes the built-in email in the client's language", () => {
    const fr = defaultDocumentEmail({
      language: "fr",
      kind: "invoice",
      number: "0042",
      amount: "100,00 €",
      businessName: "Acme Inc.",
      recipientName: "Jane",
    });
    expect(fr.subject).toBe("Facture 0042 – Acme Inc.");
    expect(fr.message).toBe(
      "Bonjour Jane,\n\nVeuillez trouver votre facture 0042.\nMontant dû : 100,00 €\n\nMerci de votre confiance !\n\nCordialement,\nAcme Inc.",
    );
  });

  it("writes the built-in email in Greek and Russian", () => {
    const el = defaultDocumentEmail({
      language: "el",
      kind: "invoice",
      number: "0042",
      amount: "100,00 €",
      businessName: "Acme Inc.",
      recipientName: "Jane",
    });
    expect(el.subject).toBe("Τιμολόγιο 0042 – Acme Inc.");
    expect(el.message).toBe(
      "Γεια σας Jane,\n\nΣας αποστέλλουμε το τιμολόγιο 0042.\nΠληρωτέο ποσό: 100,00 €\n\nΣας ευχαριστούμε για τη συνεργασία!\n\nΜε εκτίμηση,\nAcme Inc.",
    );
    const ru = defaultDocumentEmail({
      language: "ru",
      kind: "estimate",
      number: "7",
      businessName: "Acme Inc.",
    });
    expect(ru.subject).toBe("Смета 7 – Acme Inc.");
    expect(ru.message).toBe(
      "Здравствуйте!\n\nНаправляем вам смету 7.\n\nСпасибо за сотрудничество!\n\nС уважением,\nAcme Inc.",
    );
  });

  it("keeps the English default for English clients", () => {
    const en = defaultDocumentEmail({
      language: "en",
      kind: "estimate",
      number: "7",
      businessName: "Acme Inc.",
    });
    expect(en.subject).toBe("Estimate 7 from Acme Inc.");
    expect(en.message).toBe(
      "Hello,\n\nHere is your estimate 7.\n\nThank you for your business!\n\nBest regards,\nAcme Inc.",
    );
  });
});

describe("documentEmailAmount", () => {
  it("formats the amount the way a French client reads it", () => {
    const fr = documentEmailAmount({
      amount: 1000,
      currencyCode: "EUR",
      clientLanguage: "fr",
      businessLocale: "en-US",
      fallback: "€1,000.00 EUR",
    });
    expect(fr).toMatch(/^1\s000,00\s€$/u);
  });

  it("keeps the app's formatting when the client shares the business's language", () => {
    const en = documentEmailAmount({
      amount: 1000,
      currencyCode: "USD",
      clientLanguage: "en",
      businessLocale: "en-US",
      fallback: "$1,000.00 USD",
    });
    expect(en).toBe("$1,000.00 USD");
  });
});
