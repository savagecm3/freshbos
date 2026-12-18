import { describe, expect, it } from "vite-plus/test";
import { buildZip, crc32 } from "./zip";

describe("buildZip", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("stores each file with its name, and makes repeated names unique", () => {
    const a = new TextEncoder().encode("%PDF-1 a");
    const b = new TextEncoder().encode("%PDF-1 bb");
    const zip = buildZip([
      { name: "Invoice-1.pdf", bytes: a },
      { name: "Invoice-1.pdf", bytes: b },
    ]);
    const view = new DataView(zip.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // End of central directory: two entries.
    const end = zip.length - 22;
    expect(view.getUint32(end, true)).toBe(0x06054b50);
    expect(view.getUint16(end + 8, true)).toBe(2);
    const text = new TextDecoder().decode(zip);
    expect(text).toContain("Invoice-1.pdf");
    expect(text).toContain("Invoice-1 (2).pdf");
    expect(text).toContain("%PDF-1 bb");
    // The first local header records the first file's size and CRC.
    expect(view.getUint32(18, true)).toBe(a.length);
    expect(view.getUint32(14, true)).toBe(crc32(a));
  });
});
