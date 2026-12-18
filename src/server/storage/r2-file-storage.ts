import type { FileStorage } from "../file-storage";

/**
 * File storage on the R2 bucket bound as `FILES`. Keys always come from the database, never from a
 * URL. Objects are stored with the media type that was sniffed at upload; route handlers serve them
 * with `fileResponseHeaders()` (attachment unless inline-safe, nosniff, sandbox CSP), so the R2
 * metadata is never trusted for that.
 */
export function createR2FileStorage(bucket: R2Bucket | undefined): FileStorage {
  const requireBucket = (): R2Bucket => {
    if (!bucket)
      throw new Error(
        "File storage is not configured: add the FILES R2 bucket binding in cloudflare.config.ts.",
      );
    return bucket;
  };
  return {
    async put(key, bytes, contentType) {
      if (!key || key.includes("..") || key.startsWith("/")) throw new Error("Invalid storage key");
      await requireBucket().put(key, bytes, {
        httpMetadata: { contentType, cacheControl: "private, max-age=300" },
      });
    },
    async get(key) {
      if (!bucket || !key) return null;
      const obj = await bucket.get(key);
      return obj ? { body: obj.body, size: obj.size } : null;
    },
    async delete(key) {
      if (bucket && key) await bucket.delete(key);
    },
  };
}
