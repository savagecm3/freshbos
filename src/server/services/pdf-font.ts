/**
 * The embedded font of the binary PDF: Noto Sans (SIL Open Font License 1.1, see pdf-fonts/OFL.txt),
 * for documents the 14 standard PDF fonts can't draw, such as Greek, Russian, Croatian or Romanian
 * ones. It covers Latin with Latin Extended, Greek, Cyrillic, punctuation and currency signs.
 *
 * The font ships in the Worker as base64 (pdf-fonts/noto-sans.ts, about 140 KB a weight) and is only
 * decoded the first time a document needs it. Each PDF embeds a subset: the glyphs it doesn't use are
 * emptied, so a one-page invoice carries a few KB of font rather than the whole file. Text is written as
 * glyph ids (Identity-H) with a ToUnicode map, so it can be searched, copied and extracted.
 */
import { NOTO_SANS_BOLD, NOTO_SANS_REGULAR } from "./pdf-fonts/noto-sans";

export type TrueTypeFont = {
  name: string;
  bytes: Uint8Array;
  tables: Map<string, { offset: number; length: number }>;
  unitsPerEm: number;
  bbox: [number, number, number, number];
  ascent: number;
  descent: number;
  capHeight: number;
  italicAngle: number;
  numGlyphs: number;
  advances: Uint16Array;
  cmap: Map<number, number>;
  loca: Uint32Array;
};

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function i16(b: Uint8Array, o: number): number {
  const v = u16(b, o);
  return v & 0x8000 ? v - 0x10000 : v;
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

/** Reads the tables a PDF needs from a TrueType (glyf) font. */
export function parseTrueType(bytes: Uint8Array, name: string): TrueTypeFont {
  const tables = new Map<string, { offset: number; length: number }>();
  const numTables = u16(bytes, 4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = String.fromCharCode(...bytes.subarray(rec, rec + 4));
    tables.set(tag, { offset: u32(bytes, rec + 8), length: u32(bytes, rec + 12) });
  }
  const table = (tag: string) => {
    const t = tables.get(tag);
    if (!t) throw new Error(`Font ${name} has no ${tag} table`);
    return t.offset;
  };
  const head = table("head");
  const unitsPerEm = u16(bytes, head + 18);
  const bbox: [number, number, number, number] = [
    i16(bytes, head + 36),
    i16(bytes, head + 38),
    i16(bytes, head + 40),
    i16(bytes, head + 42),
  ];
  const longLoca = i16(bytes, head + 50) === 1;
  const hhea = table("hhea");
  const numberOfHMetrics = u16(bytes, hhea + 34);
  const numGlyphs = u16(bytes, table("maxp") + 4);

  const hmtx = table("hmtx");
  const advances = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) {
    advances[g] = u16(bytes, hmtx + Math.min(g, numberOfHMetrics - 1) * 4);
  }

  const locaOff = table("loca");
  const loca = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) {
    loca[g] = longLoca ? u32(bytes, locaOff + g * 4) : u16(bytes, locaOff + g * 2) * 2;
  }

  const os2 = tables.get("OS/2");
  const post = tables.get("post");
  return {
    name,
    bytes,
    tables,
    unitsPerEm,
    bbox,
    ascent: i16(bytes, hhea + 4),
    descent: i16(bytes, hhea + 6),
    capHeight: os2 && os2.length >= 90 ? i16(bytes, os2.offset + 88) : bbox[3],
    italicAngle: post ? i16(bytes, post.offset + 4) : 0,
    numGlyphs,
    advances,
    // A subset embedded in a PDF has no cmap: the PDF addresses its glyphs by id.
    cmap: tables.has("cmap") ? parseCmap(bytes, table("cmap")) : new Map(),
    loca,
  };
}

/** Unicode → glyph id, from the font's Windows Unicode subtable (format 12, or format 4). */
function parseCmap(b: Uint8Array, cmap: number): Map<number, number> {
  const map = new Map<number, number>();
  const count = u16(b, cmap + 2);
  let format4 = -1;
  let format12 = -1;
  for (let i = 0; i < count; i++) {
    const rec = cmap + 4 + i * 8;
    const platform = u16(b, rec);
    const encoding = u16(b, rec + 2);
    const sub = cmap + u32(b, rec + 4);
    const format = u16(b, sub);
    if (format === 12 && (platform === 3 || platform === 0)) format12 = sub;
    if (format === 4 && ((platform === 3 && encoding === 1) || platform === 0)) format4 = sub;
  }
  if (format12 >= 0) {
    const groups = u32(b, format12 + 12);
    for (let i = 0; i < groups; i++) {
      const g = format12 + 16 + i * 12;
      const start = u32(b, g);
      const end = u32(b, g + 4);
      const glyph = u32(b, g + 8);
      for (let c = start; c <= end; c++) map.set(c, glyph + (c - start));
    }
    return map;
  }
  if (format4 < 0) return map;
  const segX2 = u16(b, format4 + 6);
  const ends = format4 + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const rangeOffsets = deltas + segX2;
  for (let s = 0; s < segX2; s += 2) {
    const end = u16(b, ends + s);
    const start = u16(b, starts + s);
    const delta = u16(b, deltas + s);
    const rangeOffset = u16(b, rangeOffsets + s);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let glyph: number;
      if (rangeOffset === 0) glyph = (c + delta) & 0xffff;
      else {
        const at = rangeOffsets + s + rangeOffset + (c - start) * 2;
        glyph = u16(b, at);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) map.set(c, glyph);
    }
  }
  return map;
}

/**
 * Where each component glyph id sits in a composite glyph's data (byte offsets from the glyph's start),
 * or [] for a simple glyph.
 */
function componentOffsets(font: TrueTypeFont, gid: number): number[] {
  const glyf = font.tables.get("glyf")!.offset;
  const start = glyf + font.loca[gid];
  if (font.loca[gid + 1] === font.loca[gid]) return [];
  const b = font.bytes;
  if (i16(b, start) >= 0) return [];
  let p = start + 10;
  const out: number[] = [];
  for (;;) {
    const flags = u16(b, p);
    out.push(p + 2 - start);
    p += 4 + (flags & 0x0001 ? 4 : 2);
    if (flags & 0x0008) p += 2;
    else if (flags & 0x0040) p += 4;
    else if (flags & 0x0080) p += 8;
    if (!(flags & 0x0020)) break;
  }
  return out;
}

function checksum(data: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const word =
      ((data[i] << 24) |
        ((data[i + 1] ?? 0) << 16) |
        ((data[i + 2] ?? 0) << 8) |
        (data[i + 3] ?? 0)) >>>
      0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/**
 * A font of just the glyphs in `order` (glyph `order[i]` of the full font becomes glyph i; order[0]
 * should be 0, .notdef), followed by any glyphs composite glyphs are built from. Keeps only the tables
 * a PDF reader uses for an embedded TrueType font.
 */
export function subsetTrueType(font: TrueTypeFont, order: readonly number[]): Uint8Array {
  const b = font.bytes;
  const glyfOff = font.tables.get("glyf")!.offset;
  const glyphs = [...order];
  const newId = new Map<number, number>(glyphs.map((g, i) => [g, i]));
  for (let i = 0; i < glyphs.length; i++) {
    for (const at of componentOffsets(font, glyphs[i])) {
      const component = u16(b, glyfOff + font.loca[glyphs[i]] + at);
      if (!newId.has(component)) newId.set(component, glyphs.push(component) - 1);
    }
  }

  const count = glyphs.length;
  const parts: Uint8Array[] = [];
  const loca = new Uint8Array((count + 1) * 4);
  const locaView = new DataView(loca.buffer);
  const hmtx = new Uint8Array(count * 4);
  const hmtxView = new DataView(hmtx.buffer);
  const hmtxOff = font.tables.get("hmtx")!.offset;
  const numberOfHMetrics = u16(b, font.tables.get("hhea")!.offset + 34);
  let size = 0;
  glyphs.forEach((g, i) => {
    locaView.setUint32(i * 4, size);
    hmtxView.setUint16(i * 4, font.advances[g]);
    const lsbAt =
      g < numberOfHMetrics
        ? hmtxOff + g * 4 + 2
        : hmtxOff + numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2;
    hmtxView.setInt16(i * 4 + 2, i16(b, lsbAt));
    const data = b.slice(glyfOff + font.loca[g], glyfOff + font.loca[g + 1]);
    for (const at of componentOffsets(font, g)) {
      const component = newId.get(u16(data, at))!;
      data[at] = component >> 8;
      data[at + 1] = component & 0xff;
    }
    parts.push(data);
    size += data.length;
    if (size % 4) {
      const pad = 4 - (size % 4);
      parts.push(new Uint8Array(pad));
      size += pad;
    }
  });
  locaView.setUint32(count * 4, size);
  const glyf = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    glyf.set(part, at);
    at += part.length;
  }

  const copy = (tag: string) => {
    const t = font.tables.get(tag);
    return t ? b.slice(t.offset, t.offset + t.length) : null;
  };
  const head = copy("head")!;
  head.set([0, 0, 0, 0], 8); // checksumAdjustment, set below
  head.set([0, 1], 50); // long loca offsets
  const hhea = copy("hhea")!;
  hhea.set([count >> 8, count & 0xff], 34); // numberOfHMetrics
  const maxp = copy("maxp")!;
  maxp.set([count >> 8, count & 0xff], 4); // numGlyphs
  const built: Record<string, Uint8Array> = { glyf, head, hhea, hmtx, loca, maxp };
  const tables: Array<[string, Uint8Array]> = [];
  for (const tag of ["cvt ", "fpgm", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "prep"]) {
    const data = built[tag] ?? copy(tag);
    if (data) tables.push([tag, data]);
  }

  const headerSize = 12 + tables.length * 16;
  let total = headerSize;
  for (const [, data] of tables) total += Math.ceil(data.length / 4) * 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tables.length);
  let pow = 1;
  let log = 0;
  while (pow * 2 <= tables.length) {
    pow *= 2;
    log++;
  }
  view.setUint16(6, pow * 16);
  view.setUint16(8, log);
  view.setUint16(10, tables.length * 16 - pow * 16);
  let offset = headerSize;
  let headAt = 0;
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[rec + c] = tag.charCodeAt(c);
    view.setUint32(rec + 4, checksum(data));
    view.setUint32(rec + 8, offset);
    view.setUint32(rec + 12, data.length);
    out.set(data, offset);
    if (tag === "head") headAt = offset;
    offset += Math.ceil(data.length / 4) * 4;
  });
  view.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function decodeBase64(base64: string): Uint8Array {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let regular: TrueTypeFont | null = null;
let bold: TrueTypeFont | null = null;

/** Noto Sans Regular or Bold, decoded on first use. */
export function embeddedFont(isBold: boolean): TrueTypeFont {
  if (isBold) return (bold ??= parseTrueType(decodeBase64(NOTO_SANS_BOLD), "NotoSans-Bold"));
  return (regular ??= parseTrueType(decodeBase64(NOTO_SANS_REGULAR), "NotoSans-Regular"));
}

/** True when the embedded font has a glyph for every character of `text`. */
export function embeddedFontCanDraw(text: string): boolean {
  const font = embeddedFont(false);
  for (const ch of text) if (!font.cmap.has(ch.codePointAt(0) ?? 0)) return false;
  return true;
}

/** Advance width of one character in 1/1000 em, or null when the font has no glyph for it. */
export function embeddedGlyphWidth(ch: string, isBold: boolean): number | null {
  const font = embeddedFont(isBold);
  const gid = font.cmap.get(ch.codePointAt(0) ?? 0);
  if (gid === undefined) return null;
  return Math.round((font.advances[gid] * 1000) / font.unitsPerEm);
}

/**
 * Collects the glyphs a document uses and writes the PDF font objects for them. Each glyph gets the
 * next character id (CID) the first time it is drawn, and the embedded subset font numbers its glyphs
 * the same way, so the font file holds only those glyphs.
 */
export class EmbeddedFontUse {
  /** Glyph id in the full font, by CID (CID 0 is .notdef). */
  private readonly order: number[] = [0];
  private readonly cids = new Map<number, number>();
  /** The text each CID stands for (for the ToUnicode map). */
  private readonly unicode: string[] = [""];
  constructor(readonly font: TrueTypeFont) {}

  /** `text` as a PDF hex string of CIDs. Characters without a glyph are left out. */
  encode(text: string): string {
    let hex = "";
    for (const ch of text) {
      const cp = ch === "\n" || ch === "\r" || ch === "\t" ? 0x20 : (ch.codePointAt(0) ?? 0);
      const gid = this.font.cmap.get(cp);
      if (gid === undefined) continue;
      let cid = this.cids.get(gid);
      if (cid === undefined) {
        cid = this.order.push(gid) - 1;
        this.cids.set(gid, cid);
        this.unicode.push(String.fromCodePoint(cp));
      }
      hex += cid.toString(16).padStart(4, "0");
    }
    return `<${hex}>`;
  }

  /**
   * The PDF objects of this font: the Type0 font the page resources point at, and the objects it
   * refers to (CIDFontType2, descriptor, FontFile2, ToUnicode), which are numbered from `firstId`.
   */
  objects(firstId: number): { type0: string; rest: string[] } {
    const f = this.font;
    const scale = (v: number) => Math.round((v * 1000) / f.unitsPerEm);
    const tag = subsetTag(this.order, f.name);
    const baseFont = `${tag}+${f.name}`;
    const file = subsetTrueType(f, this.order);
    let fileBin = "";
    for (let off = 0; off < file.length; off += 0x8000) {
      fileBin += String.fromCharCode(...file.subarray(off, off + 0x8000));
    }
    const widths = `1 [${this.order
      .slice(1)
      .map((g) => scale(f.advances[g]))
      .join(" ")}]`;
    const hex = (n: number) => n.toString(16).padStart(4, "0").toUpperCase();
    // ToUnicode targets are UTF-16BE: a JS string's code units as they are.
    const utf16 = (s: string) => {
      let out = "";
      for (let i = 0; i < s.length; i++) out += hex(s.charCodeAt(i));
      return out;
    };
    const bfchars: string[] = [];
    for (let first = 1; first < this.order.length; first += 100) {
      const cids = Array.from(
        { length: Math.min(100, this.order.length - first) },
        (_, i) => first + i,
      );
      bfchars.push(
        `${cids.length} beginbfchar\n${cids.map((c) => `<${hex(c)}> <${utf16(this.unicode[c])}>`).join("\n")}\nendbfchar`,
      );
    }
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange",
      ...bfchars,
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n");
    const [cid, descriptor, fontFile, toUnicode] = [0, 1, 2, 3].map((i) => firstId + i);
    const bold = /Bold/.test(f.name);
    return {
      type0: `<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont} /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${toUnicode} 0 R >>`,
      rest: [
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${baseFont} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /CIDToGIDMap /Identity /DW ${scale(f.advances[0])} /W [${widths}] >>`,
        `<< /Type /FontDescriptor /FontName /${baseFont} /Flags 32 /FontBBox [${f.bbox.map(scale).join(" ")}] /ItalicAngle ${f.italicAngle} /Ascent ${scale(f.ascent)} /Descent ${scale(f.descent)} /CapHeight ${scale(f.capHeight)} /StemV ${bold ? 140 : 80} /FontFile2 ${fontFile} 0 R >>`,
        `<< /Length ${file.length} /Length1 ${file.length} >>\nstream\n${fileBin}\nendstream`,
        `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
      ],
    };
  }
}

/** The six capital letters PDF subset fonts are prefixed with, from the glyphs used. */
function subsetTag(gids: number[], name: string): string {
  let h = 2166136261;
  for (const v of gids) h = Math.imul(h ^ v, 16777619) >>> 0;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619) >>> 0;
  let tag = "";
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + (h % 26));
    h = Math.floor(h / 26);
  }
  return tag;
}
