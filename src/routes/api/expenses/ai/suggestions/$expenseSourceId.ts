import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

const Body = z.object({
  action: z.enum(["accept", "reject"]),
  categorySourceId: z.string().trim().min(1).max(300).nullable().optional(),
});

/** POST /api/expenses/ai/suggestions/:expenseSourceId { action: "accept" | "reject", categorySourceId? } */
export const Route = createFileRoute("/api/expenses/ai/suggestions/$expenseSourceId")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "expenses.ai.decide", {
          expenseSourceId: params.expenseSourceId,
          ...(await readJson(request, Body)),
        }),
    }),
  },
});
