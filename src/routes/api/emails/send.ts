import { createFileRoute } from "@tanstack/react-router";
import { SendEmailBody } from "../../../server/ops/domain-activity";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/emails/send: sends an email (503 when email is not configured; nothing is recorded then). */
export const Route = createFileRoute("/api/emails/send")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "emails.send", await readJson(request, SendEmailBody)),
    }),
  },
});
