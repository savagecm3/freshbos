import type { SqliteDatabase } from "../../db/client";
import type { FileStorage } from "../file-storage";
import { createR2FileStorage } from "./r2-file-storage";

/** Durable Object SQLite values are capped at 2 MB: files are stored in 1 MB chunks. */
const CHUNK_BYTES = 1_000_000;

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array();
}

/**
 * Files stored in the database itself (table file_blobs). Used when the Worker has no FILES R2
 * bucket, so Freshbos runs on Cloudflare without R2 (which needs a card on file even on the free
 * tier). Receipts and logos are small; the free plan's Durable Object storage holds plenty.
 */
export function createSqliteFileStorage(sqlite: SqliteDatabase): FileStorage {
  return {
    async put(key, bytes, contentType) {
      if (!key || key.includes("..") || key.startsWith("/")) throw new Error("Invalid storage key");
      sqlite.prepare("DELETE FROM file_blobs WHERE key = ?").run(key);
      const insert = sqlite.prepare(
        "INSERT INTO file_blobs (key, chunk, data, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const now = new Date().toISOString();
      const chunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_BYTES));
      for (let i = 0; i < chunks; i++) {
        insert.run(
          key,
          i,
          bytes.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES),
          contentType,
          bytes.byteLength,
          now,
        );
      }
    },
    async get(key) {
      if (!key) return null;
      const rows = sqlite
        .prepare("SELECT data FROM file_blobs WHERE key = ? ORDER BY chunk")
        .all(key) as Array<{ data: unknown }>;
      if (!rows.length) return null;
      const parts = rows.map((r) => toBytes(r.data));
      const size = parts.reduce((n, p) => n + p.byteLength, 0);
      const body = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) {
        body.set(p, offset);
        offset += p.byteLength;
      }
      return { body, size };
    },
    async delete(key) {
      if (key) sqlite.prepare("DELETE FROM file_blobs WHERE key = ?").run(key);
    },
  };
}

/**
 * The app's file storage: the FILES R2 bucket when it's bound, otherwise the database. Reads try
 * R2 first and then the database, so files saved before R2 was added keep working.
 */
export function createFileStorage(
  bucket: R2Bucket | undefined,
  sqlite: SqliteDatabase,
): FileStorage {
  const database = createSqliteFileStorage(sqlite);
  if (!bucket) return database;
  const r2 = createR2FileStorage(bucket);
  return {
    put: (key, bytes, contentType) => r2.put(key, bytes, contentType),
    async get(key) {
      return (await r2.get(key)) ?? (await database.get(key));
    },
    async delete(key) {
      await r2.delete?.(key);
      await database.delete?.(key);
    },
  };
}
