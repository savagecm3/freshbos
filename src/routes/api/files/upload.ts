import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/files/upload: multipart (`file`) or JSON base64. Max 10 MB; the type is sniffed from the bytes. */
export const Route = createFileRoute("/api/files/upload")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => callDb(request, "files.upload", await readUpload(request)),
    }),
  },
});
