import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const TestInput = z.object({ id: z.string().max(100).nullable().optional() });

/** POST /api/auth/push/test { id? }: send a test push to one device or all of the user's devices. */
export const Route = createFileRoute("/api/auth/push/test")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "auth.push.test", await readJson(request, TestInput)),
    }),
  },
});
