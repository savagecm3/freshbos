import { createFileRoute } from "@tanstack/react-router";
import { RunInput } from "../../../../server/ops/domain-ai";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/expenses/ai/run { dryRun?, limit?, retryFailed? }: categorize uncategorized expenses now. */
export const Route = createFileRoute("/api/expenses/ai/run")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "expenses.ai.run", await readJson(request, RunInput)),
    }),
  },
});
