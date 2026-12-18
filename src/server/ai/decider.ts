/**
 * One interface for every decision model: TanStack AI's `decide()` with a provider adapter.
 *
 * Decision models ("System One" models: TypeSafe Jev, Cloudflare Clef, OpenAI Decisions, Google
 * Gemini Decision) don't write text. They answer typed questions (choice / score / yes-no) about a
 * state, with a probability per answer, which is exactly what categorization needs.
 *
 * - `cloudflare` runs through the Worker's `AI` binding: no API key, billed to the Cloudflare
 *   account. Clef is Cloudflare's own decision model; Jev is also hosted there.
 * - The other providers take an API key from Settings → AI and use TanStack AI's own adapters,
 *   loaded on demand so an install that doesn't use them never loads their SDKs.
 */
import { BaseEvaluateAdapter, buildBaseUsage } from "@tanstack/ai";
import type { AnyEvaluateAdapter } from "@tanstack/ai";
import type { EvaluateAdapterResult, EvaluateOptions, WireAnswer } from "@tanstack/ai/adapters";

export type AiProviderId = "cloudflare" | "typesafe" | "openai" | "gemini" | "openrouter";

export type AiProviderInfo = {
  id: AiProviderId;
  label: string;
  needsKey: boolean;
  defaultModel: string;
  /** Suggested model ids (any other id the provider accepts works too). */
  models: string[];
  keyHint?: string;
};

export const AI_PROVIDERS: Record<AiProviderId, AiProviderInfo> = {
  cloudflare: {
    id: "cloudflare",
    label: "Cloudflare Workers AI",
    needsKey: false,
    defaultModel: "@cf/cloudflare/clef",
    models: ["@cf/cloudflare/clef", "@cf/cloudflare/clef-flash", "typesafe/jev-1.14.0"],
  },
  typesafe: {
    id: "typesafe",
    label: "TypeSafe (Jev)",
    needsKey: true,
    defaultModel: "jev-latest",
    models: ["jev-latest"],
    keyHint: "TypeSafe API key",
  },
  openai: {
    id: "openai",
    label: "OpenAI Decisions",
    needsKey: true,
    defaultModel: "gpt-6-luna",
    models: ["gpt-6-luna"],
    keyHint: "OpenAI API key",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini Decision",
    needsKey: true,
    defaultModel: "gemini-decision-1",
    models: ["gemini-decision-1"],
    keyHint: "Gemini API key",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    needsKey: true,
    defaultModel: "~typesafe/jev-latest",
    models: ["~typesafe/jev-latest"],
    keyHint: "OpenRouter API key",
  },
};

export function isAiProviderId(value: unknown): value is AiProviderId {
  return typeof value === "string" && Object.hasOwn(AI_PROVIDERS, value);
}

/** The Worker's `AI` binding, in the shape this module uses. */
export type WorkersAiBinding = {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  /** Markdown Conversion (PDF → text), used by receipt scanning. */
  toMarkdown?(file: { name: string; blob: Blob }): Promise<unknown>;
};

let aiBinding: WorkersAiBinding | null = null;

/** The Durable Object passes `env.AI`; tests pass a fake. */
export function configureAiBinding(binding: WorkersAiBinding | null | undefined): void {
  aiBinding = binding ?? null;
}

export function hasAiBinding(): boolean {
  return aiBinding !== null;
}

/** The configured binding (receipt scanning calls vision models on it directly). */
export function getAiBinding(): WorkersAiBinding | null {
  return aiBinding;
}

/** Cloudflare's own decision models take a `model` selector next to the state. */
const CLEF_SELECTORS: Record<string, string> = {
  "@cf/cloudflare/clef": "clef",
  "@cf/cloudflare/clef-flash": "clef-flash",
  "@cf/cloudflare/clef-omni": "clef-omni",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decision models on the Workers AI binding. Clef answers `{ model, answers, usage }`; third-party
 * models (Jev) answer `{ state: "Completed", result: { model, answers, usage } }`. Both are
 * accepted, and an answer without a `type` gets its question's type.
 */
export class WorkersAiDecisionAdapter extends BaseEvaluateAdapter<string> {
  readonly name = "cloudflare";
  constructor(
    private readonly binding: WorkersAiBinding,
    model: string,
    private readonly gatewayId = "default",
  ) {
    super(undefined, model);
  }

  async evaluate(options: EvaluateOptions): Promise<EvaluateAdapterResult> {
    const selector = CLEF_SELECTORS[options.model];
    // Models hosted by Cloudflare (@cf/...) run directly. Third-party models (typesafe/jev, ...) go
    // through AI Gateway, which bills them to the Cloudflare account.
    const thirdParty = !options.model.startsWith("@cf/");
    const raw = await this.binding.run(
      options.model,
      {
        ...(selector ? { model: selector } : {}),
        state: options.state,
        questions: options.questions,
      },
      thirdParty ? { gateway: { id: this.gatewayId } } : undefined,
    );
    const out = isRecord(raw) && isRecord(raw.result) ? raw.result : raw;
    if (!isRecord(out) || !isRecord(out.answers)) {
      throw new Error(`Workers AI returned no answers for ${options.model}`);
    }
    const answers: Record<string, WireAnswer> = {};
    for (const [id, answer] of Object.entries(out.answers)) {
      if (!isRecord(answer)) continue;
      const type = typeof answer.type === "string" ? answer.type : options.questions[id]?.type;
      answers[id] = { ...answer, type } as WireAnswer;
    }
    const usage = isRecord(out.usage) ? out.usage : {};
    const promptTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
    const completionTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
    return {
      model: typeof out.model === "string" ? out.model : options.model,
      answers,
      usage: buildBaseUsage({
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      }),
    };
  }
}

export type DeciderConfig = { provider: AiProviderId; model: string; apiKey: string | null };

/** Why a config can't be used yet, or null when it can. */
export function deciderConfigProblem(cfg: DeciderConfig): string | null {
  const info = AI_PROVIDERS[cfg.provider];
  if (info.needsKey && !cfg.apiKey)
    return `Add your ${info.keyHint ?? "API key"} in Settings → AI.`;
  if (cfg.provider === "cloudflare" && !aiBinding)
    return "This Worker has no AI binding (add `AI: bindings.ai()` to `env` in cloudflare.config.ts).";
  return null;
}

/** Builds the TanStack AI evaluate adapter for a provider. Throws when the config can't be used. */
export async function createDecider(cfg: DeciderConfig): Promise<AnyEvaluateAdapter> {
  const problem = deciderConfigProblem(cfg);
  if (problem) throw new Error(problem);
  const model = cfg.model || AI_PROVIDERS[cfg.provider].defaultModel;
  const key = cfg.apiKey ?? "";
  switch (cfg.provider) {
    case "cloudflare":
      return new WorkersAiDecisionAdapter(aiBinding!, model);
    case "typesafe": {
      const { createTypesafeDecider } = await import("@tanstack/ai-typesafe");
      return createTypesafeDecider(model, key);
    }
    case "openai": {
      const { createOpenaiDecider } = await import("@tanstack/ai-openai");
      return createOpenaiDecider(model as never, key);
    }
    case "gemini": {
      const { createGeminiDecider } = await import("@tanstack/ai-gemini");
      return createGeminiDecider(model as never, key);
    }
    case "openrouter": {
      const { createOpenRouterDecider } = await import("@tanstack/ai-openrouter");
      return createOpenRouterDecider(model as never, key);
    }
  }
}
