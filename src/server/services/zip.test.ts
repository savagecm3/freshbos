import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { crc32, createZip, readStoredZip } from "./zip";

const enc = new TextEncoder();

function hasUnzip(): boolean {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("zip", () => {
  it("computes CRC-32 like everyone else", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("round-trips stored files with UTF-8 names", () => {
    const files = [
      { name: "Invoice-0001.pdf", data: enc.encode("%PDF-1.4 one") },
      { name: "Facture-é.pdf", data: enc.encode("%PDF-1.4 two") },
      { name: "empty.txt", data: new Uint8Array() },
    ];
    const zip = createZip(files);
    const back = readStoredZip(zip);
    expect(back.map((f) => f.name)).toEqual(files.map((f) => f.name));
    back.forEach((f, i) => expect([...f.data]).toEqual([...files[i].data]));
  });

  it("refuses duplicate names", () => {
    expect(() =>
      createZip([
        { name: "a.pdf", data: new Uint8Array([1]) },
        { name: "a.pdf", data: new Uint8Array([2]) },
      ]),
    ).toThrow(/Duplicate/);
  });

  it.skipIf(!hasUnzip())("is a valid archive for the unzip tool", () => {
    const dir = mkdtempSync(join(tmpdir(), "freshbos-zip-"));
    try {
      const path = join(dir, "test.zip");
      writeFileSync(
        path,
        createZip([
          { name: "one.pdf", data: enc.encode("hello") },
          { name: "two.pdf", data: enc.encode("world") },
        ]),
      );
      const out = execFileSync("unzip", ["-t", path]).toString();
      expect(out).toContain("No errors detected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
