import { describe, expect, it } from "vite-plus/test";
import { createDatabase } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import { createFileStorage, createSqliteFileStorage } from "./sqlite-file-storage";

function db() {
  const database = createDatabase(":memory:");
  migrateDatabase(database.sqlite);
  return database.sqlite;
}

async function bytesOf(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  return body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
}

function pattern(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) % 251;
  return out;
}

describe("files stored in the database (no R2)", () => {
  it(
    "round-trips small and multi-chunk files byte for byte, and deletes them",
    { timeout: 30_000 },
    async () => {
      const storage = createSqliteFileStorage(db());
      const small = pattern(12_345);
      const big = pattern(2_500_000); // three 1 MB chunks
      await storage.put("receipts/a.pdf", small, "application/pdf");
      await storage.put("receipts/b.png", big, "image/png");
      expect(
        Buffer.from(await bytesOf((await storage.get("receipts/a.pdf"))!.body)).equals(
          Buffer.from(small),
        ),
      ).toBe(true);
      const got = (await storage.get("receipts/b.png"))!;
      expect(got.size).toBe(big.byteLength);
      // Buffer.equals: an element-by-element toEqual on 2.5 MB is too slow.
      expect(Buffer.from(await bytesOf(got.body)).equals(Buffer.from(big))).toBe(true);
      await storage.put("receipts/a.pdf", pattern(10), "application/pdf"); // overwrite drops old chunks
      expect((await storage.get("receipts/a.pdf"))!.size).toBe(10);
      await storage.delete!("receipts/b.png");
      expect(await storage.get("receipts/b.png")).toBeNull();
      await expect(storage.put("../escape", small, "application/pdf")).rejects.toThrow(/Invalid/);
    },
  );

  it("with R2 bound, writes go to R2 and older database files are still read", async () => {
    const sqlite = db();
    await createSqliteFileStorage(sqlite).put("old/logo.png", pattern(100), "image/png");
    const objects = new Map<string, Uint8Array>();
    const bucket = {
      async put(key: string, value: ArrayBuffer | Uint8Array) {
        objects.set(key, value instanceof Uint8Array ? value : new Uint8Array(value));
      },
      async get(key: string) {
        const v = objects.get(key);
        return v ? { body: v, size: v.byteLength } : null;
      },
      async delete(key: string) {
        objects.delete(key);
      },
    } as unknown as R2Bucket;
    const storage = createFileStorage(bucket, sqlite);
    await storage.put("new/receipt.pdf", pattern(50), "application/pdf");
    expect(objects.has("new/receipt.pdf")).toBe(true);
    expect((await storage.get("new/receipt.pdf"))!.size).toBe(50);
    expect((await storage.get("old/logo.png"))!.size).toBe(100);
  });
});
