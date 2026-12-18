import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { inferMediaType } from "../../../../server/app-helpers";
import { MAX_UPLOAD_BYTES } from "../../../../server/file-storage";
import {
  ApiError,
  apiHandlers,
  callDb,
  jsonResponse,
  requireAdminToken,
} from "../../../../server/rpc";

/**
 * PUT /api/admin/seed-r2/<key>: uploads one file (used by `pnpm run cf:export-seed`). Goes straight
 * to the FILES R2 bucket when it's bound; without R2, the file is stored in the database Durable
 * Object like any upload. Needs the ADMIN_SEED_TOKEN bearer token.
 */
export const Route = createFileRoute("/api/admin/seed-r2/$")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) => {
        requireAdminToken(request);
        const key = decodeURIComponent(params._splat ?? "");
        if (!key || key.includes("..") || key.startsWith("/"))
          throw new ApiError(400, "Invalid key");
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_UPLOAD_BYTES * 5) throw new ApiError(413, "File is too large");
        const contentType = request.headers.get("content-type") || inferMediaType(key);
        const files = (env as { FILES?: R2Bucket }).FILES;
        if (!files)
          return callDb(request, "admin.seedFile", {
            key,
            contentType,
            bytes: new Uint8Array(bytes),
          });
        await files.put(key, bytes, {
          httpMetadata: { contentType, cacheControl: "private, max-age=300" },
        });
        return jsonResponse({ ok: true, key, byteLength: bytes.byteLength, contentType });
      },
    }),
  },
});
