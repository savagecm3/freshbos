import { createFileRoute } from "@tanstack/react-router";
import { SubscribeInput } from "../../../server/ops/push";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / POST /api/auth/push: the signed-in user's push notification devices (Your account). */
export const Route = createFileRoute("/api/auth/push")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.push.status"),
      POST: async ({ request }) =>
        callDb(request, "auth.push.subscribe", await readJson(request, SubscribeInput)),
    }),
  },
});
