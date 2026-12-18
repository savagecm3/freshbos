/**
 * Images for the hand-written PDF builder (pdf-service.ts): the business logo.
 *
 * JPEG is embedded as is (DCTDecode). PNG is decoded here and re-compressed as 8-bit RGB
 * (FlateDecode); transparency is flattened onto white, the colour of the page. GIF, WebP and
 * interlaced PNGs aren't supported: the document then has no logo (the HTML views still show it).
 *
 * Decoding is async because it uses the platform's DecompressionStream / CompressionStream, which
 * exist both in Workers and in Node, so no zlib dependency is needed.
 */

export type PdfImage = {
  width: number;
  height: number;
  /** PDF colour space: /DeviceRGB, /DeviceGray or /DeviceCMYK. */
  colorSpace: "/DeviceRGB" | "/DeviceGray" | "/DeviceCMYK";
  filter: "/DCTDecode" | "/FlateDecode";
  /** Extra image dictionary entries (e.g. the inverted /Decode of Adobe CMYK JPEGs). */
  extra?: string;
  data: Uint8Array;
};

function u16(b: Uint8Array, i: number): number {
  return (b[i] << 8) | b[i + 1];
}
function u32(b: Uint8Array, i: number): number {
  return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
}

/** Width, height and components of a baseline or progressive JPEG, or null. */
export function parseJpeg(bytes: Uint8Array): PdfImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let adobe = false;
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = u16(bytes, i + 2);
    if (marker === 0xee && len >= 7) {
      // APP14 "Adobe": CMYK data is stored inverted.
      adobe = String.fromCharCode(...bytes.subarray(i + 4, i + 9)) === "Adobe";
    }
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = u16(bytes, i + 5);
      const width = u16(bytes, i + 7);
      const comps = bytes[i + 9];
      if (!width || !height) return null;
      const colorSpace =
        comps === 1
          ? "/DeviceGray"
          : comps === 4
            ? "/DeviceCMYK"
            : comps === 3
              ? "/DeviceRGB"
              : null;
      if (!colorSpace) return null;
      return {
        width,
        height,
        colorSpace,
        filter: "/DCTDecode",
        extra: comps === 4 && adobe ? "/Decode [1 0 1 0 1 0 1 0]" : undefined,
        data: bytes,
      };
    }
    i += 2 + len;
  }
  return null;
}

async function pipe(
  bytes: Uint8Array,
  stream: TransformStream<Uint8Array, Uint8Array>,
): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

const inflate = (b: Uint8Array) =>
  pipe(b, new DecompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>);
const deflate = (b: Uint8Array) =>
  pipe(b, new CompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>);

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Largest PNG we decode (pixels): bigger logos are skipped rather than slowing every PDF down. */
const MAX_PNG_PIXELS = 4_000_000;

/** Decodes a non-interlaced PNG to 8-bit RGB flattened on white, or null when unsupported. */
export async function parsePng(bytes: Uint8Array): Promise<PdfImage | null> {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33 || SIG.some((v, i) => bytes[i] !== v)) return null;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let i = 8;
  while (i + 8 <= bytes.length) {
    const len = u32(bytes, i);
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    const data = bytes.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      width = u32(data, 0);
      height = u32(data, 4);
      depth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") palette = data;
    else if (type === "tRNS") trns = data;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    i += 12 + len;
  }
  if (!width || !height || interlace !== 0 || idat.length === 0) return null;
  if (width * height > MAX_PNG_PIXELS) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType as 0 | 2 | 3 | 4 | 6];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) return null;
  if (colorType === 3 && !palette) return null;

  const total = idat.reduce((n, c) => n + c.length, 0);
  const compressed = new Uint8Array(total);
  let off = 0;
  for (const c of idat) {
    compressed.set(c, off);
    off += c.length;
  }
  let raw: Uint8Array;
  try {
    raw = await inflate(compressed);
  } catch {
    return null;
  }

  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3); // bytes per complete pixel, for filtering
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  if (raw.length < height * (stride + 1)) return null;

  // Undo the per-scanline filters.
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const cur = raw[src + x];
      const a = x >= bpp ? pixels[dst + x - bpp] : 0;
      const b = y > 0 ? pixels[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[dst - stride + x - bpp] : 0;
      let v: number;
      switch (filter) {
        case 0:
          v = cur;
          break;
        case 1:
          v = cur + a;
          break;
        case 2:
          v = cur + b;
          break;
        case 3:
          v = cur + ((a + b) >> 1);
          break;
        case 4:
          v = cur + paeth(a, b, c);
          break;
        default:
          return null;
      }
      pixels[dst + x] = v & 0xff;
    }
  }

  // Sample `n` (0-based) of row `y`, scaled to 0..255.
  const maxVal = (1 << Math.min(depth, 8)) - 1;
  const sample = (y: number, n: number): number => {
    const row = y * stride;
    if (depth === 8) return pixels[row + n];
    if (depth === 16) return pixels[row + n * 2];
    const bit = n * depth;
    const byte = pixels[row + (bit >> 3)];
    const shift = 8 - depth - (bit & 7);
    const v = (byte >> shift) & maxVal;
    return colorType === 3 ? v : Math.round((v * 255) / maxVal);
  };
  // Raw (unscaled) value, for tRNS comparisons on grey / RGB images.
  const rawSample = (y: number, n: number): number => {
    const row = y * stride;
    if (depth === 16) return u16(pixels, row + n * 2);
    if (depth === 8) return pixels[row + n];
    const bit = n * depth;
    return (pixels[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & maxVal;
  };

  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r: number, g: number, b: number;
      let alpha = 255;
      if (colorType === 3) {
        const idx = sample(y, x);
        r = palette![idx * 3] ?? 0;
        g = palette![idx * 3 + 1] ?? 0;
        b = palette![idx * 3 + 2] ?? 0;
        if (trns && idx < trns.length) alpha = trns[idx];
      } else if (colorType === 0 || colorType === 4) {
        r = g = b = sample(y, x * channels);
        if (colorType === 4) alpha = sample(y, x * channels + 1);
        else if (trns && trns.length >= 2 && rawSample(y, x) === u16(trns, 0)) alpha = 0;
      } else {
        r = sample(y, x * channels);
        g = sample(y, x * channels + 1);
        b = sample(y, x * channels + 2);
        if (colorType === 6) alpha = sample(y, x * channels + 3);
        else if (
          trns &&
          trns.length >= 6 &&
          rawSample(y, x * 3) === u16(trns, 0) &&
          rawSample(y, x * 3 + 1) === u16(trns, 2) &&
          rawSample(y, x * 3 + 2) === u16(trns, 4)
        ) {
          alpha = 0;
        }
      }
      // Flatten onto the white page.
      const o = (y * width + x) * 3;
      const inv = 255 - alpha;
      rgb[o] = Math.round((r * alpha + 255 * inv) / 255);
      rgb[o + 1] = Math.round((g * alpha + 255 * inv) / 255);
      rgb[o + 2] = Math.round((b * alpha + 255 * inv) / 255);
    }
  }

  return {
    width,
    height,
    colorSpace: "/DeviceRGB",
    filter: "/FlateDecode",
    data: await deflate(rgb),
  };
}

/** A PNG or JPEG logo ready for the PDF, or null for other formats or unreadable files. */
export async function pdfImageFrom(bytes: Uint8Array): Promise<PdfImage | null> {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpeg(bytes);
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return await parsePng(bytes);
  } catch {
    return null;
  }
  return null;
}
