import { createFileRoute } from "@tanstack/react-router";
import { TestInput } from "../../../../server/ops/domain-ai";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/expenses/ai/test { sampleSize? }: accuracy against expenses you already categorized. */
export const Route = createFileRoute("/api/expenses/ai/test")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "expenses.ai.test", await readJson(request, TestInput)),
    }),
  },
});
