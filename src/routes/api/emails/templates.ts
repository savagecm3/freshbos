import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/emails/templates: the email defaults from Settings → Email, for the send dialog. */
export const Route = createFileRoute("/api/emails/templates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "emails.templates"),
    }),
  },
});
