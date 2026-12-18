/**
 * How invoices, estimates and statements look: the business default from Settings → Brand Appearance
 * (template, accent colour, font, show logo) and Settings → Tax (show tax number), overridden per
 * document by the style chosen in the invoice / estimate editor.
 *
 * Used by the in-app document view, the client portal, the printable HTML and the binary PDF, so
 * they all agree.
 */

export type DocumentFont = "sans" | "serif" | "classic" | "mono";
export type DocumentTemplate = "modern" | "classic" | "simple";

export interface DocumentBrand {
  accentColor: string;
  template: DocumentTemplate;
  font: DocumentFont;
  showLogo: boolean;
  showTaxNumber: boolean;
}

/** The accent the editor used to save on every document before brand defaults existed. */
export const LEGACY_DEFAULT_ACCENT = "#1e293b";

export const DEFAULT_DOCUMENT_BRAND: DocumentBrand = {
  accentColor: LEGACY_DEFAULT_ACCENT,
  template: "modern",
  font: "sans",
  showLogo: true,
  showTaxNumber: true,
};

const HEX = /^#[0-9a-f]{6}$/i;
const FONTS: readonly DocumentFont[] = ["sans", "serif", "classic", "mono"];
const TEMPLATES: readonly DocumentTemplate[] = ["modern", "classic", "simple"];

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};

/**
 * A font name from either vocabulary: the Brand page's ("Modern", "Classic" = Georgia serif, "Mono")
 * or the editor's ("sans", "serif", "classic" = Trebuchet, "mono"). Null when unknown.
 */
export function documentFontFrom(value: unknown): DocumentFont | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  switch (v) {
    case "Modern":
      return "sans";
    case "Classic":
      return "serif";
    case "Mono":
      return "mono";
  }
  const lower = v.toLowerCase();
  if ((FONTS as readonly string[]).includes(lower)) return lower as DocumentFont;
  if (lower === "modern") return "sans";
  if (lower === "monospace") return "mono";
  return null;
}

export function documentTemplateFrom(value: unknown): DocumentTemplate | null {
  const lower = String(value ?? "")
    .trim()
    .toLowerCase();
  return (TEMPLATES as readonly string[]).includes(lower) ? (lower as DocumentTemplate) : null;
}

/** Business defaults from the settings sections (as readSettings returns them). */
export function documentBrandFrom(settings: { brand?: unknown; finance?: unknown }): DocumentBrand {
  const brand = rec(settings.brand);
  const finance = rec(settings.finance);
  const accent = String(brand.accentColor ?? brand.themePrimaryColor ?? "").trim();
  return {
    accentColor: HEX.test(accent) ? accent : DEFAULT_DOCUMENT_BRAND.accentColor,
    template: documentTemplateFrom(brand.template) ?? DEFAULT_DOCUMENT_BRAND.template,
    font:
      documentFontFrom(brand.font) ??
      documentFontFrom(brand.themeFontName) ??
      DEFAULT_DOCUMENT_BRAND.font,
    showLogo: brand.showLogo !== false,
    showTaxNumber: finance.showTaxNumberOnInvoices !== false,
  };
}

export interface ResolvedDocumentStyle {
  accentColor: string;
  fontFamily: DocumentFont;
  templateStyle: DocumentTemplate;
  showLogo: boolean;
  showTaxNumber: boolean;
}

/**
 * The style a document is shown with. The document's own accent colour and font (saved by the
 * editor) win over the business default. Documents saved before brand defaults existed carry the old
 * editor defaults (#1e293b, sans, modern) without `styleOverride`: those follow the business default.
 */
export function resolveDocumentStyle(
  docRaw: unknown,
  brand: DocumentBrand = DEFAULT_DOCUMENT_BRAND,
): ResolvedDocumentStyle {
  const raw = rec(docRaw);
  const explicit = raw.styleOverride === true;
  const accent = String(raw.accentColor ?? "").trim();
  const font = documentFontFrom(raw.fontFamily);
  const template = documentTemplateFrom(raw.templateStyle);
  const accentOverride =
    HEX.test(accent) && (explicit || accent.toLowerCase() !== LEGACY_DEFAULT_ACCENT);
  const fontOverride = font !== null && (explicit || font !== "sans");
  return {
    accentColor: accentOverride ? accent : brand.accentColor,
    fontFamily: fontOverride ? font! : brand.font,
    templateStyle: explicit && template ? template : brand.template,
    showLogo: brand.showLogo,
    showTaxNumber: brand.showTaxNumber,
  };
}

/** CSS font stack for a document font. */
export function documentFontStack(font: DocumentFont | undefined): string {
  switch (font) {
    case "serif":
      return "Georgia, 'Times New Roman', serif";
    case "classic":
      return "'Trebuchet MS', 'Helvetica Neue', sans-serif";
    case "mono":
      return "'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace";
    default:
      return "var(--font-sans, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif)";
  }
}

/**
 * Each tax's registration number by tax name, from the user's tax records, for printing beside the
 * tax on documents ("GST (5% #123456789)"), as FreshBooks does. Empty when Settings → Tax → Show
 * Tax Number on Invoices is off.
 */
export function taxRegistrationNumbers(
  taxes: ReadonlyArray<{ name?: string | null; number?: string | null }>,
  show: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!show) return out;
  for (const t of taxes) {
    const name = t.name?.trim();
    const number = t.number?.trim();
    if (name && number && !out[name]) out[name] = number;
  }
  return out;
}

/** A tax's label on a document: name, then its percent and registration number in brackets. */
export function taxLabel(name: string, percent?: number | null, number?: string | null): string {
  const inner = [percent ? `${percent}%` : "", number ? `#${number}` : ""]
    .filter(Boolean)
    .join(" ");
  return inner ? `${name} (${inner})` : name;
}
