/**
 * AI categorization (/api/expenses/ai/*): status, on-demand runs, the accuracy test and the review
 * list. The work itself lives in src/server/ai.
 */
import { z } from "zod";
import {
  acceptSuggestion,
  aiConfigProblem,
  categorizeExpenses,
  clearFailedSuggestions,
  countPendingExpenses,
  lastAiError,
  listSuggestions,
  rejectSuggestion,
  resolveAiConfig,
  suggestionCounts,
  testAiCategorizer,
} from "../ai/categorize";
import { AI_PROVIDERS, hasAiBinding } from "../ai/decider";
import { requireAllExpenses } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

function deps(ctx: OpContext) {
  return { db: ctx.db, sqlite: ctx.sqlite };
}

/** Provider errors become 502 (the provider failed) or 400 (fix your settings). */
function asOpError(err: unknown): OpError {
  let message = err instanceof Error ? err.message : String(err);
  if (/needs to be run remotely/i.test(message)) {
    message =
      "Workers AI isn't available in local development. Run `pnpm exec cf auth login`, then restart `pnpm run dev` with FRESHBOS_REMOTE_BINDINGS=1, or choose a provider that uses an API key.";
    return new OpError(400, message);
  }
  return new OpError(
    /Settings → AI|no AI binding|no expense categories|Categorize a few/i.test(message) ? 400 : 502,
    message,
  );
}

/** GET /api/expenses/ai/status */
export const status = defineOp({
  access: "session",
  run: (ctx) => {
    const cfg = resolveAiConfig(ctx.db);
    return {
      enabled: Boolean(cfg),
      provider: cfg?.provider ?? null,
      model: cfg?.model ?? null,
      threshold: cfg?.threshold ?? 0.85,
      auto: cfg?.auto ?? false,
      problem: aiConfigProblem(cfg),
      pending: countPendingExpenses(deps(ctx)),
      counts: suggestionCounts(ctx.sqlite),
      lastError: lastAiError(ctx.sqlite),
      providers: Object.values(AI_PROVIDERS),
      workersAiAvailable: hasAiBinding(),
    };
  },
});

export const RunInput = z.object({
  dryRun: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  /** Try expenses whose last attempt failed again (after fixing a key, say). */
  retryFailed: z.boolean().optional(),
});

/** POST /api/expenses/ai/run: categorize uncategorized expenses now. */
export const run = defineOp({
  access: "session",
  input: RunInput,
  run: async (ctx, body) => {
    requireAllExpenses(ctx);
    if (body.retryFailed && !body.dryRun) clearFailedSuggestions(ctx.sqlite);
    try {
      const result = await categorizeExpenses(deps(ctx), {
        dryRun: body.dryRun,
        limit: body.limit ?? 50,
      });
      if (!body.dryRun) {
        ctx.services.recordEvent("ai.categorize", "ai-categorizer", {
          provider: resolveAiConfig(ctx.db)?.provider ?? null,
          decided: result.decisions.length,
          applied: result.decisions.filter((d) => d.status === "applied").length,
          suggested: result.decisions.filter((d) => d.status === "suggested").length,
          failed: result.decisions.filter((d) => d.status === "failed").length,
          manual: true,
        });
      }
      return { dryRun: Boolean(body.dryRun), ...result };
    } catch (err) {
      throw asOpError(err);
    }
  },
});

export const TestInput = z.object({ sampleSize: z.number().int().min(1).max(50).optional() });

/** POST /api/expenses/ai/test: accuracy against expenses the owner already categorized. Writes nothing. */
export const test = defineOp({
  access: "session",
  input: TestInput,
  run: async (ctx, body) => {
    requireAllExpenses(ctx);
    try {
      return await testAiCategorizer(deps(ctx), body.sampleSize ?? 20);
    } catch (err) {
      throw asOpError(err);
    }
  },
});

export const SuggestionsInput = z.object({
  status: z
    .enum(["review", "applied", "suggested", "accepted", "rejected", "none", "failed"])
    .optional(),
});

/** GET /api/expenses/ai/suggestions?status=review */
export const suggestions = defineOp({
  access: "session",
  input: SuggestionsInput,
  run: (ctx, body) => {
    requireAllExpenses(ctx);
    return { items: listSuggestions(ctx.sqlite, body.status ?? "review") };
  },
});

export const DecideInput = z.object({
  expenseSourceId: z.string().trim().min(1).max(300),
  action: z.enum(["accept", "reject"]),
  /** Accept with a different category than the model suggested. */
  categorySourceId: z.string().trim().min(1).max(300).nullable().optional(),
});

/** POST /api/expenses/ai/suggestions/:expenseSourceId { action, categorySourceId? } */
export const decideSuggestion = defineOp({
  access: "session",
  input: DecideInput,
  run: (ctx, body) => {
    requireAllExpenses(ctx);
    const ok =
      body.action === "accept"
        ? acceptSuggestion(deps(ctx), body.expenseSourceId, body.categorySourceId)
        : rejectSuggestion(deps(ctx), body.expenseSourceId);
    if (!ok) throw new OpError(404, "Suggestion not found");
    return { ok: true };
  },
});
