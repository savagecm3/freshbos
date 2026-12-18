import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { expenseCategories, expenses } from "../../db/schema";
import { eq } from "drizzle-orm";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { categorizeTransaction, getExpenseCategorizerStats } from "../services/banking-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp } from "../test-utils";
import {
  acceptSuggestion,
  aiCategorizationPendingAt,
  categorizeExpenses,
  lastAiError,
  listSuggestions,
  rejectSuggestion,
  resolveAiConfig,
  runAiCategorizationStep,
  scrubDescription,
  testAiCategorizer,
} from "./categorize";
import { configureAiBinding } from "./decider";
import type { WorkersAiBinding } from "./decider";

/** Category names the fake model picks for each merchant. Anything else gets "none". */
const KNOWN: Record<string, { category: string; p: number }> = {
  "Acme Hosting": { category: "Software & Subscriptions", p: 0.97 },
  "Globex Air": { category: "Travel", p: 0.93 },
  "Initech Diner": { category: "Meals & Entertainment", p: 0.6 },
};

/**
 * A fake Workers AI binding that speaks the System One API: Clef's unwrapped shape, or the
 * `{ state, result }` shape third-party models use when `wrapped` is set.
 */
function fakeBinding(opts: { wrapped?: boolean; fail?: string } = {}) {
  const calls: Array<{ model: string; inputs: Record<string, any> }> = [];
  const binding: WorkersAiBinding = {
    async run(model, inputs) {
      calls.push({ model, inputs: inputs as Record<string, any> });
      if (opts.fail) throw new Error(opts.fail);
      const criteria = (inputs as any).questions.category.criteria as Record<string, string>;
      const merchant = (inputs as any).state.transaction.merchant as string;
      const want = KNOWN[merchant];
      const key =
        (want && Object.keys(criteria).find((k) => criteria[k] === want.category)) || "none";
      const p = want?.p ?? 0.9;
      const probabilities: Record<string, number> = {};
      const others = Object.keys(criteria).filter((k) => k !== key);
      for (const k of others) probabilities[k] = (1 - p) / others.length;
      probabilities[key] = p;
      const out = {
        model,
        answers: { category: { choice: key, probabilities, confidence: p } },
        usage: { input_tokens: 100, output_tokens: 0 },
      };
      return opts.wrapped ? { state: "Completed", result: out } : out;
    },
  };
  configureAiBinding(binding);
  return calls;
}

function setup(ai: Record<string, unknown> = { provider: "cloudflare" }) {
  const app = createTestApp();
  ensureDefaultExpenseCategories(app.db);
  writeSettingsSection(app.db, "ai", ai);
  const cat = (name: string) =>
    app.db
      .select()
      .from(expenseCategories)
      .all()
      .find((c) => c.category === name)!.sourceId;
  let n = 0;
  const addExpense = (vendor: string, opts: { notes?: string; category?: string } = {}) => {
    n += 1;
    const sourceId = `exp-${n}`;
    app.db
      .insert(expenses)
      .values({
        sourceId,
        vendor,
        notes: opts.notes ?? null,
        amount: "42.00",
        currencyCode: "USD",
        date: `2026-12-${String(n).padStart(2, "0")}`,
        categorySourceId: opts.category ? cat(opts.category) : null,
        rawJson: {},
      })
      .run();
    return sourceId;
  };
  const categoryOf = (sourceId: string) => {
    const row = app.db
      .select()
      .from(expenses)
      .all()
      .find((e) => e.sourceId === sourceId)!;
    return (
      app.db
        .select()
        .from(expenseCategories)
        .all()
        .find((c) => c.sourceId === row.categorySourceId)?.category ?? null
    );
  };
  return { ...app, deps: { db: app.db, sqlite: app.sqlite }, addExpense, categoryOf, cat };
}

afterEach(() => configureAiBinding(null));

describe("AI categorization settings", () => {
  it("is off until a provider is chosen", () => {
    const { db } = setup({});
    expect(resolveAiConfig(db)).toBeNull();
    writeSettingsSection(db, "ai", { provider: "cloudflare" });
    expect(resolveAiConfig(db)).toMatchObject({
      provider: "cloudflare",
      model: "@cf/cloudflare/clef",
      threshold: 0.85,
      auto: false,
    });
  });

  // Was a bug: saving a provider and key started sending every uncategorized expense to it at once.
  it("background categorization is opt-in and turns off when the provider changes", () => {
    const { db, deps, addExpense } = setup({ provider: "openai", apiKey: "sk-test-not-real" });
    addExpense("Acme Hosting");
    expect(resolveAiConfig(db)?.auto).toBe(false);
    expect(aiCategorizationPendingAt(deps)).toBeNull();

    writeSettingsSection(db, "ai", { autoCategorize: true });
    expect(resolveAiConfig(db)?.auto).toBe(true);
    // Saving other settings for the same provider keeps the choice.
    writeSettingsSection(db, "ai", { provider: "openai", autoApplyThreshold: 90 });
    expect(resolveAiConfig(db)?.auto).toBe(true);
    // A different provider is a different recipient: it starts off again.
    writeSettingsSection(db, "ai", { provider: "gemini", apiKey: "test-key-not-real" });
    expect(resolveAiConfig(db)?.auto).toBe(false);
    // Unless the same request opts in explicitly.
    writeSettingsSection(db, "ai", {
      provider: "openrouter",
      apiKey: "test-key-not-real",
      autoCategorize: true,
    });
    expect(resolveAiConfig(db)?.auto).toBe(true);
  });

  it("a settings change clears the previous background error", () => {
    const { services, sqlite } = setup();
    services.recordEvent("ai.categorize.error", "ai-categorizer", {
      provider: "openai",
      message: "401 Incorrect API key",
    });
    expect(lastAiError(sqlite)?.message).toMatch(/401/);
    services.recordEvent("settings.ai.update", "settings-api", { section: "ai" });
    expect(lastAiError(sqlite)).toBeNull();
  });

  it("requires a key for providers that need one", async () => {
    const { deps } = setup({ provider: "openai" });
    await expect(categorizeExpenses(deps)).rejects.toThrow(/OpenAI API key/);
  });

  it("requires the AI binding for Workers AI", async () => {
    const { deps } = setup();
    await expect(categorizeExpenses(deps)).rejects.toThrow(/no AI binding/);
  });
});

describe("categorizing expenses", () => {
  it("applies confident decisions, keeps the rest for review and never asks twice", async () => {
    const calls = fakeBinding();
    const { deps, addExpense, categoryOf, sqlite } = setup();
    const hosting = addExpense("Acme Hosting");
    const flight = addExpense("Globex Air");
    const diner = addExpense("Initech Diner");
    const mystery = addExpense("Umbrella Labs");
    const already = addExpense("Hooli Health", { category: "Insurance" });

    const { decisions, remaining } = await categorizeExpenses(deps);
    expect(remaining).toBe(0);
    expect(decisions).toHaveLength(4);
    expect(calls.every((c) => c.model === "@cf/cloudflare/clef" && c.inputs.model === "clef")).toBe(
      true,
    );

    expect(categoryOf(hosting)).toBe("Software & Subscriptions");
    expect(categoryOf(flight)).toBe("Travel");
    expect(categoryOf(diner)).toBeNull(); // 60% < 85%: a suggestion, not applied
    expect(categoryOf(mystery)).toBeNull(); // "none of these"
    expect(categoryOf(already)).toBe("Insurance");

    const review = listSuggestions(sqlite);
    expect(review.map((r) => [r.vendor, r.status])).toEqual(
      expect.arrayContaining([
        ["Initech Diner", "suggested"],
        ["Umbrella Labs", "none"],
      ]),
    );
    expect(review.find((r) => r.vendor === "Initech Diner")).toMatchObject({
      categoryName: "Meals & Entertainment",
      probability: 0.6,
    });

    // Already decided: nothing left to ask.
    calls.length = 0;
    expect((await categorizeExpenses(deps)).decisions).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("offers only the business's own visible categories, plus 'none'", async () => {
    const calls = fakeBinding();
    const { deps, addExpense } = setup();
    addExpense("Acme Hosting");
    await categorizeExpenses(deps);
    const criteria = calls[0].inputs.questions.category.criteria as Record<string, string>;
    expect(Object.values(criteria)).toEqual(
      expect.arrayContaining([
        "Travel",
        "Software & Subscriptions",
        "None of these categories fits",
      ]),
    );
    expect(Object.keys(criteria).every((k) => /^(c\d+|none)$/.test(k))).toBe(true);
  });

  it("sends only scrubbed transaction details", async () => {
    const calls = fakeBinding();
    const { deps, addExpense } = setup();
    addExpense("Acme Hosting", { notes: "Card 4111 1111 1111 1234 ref 99887766 monthly plan" });
    await categorizeExpenses(deps);
    const sent = JSON.stringify(calls[0].inputs.state);
    expect(sent).not.toMatch(/4111|99887766/);
    expect(calls[0].inputs.state.transaction).toEqual({
      merchant: "Acme Hosting",
      description: "Card # ref # monthly plan",
      amount: 42,
      currency: "USD",
      date: "2026-12-01",
      kind: "expense",
    });
    expect(scrubDescription("Invoice 2026-12-01 #A12")).toBe("Invoice # #A12");
  });

  it("understands the wrapped answer shape of third-party models on Workers AI", async () => {
    fakeBinding({ wrapped: true });
    const { deps, addExpense, categoryOf } = setup({
      provider: "cloudflare",
      model: "typesafe/jev-1.14.0",
    });
    const id = addExpense("Globex Air");
    await categorizeExpenses(deps);
    expect(categoryOf(id)).toBe("Travel");
  });

  it("a dry run decides but writes nothing", async () => {
    fakeBinding();
    const { deps, addExpense, categoryOf, sqlite } = setup();
    const id = addExpense("Acme Hosting");
    const { decisions } = await categorizeExpenses(deps, { dryRun: true });
    expect(decisions[0]).toMatchObject({
      status: "applied",
      categoryName: "Software & Subscriptions",
    });
    expect(categoryOf(id)).toBeNull();
    expect(listSuggestions(sqlite, "applied")).toHaveLength(0);
  });

  it("stops on a bad key instead of marking every expense failed", async () => {
    fakeBinding({ fail: "401 Unauthorized" });
    const { deps, addExpense, sqlite } = setup();
    addExpense("Acme Hosting");
    addExpense("Globex Air");
    await expect(categorizeExpenses(deps)).rejects.toThrow(/401/);
    expect(listSuggestions(sqlite, "failed")).toHaveLength(0);
  });
});

describe("reviewing suggestions", () => {
  it("accepts, accepts with a correction, and rejects", async () => {
    fakeBinding();
    const { deps, addExpense, categoryOf, sqlite } = setup({
      provider: "cloudflare",
      autoApplyThreshold: 99,
    });
    const a = addExpense("Acme Hosting");
    const b = addExpense("Globex Air");
    const c = addExpense("Initech Diner");
    await categorizeExpenses(deps);
    expect(listSuggestions(sqlite)).toHaveLength(3);

    expect(acceptSuggestion(deps, a)).toBe(true);
    expect(categoryOf(a)).toBe("Software & Subscriptions");

    const office = deps.db
      .select()
      .from(expenseCategories)
      .all()
      .find((x) => x.category === "Office Supplies")!.sourceId;
    expect(acceptSuggestion(deps, b, office)).toBe(true);
    expect(categoryOf(b)).toBe("Office Supplies");

    expect(rejectSuggestion(deps, c)).toBe(true);
    expect(categoryOf(c)).toBeNull();

    expect(listSuggestions(sqlite)).toHaveLength(0);
    expect(listSuggestions(sqlite, "accepted").map((r) => r.expenseSourceId)).toEqual([a]);
    expect(
      listSuggestions(sqlite, "rejected")
        .map((r) => r.expenseSourceId)
        .sort(),
    ).toEqual([b, c].sort());
  });
});

describe("background categorization", () => {
  it("runs while auto is on and there is work, and stops on a configuration error", async () => {
    fakeBinding();
    const events: string[] = [];
    const recordEvent = (type: string) => void events.push(type);
    const { deps, addExpense, db } = setup({ provider: "cloudflare", autoCategorize: true });
    expect(aiCategorizationPendingAt(deps)).toBeNull();
    addExpense("Acme Hosting");
    expect(aiCategorizationPendingAt(deps)).not.toBeNull();
    expect(await runAiCategorizationStep({ ...deps, recordEvent })).toBeNull();
    expect(events).toEqual(["ai.categorize"]);
    expect(aiCategorizationPendingAt(deps)).toBeNull();

    writeSettingsSection(db, "ai", { autoCategorize: false });
    addExpense("Globex Air");
    expect(aiCategorizationPendingAt(deps)).toBeNull();

    writeSettingsSection(db, "ai", { autoCategorize: true });
    fakeBinding({ fail: "403 Forbidden" });
    expect(await runAiCategorizationStep({ ...deps, recordEvent })).toBeNull();
    expect(events.at(-1)).toBe("ai.categorize.error");
  });
});

describe("testing on the owner's data", () => {
  it("compares the model with categories the owner chose", async () => {
    fakeBinding();
    const { deps, addExpense } = setup();
    addExpense("Acme Hosting", { category: "Software & Subscriptions" });
    addExpense("Globex Air", { category: "Office Supplies" }); // the model will say Travel
    addExpense("Initech Diner", { category: "Meals & Entertainment" });
    const report = await testAiCategorizer(deps);
    expect(report).toMatchObject({
      sampled: 3,
      correct: 2,
      wouldAutoApply: 2,
      correctWhenAutoApplied: 1,
    });
    expect(report.accuracy).toBeCloseTo(2 / 3);
    // Nothing changed.
    expect(
      deps.db
        .select()
        .from(expenses)
        .all()
        .map((e) => e.categorySourceId)
        .every(Boolean),
    ).toBe(true);
  });

  it("never grades the model on categories it set itself", async () => {
    fakeBinding();
    const { deps, addExpense } = setup();
    addExpense("Acme Hosting");
    await categorizeExpenses(deps); // the AI categorizes it
    addExpense("Globex Air", { category: "Travel" }); // the owner categorizes this one
    const report = await testAiCategorizer(deps);
    expect(report.items.map((i) => i.vendor)).toEqual(["Globex Air"]);
  });
});

describe("provider adapters", () => {
  it("loads the OpenAI decisions adapter with the saved key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
          status: 401,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { deps, addExpense } = setup({ provider: "openai", apiKey: "sk-test" });
      addExpense("Acme Hosting");
      await expect(categorizeExpenses(deps)).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalled();
      const [url, init] = fetchMock.mock.calls[0] as unknown as [
        string | URL | Request,
        RequestInit | undefined,
      ];
      const request = url instanceof Request ? url : new Request(String(url), init);
      expect(request.url).toContain("openai.com");
      expect(request.headers.get("authorization")).toBe("Bearer sk-test");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("hidden categories", () => {
  // Expenses → Manage categories → Hide sets visibility_state 2: the category keeps its expenses but
  // isn't offered for new ones, so neither the model nor the rule-based categorizer may suggest it.
  const hide = (db: ReturnType<typeof setup>["db"], id: string) =>
    db
      .update(expenseCategories)
      .set({ visibilityState: 2 })
      .where(eq(expenseCategories.sourceId, id))
      .run();

  it("are never offered to the model", async () => {
    const calls = fakeBinding();
    const { deps, db, addExpense, cat, categoryOf } = setup();
    hide(db, cat("Travel"));
    const flight = addExpense("Globex Air");
    await categorizeExpenses(deps);
    const criteria = Object.values(calls[0].inputs.questions.category.criteria as object);
    expect(criteria).not.toContain("Travel");
    expect(criteria).toContain("Software & Subscriptions");
    expect(categoryOf(flight)).toBeNull();
  });

  it("drop out of suggestions made before they were hidden", async () => {
    fakeBinding();
    const { deps, db, addExpense, cat, categoryOf, sqlite } = setup({
      provider: "cloudflare",
      autoApplyThreshold: 99,
    });
    const flight = addExpense("Globex Air");
    await categorizeExpenses(deps);
    expect(listSuggestions(sqlite)[0].categoryName).toBe("Travel");
    hide(db, cat("Travel"));
    expect(listSuggestions(sqlite)[0]).toMatchObject({
      categorySourceId: null,
      categoryName: null,
    });
    expect(acceptSuggestion(deps, flight)).toBe(false);
    expect(categoryOf(flight)).toBeNull();
  });

  it("are never suggested by the rule-based categorizer, from history or keywords", () => {
    const { db, addExpense, cat } = setup();
    for (let i = 0; i < 3; i++) addExpense("Globex Air", { category: "Travel" });
    expect(categorizeTransaction(db, { merchant: "Globex Air" }).categoryName).toBe("Travel");
    expect(getExpenseCategorizerStats(db).rulesCount).toBe(1);

    // Takes effect at once, not when the cached merchant model expires.
    hide(db, cat("Travel"));
    const after = categorizeTransaction(db, {
      merchant: "Globex Air",
      description: "flight hotel",
    });
    expect(after.categorySourceId).not.toBe(cat("Travel"));
    expect(after.categoryName).not.toBe("Travel");
    expect(getExpenseCategorizerStats(db).sampleRules).toEqual([]);
  });
});

describe("categorizer stats", () => {
  it("count what an AI run just categorized", async () => {
    fakeBinding();
    const { deps, db, addExpense } = setup();
    addExpense("Acme Hosting");
    addExpense("Globex Air");
    const before = getExpenseCategorizerStats(db);
    expect(before).toMatchObject({ uncategorizedExpenses: 2, rulesCount: 0 });
    await categorizeExpenses(deps);
    const after = getExpenseCategorizerStats(db);
    expect(after).toMatchObject({
      uncategorizedExpenses: 0,
      categorizedExpenses: 2,
      rulesCount: 2,
    });
  });
});
