import { createFileRoute } from "@tanstack/react-router";
import { SuggestionsInput } from "../../../../server/ops/domain-ai";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/expenses/ai/suggestions?status=review|applied|...: AI results, newest expense first. */
export const Route = createFileRoute("/api/expenses/ai/suggestions")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const parsed = SuggestionsInput.safeParse({
          status: new URL(request.url).searchParams.get("status") ?? undefined,
        });
        return callDb(request, "expenses.ai.suggestions", parsed.success ? parsed.data : {});
      },
    }),
  },
});
