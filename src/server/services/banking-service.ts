import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnectionCredentials,
  bankConnections,
  bankTransactions,
  businessSettings,
  expenseCategories,
  expenses,
  expenseTaxes,
} from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import { formatMinor, inclusiveTaxMinor, normalizeMoney, parseMinor } from "../../shared/money";
import { countryToCode } from "../../shared/countries";
import {
  forgetBankTransaction,
  isBankTransactionReconciled,
  nonExpenseMatchedTransactionIds,
} from "../repositories/reconciliation-lock";
import { readSettings } from "../settings-store";

export type MerchantRule = {
  merchantKey: string;
  sampleVendor: string;
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  count: number;
};

export type CategorizationResult = {
  /** Empty string when no category could be determined. */
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  taxAmount1: number;
  confidence: number;
  matchedRule: string;
};

export type ParsedStatementTransaction = {
  fitId: string;
  date: string;
  merchant: string;
  description: string;
  amount: number;
  isCharge: boolean;
  currencyCode: string;
  trnType: string;
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  taxAmount1: number;
  confidence: number;
  matchedRule: string;
  isDuplicate?: boolean;
  matchedExpenseSourceId?: string | null;
};

const CATEGORIZER_ID = "expense-categorizer";

// ============================================================================
// Business defaults (currency, tax) come from the user's own settings
// ============================================================================

type BankingDefaults = {
  baseCurrency: string;
  businessName: string;
  businessSourceId: string | null;
  countryCode: string | null;
  /** Only when the user turned it on (settings `banking.extractInclusiveTax`) and set a default tax rate. */
  extractTax: boolean;
  taxName: string;
  taxRate: number;
  taxNumber: string;
  /** Business timezone (IANA). "Today" and bank posting times are dates in this zone, not UTC. */
  timezone: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Worker vars/secrets for the banking integrations (FRESHBOS_ENCRYPTION_KEY, PLAID_*,
 * SIMPLEFIN_ALLOWED_HOSTS). Set from RuntimeEnv.vars by the banking ops; nothing is read from
 * `process.env`.
 */
let envVars: Record<string, string> = {};

export function configureBankingEnv(vars: Record<string, unknown> | undefined): void {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars ?? {})) if (typeof v === "string") out[k] = v;
  envVars = out;
}

function readEnv(name: string): string | undefined {
  const value = envVars[name]?.trim();
  return value ? value : undefined;
}

function businessTimezone(db: DatabaseClient): string {
  const business = readSettings(db).business;
  const tz =
    isRecord(business) && typeof business.timezone === "string" ? business.timezone.trim() : "";
  return tz || "UTC";
}

function getBankingDefaults(db: DatabaseClient): BankingDefaults {
  const row = db.select().from(businessSettings).get();
  // Settings → Banking is stored under raw_json.settings.banking (readSettings also reads older layouts).
  const settings = readSettings(db);
  const banking = isRecord(settings.banking) ? settings.banking : {};
  const taxRate = Number(row?.defaultTaxRate) || 0;
  return {
    baseCurrency: (row?.baseCurrency || EMPTY_BUSINESS_PROFILE.currency).toUpperCase(),
    businessName: row?.companyName ?? "",
    businessSourceId: row?.businessSourceId ?? null,
    countryCode: countryToCode(row?.country),
    extractTax: banking.extractInclusiveTax === true && taxRate > 0,
    taxName: row?.taxName ?? "",
    taxRate,
    taxNumber: row?.taxNumber ?? "",
    timezone: businessTimezone(db),
  };
}

// ============================================================================
// A. Expense categorizer: learns from the user's own categorized expenses
// ============================================================================

/**
 * Region-neutral keyword hints for well-known global vendors. Categories are
 * resolved by NAME against the user's own expense categories; a hint whose
 * categories don't exist is ignored.
 */
const KEYWORD_HINTS: Array<{ keywords: string[]; categoryNames: string[] }> = [
  {
    keywords: [
      "vercel",
      "netlify",
      "cloudflare",
      "digitalocean",
      "heroku",
      "amazon web services",
      "aws",
      "backblaze",
    ],
    categoryNames: ["Hosting", "Software", "Subscriptions"],
  },
  {
    keywords: [
      "github",
      "openai",
      "anthropic",
      "adobe",
      "figma",
      "atlassian",
      "jetbrains",
      "notion",
      "slack",
      "zoom",
    ],
    categoryNames: ["Software", "Subscriptions"],
  },
  {
    keywords: ["dropbox", "google workspace", "microsoft 365", "shopify"],
    categoryNames: ["Subscriptions", "Software"],
  },
  { keywords: ["stripe fee", "paypal fee"], categoryNames: ["Bank Fees", "Merchant Fees"] },
  {
    keywords: ["uber eats", "doordash", "deliveroo"],
    categoryNames: ["Restaurants/Dining", "Meals", "Meals & Entertainment"],
  },
  { keywords: ["uber", "lyft"], categoryNames: ["Taxi & Parking", "Travel"] },
  { keywords: ["parking"], categoryNames: ["Parking", "Taxi & Parking", "Travel"] },
  {
    keywords: ["hotel", "airbnb", "booking com"],
    categoryNames: ["Hotel/Lodging/Accommodation", "Lodging", "Travel"],
  },
  { keywords: ["airlines", "airways"], categoryNames: ["Airfare", "Travel"] },
  {
    keywords: ["fedex", "ups", "dhl"],
    categoryNames: ["Shipping & Couriers", "Postage", "Shipping"],
  },
];

type CategoryIndex = {
  /** Every category that isn't deleted, hidden ones included (expenses may still use them). */
  nameById: Map<string, string>;
  /** Categories that may be suggested: not hidden (archived) or deleted. */
  idByName: Map<string, string>;
  hiddenIds: Set<string>;
  uncategorizedIds: Set<string>;
  /** Changes whenever a category is added, renamed, hidden or shown (see buildMerchantModel). */
  fingerprint: string;
};

function loadCategoryIndex(db: DatabaseClient): CategoryIndex {
  const nameById = new Map<string, string>();
  const idByName = new Map<string, string>();
  const hiddenIds = new Set<string>();
  const uncategorizedIds = new Set<string>();
  const parts: string[] = [];
  for (const c of db.select().from(expenseCategories).all()) {
    parts.push(`${c.sourceId}=${c.visibilityState ?? 0}=${c.category ?? ""}`);
    if (!c.sourceId || !c.category || c.visibilityState === 1) continue;
    nameById.set(c.sourceId, c.category);
    if (/^uncategori[sz]ed\b/i.test(c.category.trim())) uncategorizedIds.add(c.sourceId);
    // Hidden categories aren't offered for new expenses, so they're never suggested either.
    if ((c.visibilityState ?? 0) !== 0) {
      hiddenIds.add(c.sourceId);
      continue;
    }
    const key = c.category.trim().toLowerCase();
    if (!idByName.has(key)) idByName.set(key, c.sourceId);
  }
  return { nameById, idByName, hiddenIds, uncategorizedIds, fingerprint: parts.join("|") };
}

function isUncategorizedId(
  categorySourceId: string | null | undefined,
  index: CategoryIndex,
): boolean {
  return (
    !categorySourceId || !categorySourceId.trim() || index.uncategorizedIds.has(categorySourceId)
  );
}

function uncategorizedResult(index: CategoryIndex): {
  categorySourceId: string;
  categoryName: string;
} {
  const id = index.uncategorizedIds.values().next().value as string | undefined;
  return {
    categorySourceId: id ?? "",
    categoryName: id ? (index.nameById.get(id) ?? "Uncategorized") : "Uncategorized",
  };
}

type MerchantModelCache = {
  builtAt: number;
  /** The categories the model was built from: hiding or renaming one rebuilds it at once. */
  fingerprint: string;
  rulesMap: Map<string, MerchantRule>;
  sortedRules: MerchantRule[];
  scannedCategorizedExpenses: number;
  categories: CategoryIndex;
};
const modelCache = new WeakMap<object, MerchantModelCache>();

/** Drops the cached merchant model (after a restore replaced the expenses it was built from). */
export function clearMerchantModelCache(db: object): void {
  modelCache.delete(db);
}

export function normalizeMerchantKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .toLowerCase()
    .replaceAll(/\d{4}[x*]{4,}\d{4}|[x*]{4,}\d{4}/gi, " ")
    .replaceAll(/\d+\.\d+\s*[a-z]{3}\s*@\s*[\d.x]+/gi, " ")
    .replaceAll(/https?:\/\/\S+|httpswww\.\S+|www\.\S+/gi, " ")
    .replaceAll(/\b(?:inc|llc|ltd|limited|corp|co|com|net|org|io|gmbh|bv|sarl|pty|plc)\b/gi, " ")
    .replaceAll(/[^a-z0-9\s]/g, " ")
    .replaceAll(/\b\d{3,}\b/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function cleanMerchantDisplayName(raw: string | null | undefined): string {
  if (!raw) return "Merchant";
  const cleaned = raw
    .replaceAll(/\d{4}[X*]{4,}\d{4}|[X*]{4,}\d{4}/gi, "")
    .replaceAll(/\d+\.\d+\s*[A-Z]{3}\s*@\s*[\d.X]+/gi, "")
    .replaceAll(/HTTPSWWW\.\S+/gi, "")
    .replaceAll(/\*{2,}[A-Z0-9-]*/gi, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return cleaned || raw.trim() || "Merchant";
}

/** Back-calculate the tax included in a tax-inclusive amount (e.g. 113.00 at 13% → 13.00). */
export function extractInclusiveTax(amount: number | string, rate: number): number {
  const minor = Math.abs(parseMinor(amount));
  if (minor <= 0 || !(rate > 0)) return 0;
  return Number(formatMinor(inclusiveTaxMinor(minor, rate)));
}

export function buildMerchantModel(db: DatabaseClient, forceRebuild = false) {
  const categories = loadCategoryIndex(db);
  const fingerprint = categories.fingerprint;
  const cachedModel = modelCache.get(db);
  if (
    cachedModel &&
    !forceRebuild &&
    cachedModel.fingerprint === fingerprint &&
    Date.now() - cachedModel.builtAt < 30_000
  ) {
    return {
      rulesMap: cachedModel.rulesMap,
      sortedRules: cachedModel.sortedRules,
      totalRules: cachedModel.rulesMap.size,
      scannedCategorizedExpenses: cachedModel.scannedCategorizedExpenses,
      sampleRules: cachedModel.sortedRules.slice(0, 25),
      categories: cachedModel.categories,
    };
  }

  const allExpenses = db
    .select({
      sourceId: expenses.sourceId,
      vendor: expenses.vendor,
      notes: expenses.notes,
      categorySourceId: expenses.categorySourceId,
      visibilityState: expenses.visibilityState,
    })
    .from(expenses)
    .all();

  // Tax learned from the user's own expenses (used only when tax extraction is on).
  const taxByExpenseId = new Map<string, { taxName: string; taxRate: number }>();
  for (const t of db.select().from(expenseTaxes).all()) {
    const rate = Number(t.taxPercent);
    if (t.expenseSourceId && !taxByExpenseId.has(t.expenseSourceId) && rate > 0) {
      taxByExpenseId.set(t.expenseSourceId, { taxName: t.taxName ?? "", taxRate: rate });
    }
  }

  const tally = new Map<
    string,
    {
      sampleVendor: string;
      countsByCat: Map<string, { count: number; taxName1: string; taxRate1: number }>;
      totalCount: number;
    }
  >();

  let scannedCategorizedExpenses = 0;

  for (const exp of allExpenses) {
    if (exp.visibilityState === 1) continue;
    const catId = exp.categorySourceId;
    if (!catId || isUncategorizedId(catId, categories) || !categories.nameById.has(catId)) continue;
    scannedCategorizedExpenses++;
    // Expenses filed under a hidden category keep it, but it isn't learned as a suggestion.
    if (categories.hiddenIds.has(catId)) continue;

    const rawVendor = exp.vendor?.trim() || "";
    const key = normalizeMerchantKey(rawVendor) || normalizeMerchantKey(exp.notes?.slice(0, 40));
    if (!key || key.length < 2) continue;

    let entry = tally.get(key);
    if (!entry) {
      entry = { sampleVendor: rawVendor || key, countsByCat: new Map(), totalCount: 0 };
      tally.set(key, entry);
    }
    entry.totalCount++;

    const taxInfo = taxByExpenseId.get(exp.sourceId) ?? { taxName: "", taxRate: 0 };
    const catStats = entry.countsByCat.get(catId) ?? {
      count: 0,
      taxName1: taxInfo.taxName,
      taxRate1: taxInfo.taxRate,
    };
    catStats.count++;
    entry.countsByCat.set(catId, catStats);
  }

  const rulesMap = new Map<string, MerchantRule>();
  for (const [merchantKey, entry] of tally.entries()) {
    let best: { catId: string; count: number; taxName1: string; taxRate1: number } | null = null;
    for (const [catId, stats] of entry.countsByCat.entries()) {
      if (!best || stats.count > best.count) best = { catId, ...stats };
    }
    if (!best) continue;
    rulesMap.set(merchantKey, {
      merchantKey,
      sampleVendor: entry.sampleVendor,
      categorySourceId: best.catId,
      categoryName: categories.nameById.get(best.catId) ?? "",
      taxName1: best.taxName1,
      taxRate1: best.taxRate1,
      count: entry.totalCount,
    });
  }

  const sortedRules = Array.from(rulesMap.values()).sort((a, b) => b.count - a.count);
  modelCache.set(db, {
    builtAt: Date.now(),
    fingerprint,
    rulesMap,
    sortedRules,
    scannedCategorizedExpenses,
    categories,
  });

  return {
    rulesMap,
    sortedRules,
    totalRules: rulesMap.size,
    scannedCategorizedExpenses,
    sampleRules: sortedRules.slice(0, 25),
    categories,
  };
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

export function categorizeTransaction(
  db: DatabaseClient,
  input: {
    merchant?: string | null;
    description?: string | null;
    amount?: number | string | null;
    currencyCode?: string | null;
  },
): CategorizationResult {
  const model = buildMerchantModel(db);
  const defaults = getBankingDefaults(db);
  const amount = input.amount ?? 0;

  const withTax = (
    category: { categorySourceId: string; categoryName: string },
    learned: { taxName1: string; taxRate1: number } | null,
    confidence: number,
    matchedRule: string,
  ): CategorizationResult => {
    const rate = defaults.extractTax
      ? learned && learned.taxRate1 > 0
        ? learned.taxRate1
        : defaults.taxRate
      : 0;
    const name =
      rate > 0
        ? learned && learned.taxRate1 > 0 && learned.taxName1
          ? learned.taxName1
          : defaults.taxName
        : "";
    return {
      ...category,
      taxName1: name,
      taxRate1: rate,
      taxAmount1: extractInclusiveTax(amount, rate),
      confidence,
      matchedRule,
    };
  };

  const rawMerchant = (input.merchant ?? "").trim();
  const rawDesc = (input.description ?? "").trim();
  const normMerchant = normalizeMerchantKey(rawMerchant);
  const normDesc = normalizeMerchantKey(rawDesc);

  // 1. Exact normalized merchant key learned from the user's history
  if (normMerchant && model.rulesMap.has(normMerchant)) {
    const rule = model.rulesMap.get(normMerchant)!;
    return withTax(
      rule,
      rule,
      Math.min(0.99, 0.88 + Math.min(rule.count, 20) * 0.005),
      `merchant:${rule.merchantKey}`,
    );
  }

  // 2. Substring match against the user's learned merchants (minimum 3 chars)
  const hay = `${normMerchant} ${normDesc}`.trim();
  if (hay.length >= 3) {
    for (const rule of model.sortedRules) {
      if (rule.merchantKey.length >= 3 && hay.includes(rule.merchantKey)) {
        return withTax(
          rule,
          rule,
          Math.min(0.92, 0.78 + Math.min(rule.count, 15) * 0.008),
          `historical:${rule.merchantKey}`,
        );
      }
    }
  }

  // 3. Generic keyword hints, resolved against the user's own category names
  for (const hint of KEYWORD_HINTS) {
    const keyword = hint.keywords.find((k) => new RegExp(`\\b${escapeRegExp(k)}\\b`).test(hay));
    if (!keyword) continue;
    const categoryName = hint.categoryNames.find((name) =>
      model.categories.idByName.has(name.toLowerCase()),
    );
    if (!categoryName) continue;
    const categorySourceId = model.categories.idByName.get(categoryName.toLowerCase())!;
    return withTax(
      {
        categorySourceId,
        categoryName: model.categories.nameById.get(categorySourceId) ?? categoryName,
      },
      null,
      0.8,
      `keyword:${keyword}`,
    );
  }

  // 4. No confident match: leave it uncategorized for the user to review.
  return withTax(uncategorizedResult(model.categories), null, 0, "none");
}

export function getExpenseCategorizerStats(db: DatabaseClient) {
  const model = buildMerchantModel(db);
  const defaults = getBankingDefaults(db);
  const allExpenses = db
    .select({
      sourceId: expenses.sourceId,
      categorySourceId: expenses.categorySourceId,
      visibilityState: expenses.visibilityState,
    })
    .from(expenses)
    .all()
    .filter((e) => e.visibilityState !== 1);

  const uncategorizedExpenses = allExpenses.filter((e) =>
    isUncategorizedId(e.categorySourceId, model.categories),
  ).length;

  const allBankTxs = db.select().from(bankTransactions).all();
  const matchedBankTxs = allBankTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length;
  const taxRowsCount = db.select().from(expenseTaxes).all().length;

  const taxSentence = defaults.extractTax
    ? ` Included ${defaults.taxName || "tax"} is extracted at ${defaults.taxRate}%.`
    : " Tax extraction is off.";

  return {
    connected: true,
    appId: CATEGORIZER_ID,
    name: `${APP_NAME} expense categorizer`,
    description: `Suggests categories for bank transactions based on your ${model.scannedCategorizedExpenses} categorized expenses.${taxSentence}`,
    extractTax: defaults.extractTax,
    taxName: defaults.extractTax ? defaults.taxName : "",
    taxRate: defaults.extractTax ? defaults.taxRate : 0,
    taxNumber: defaults.taxNumber,
    totalExpenses: allExpenses.length,
    categorizedExpenses: allExpenses.length - uncategorizedExpenses,
    uncategorizedExpenses,
    expenseTaxRowsCount: taxRowsCount,
    bankTransactionsCount: allBankTxs.length,
    matchedBankTransactionsCount: matchedBankTxs,
    unmatchedBankTransactionsCount: allBankTxs.length - matchedBankTxs,
    rulesCount: model.totalRules,
    sampleRules: model.sampleRules,
  };
}

export function runExpenseCategorizer(
  db: DatabaseClient,
  opts?: { dryRun?: boolean; backfillTaxes?: boolean },
) {
  const dryRun = Boolean(opts?.dryRun);
  const defaults = getBankingDefaults(db);
  // Tax rows are only ever added when the user explicitly enabled tax extraction.
  const backfillTaxes = opts?.backfillTaxes === true && defaults.extractTax;
  const model = buildMerchantModel(db, true);

  const allExpenses = db.select().from(expenses).all();
  const hasTaxSet = new Set(
    db
      .select()
      .from(expenseTaxes)
      .all()
      .map((t) => t.expenseSourceId),
  );

  let scannedExpenses = 0;
  let categorizedCount = 0;
  let taxBackfilledCount = 0;
  const categorizedItems: Array<{
    sourceId: string;
    vendor: string | null;
    amount: string | null;
    categorySourceId: string;
    categoryName: string;
    taxAmount1: number;
    matchedRule: string;
  }> = [];

  const nowFb = new Date().toISOString().replace("T", " ").slice(0, 19);

  for (const exp of allExpenses) {
    if (exp.visibilityState === 1) continue;
    scannedExpenses++;

    const isUncategorized = isUncategorizedId(exp.categorySourceId, model.categories);
    const pred = categorizeTransaction(db, {
      merchant: exp.vendor,
      description: exp.notes,
      amount: exp.amount,
      currencyCode: exp.currencyCode,
    });
    const hasPrediction =
      Boolean(pred.categorySourceId) && !isUncategorizedId(pred.categorySourceId, model.categories);

    if (isUncategorized && hasPrediction) {
      categorizedCount++;
      categorizedItems.push({
        sourceId: exp.sourceId,
        vendor: exp.vendor,
        amount: exp.amount,
        categorySourceId: pred.categorySourceId,
        categoryName: pred.categoryName,
        taxAmount1: pred.taxAmount1,
        matchedRule: pred.matchedRule,
      });

      if (!dryRun) {
        const rawObj = isRecord(exp.rawJson) ? exp.rawJson : {};
        db.update(expenses)
          .set({
            categorySourceId: pred.categorySourceId,
            updatedAt: nowFb,
            rawJson: {
              ...rawObj,
              categoryid: Number(pred.categorySourceId) || pred.categorySourceId,
              category_name: pred.categoryName,
              autoCategorizedBy: CATEGORIZER_ID,
              matchedRule: pred.matchedRule,
            },
          })
          .where(eq(expenses.sourceId, exp.sourceId))
          .run();
      }
    }

    if (
      backfillTaxes &&
      pred.taxAmount1 > 0 &&
      !hasTaxSet.has(exp.sourceId) &&
      Number(exp.amount) > 0
    ) {
      taxBackfilledCount++;
      if (!dryRun) {
        db.insert(expenseTaxes)
          .values({
            expenseSourceId: exp.sourceId,
            slot: 1,
            taxName: pred.taxName1,
            taxPercent: String(pred.taxRate1),
            taxAmount: normalizeMoney(pred.taxAmount1),
            currencyCode: exp.currencyCode || defaults.baseCurrency,
          })
          .run();
        hasTaxSet.add(exp.sourceId);
      }
    }
  }

  // Also scan bank transactions: record a prediction and create expenses for unmatched charges
  const connectionsById = new Map(
    db
      .select()
      .from(bankConnections)
      .all()
      .map((c) => [c.sourceId, c]),
  );
  let bankTransactionsCategorized = 0;
  // Transactions matched to a payment or marked as a transfer, owner's equity or loan never become expenses.
  const otherwiseMatched = nonExpenseMatchedTransactionIds(db);
  for (const tx of db.select().from(bankTransactions).all()) {
    if (otherwiseMatched.has(tx.sourceId)) continue;
    const rawObj = isRecord(tx.rawJson) ? tx.rawJson : {};
    // Nothing left to do for a transaction that already has a prediction recorded (even "no
    // category") and either has its expense or is a credit (credits never become expenses).
    const predicted =
      rawObj.predictedCategorySourceId !== undefined && rawObj.predictedCategorySourceId !== null;
    if (predicted && (tx.matchedExpenseSourceId || !(Number(tx.amount) > 0))) continue;
    const pred = categorizeTransaction(db, {
      merchant: tx.merchant,
      description: tx.description,
      amount: tx.amount,
      currencyCode: tx.currencyCode,
    });
    bankTransactionsCategorized++;
    if (dryRun) continue;

    let matchedExpId = tx.matchedExpenseSourceId;
    if (!matchedExpId && Number(tx.amount) > 0) {
      const conn = tx.bankConnectionSourceId
        ? connectionsById.get(tx.bankConnectionSourceId)
        : undefined;
      matchedExpId = createExpenseFromBankTx(db, {
        txSourceId: tx.sourceId,
        date: tx.date || todayISO(defaults.timezone),
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
        description: tx.description || tx.merchant || "",
        amount: Math.abs(Number(tx.amount)),
        currencyCode: tx.currencyCode || conn?.currencyCode || defaults.baseCurrency,
        bankName: conn?.institutionName ?? null,
        accountName: conn?.accountName ?? null,
        categorization: pred,
      });
    }
    db.update(bankTransactions)
      .set({
        status: matchedExpId ? "imported" : tx.status,
        matchedExpenseSourceId: matchedExpId,
        rawJson: {
          ...rawObj,
          predictedCategorySourceId: pred.categorySourceId,
          predictedCategoryName: pred.categoryName,
          taxName1: pred.taxName1,
          taxRate1: pred.taxRate1,
          taxAmount1: pred.taxAmount1,
          matchedRule: pred.matchedRule,
        },
      })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
  }

  if (!dryRun) buildMerchantModel(db, true);

  return {
    ok: true,
    dryRun,
    scannedExpenses,
    categorizedCount,
    taxBackfilledCount,
    bankTransactionsCategorized,
    rulesCount: model.totalRules,
    sampleRules: model.sampleRules.slice(0, 15),
    categorizedItems: categorizedItems.slice(0, 50),
  };
}

function createExpenseFromBankTx(
  db: DatabaseClient,
  opts: {
    txSourceId: string;
    date: string;
    merchant: string;
    description: string;
    amount: number;
    currencyCode: string;
    bankName: string | null;
    accountName: string | null;
    categorization: CategorizationResult;
  },
): string {
  // "local-" ids mark records created in Freshbos; FreshBooks imports never touch them.
  const expId = `local-bank-${crypto.randomUUID()}`;
  const nowFb = new Date().toISOString().replace("T", " ").slice(0, 19);
  const amtStr = formatMinor(Math.abs(parseMinor(opts.amount)));
  const categorySourceId = opts.categorization.categorySourceId || null;
  const hasTax = opts.categorization.taxAmount1 > 0;
  const taxAmtStr = normalizeMoney(opts.categorization.taxAmount1);

  const rawJson: Record<string, unknown> = {
    id: expId,
    expenseid: expId,
    categoryid: categorySourceId,
    category_name: categorySourceId ? opts.categorization.categoryName : null,
    vendor: opts.merchant,
    notes: opts.description,
    date: opts.date,
    amount: { amount: amtStr, code: opts.currencyCode },
    currency_code: opts.currencyCode,
    bank_name: opts.bankName,
    account_name: opts.accountName,
    transactionid: opts.txSourceId,
    status: 0,
    vis_state: 0,
    updated: nowFb,
    autoCategorizedBy: CATEGORIZER_ID,
    matchedRule: opts.categorization.matchedRule,
  };
  if (hasTax) {
    rawJson.taxName1 = opts.categorization.taxName1;
    rawJson.taxPercent1 = String(opts.categorization.taxRate1);
    rawJson.taxAmount1 = { amount: taxAmtStr, code: opts.currencyCode };
  }

  db.insert(expenses)
    .values({
      sourceId: expId,
      categorySourceId,
      transactionSourceId: opts.txSourceId,
      vendor: opts.merchant,
      notes: opts.description,
      currencyCode: opts.currencyCode,
      amount: amtStr,
      date: opts.date,
      bankName: opts.bankName,
      accountName: opts.accountName,
      status: 0,
      compoundedTax: false,
      fromBulkImport: true,
      billable: false,
      hasReceipt: false,
      includeReceipt: false,
      isCogs: false,
      isDuplicate: false,
      updatedAt: nowFb,
      visibilityState: 0,
      rawJson,
    })
    .run();

  if (hasTax) {
    db.insert(expenseTaxes)
      .values({
        expenseSourceId: expId,
        slot: 1,
        taxName: opts.categorization.taxName1,
        taxPercent: String(opts.categorization.taxRate1),
        taxAmount: taxAmtStr,
        currencyCode: opts.currencyCode,
      })
      .run();
  }

  return expId;
}

/** Stable de-duplication signature for a statement line (minor units, no float rounding). */
function statementSignature(
  date: string | null | undefined,
  amount: number | string | null | undefined,
  merchant: string | null | undefined,
) {
  return `${date ?? ""}|${Math.abs(parseMinor(amount ?? 0))}|${normalizeMerchantKey(merchant)}`;
}

function slugify(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
}

// ============================================================================
// B. OFX / QFX / QBO & CSV Statement Parser
// ============================================================================

function normalizeDateString(raw: string, timeZone: string): string {
  const s = (raw || "").trim();
  if (!s) return todayISO(timeZone);

  // OFX YYYYMMDD[HHMMSS...]
  const ofxMatch = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (ofxMatch) {
    return `${ofxMatch[1]}-${ofxMatch[2]}-${ofxMatch[3]}`;
  }

  // ISO YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}-${isoMatch[3].padStart(2, "0")}`;
  }

  // MM/DD/YYYY or DD/MM/YYYY
  const slashMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (slashMatch) {
    let year = slashMatch[3];
    if (year.length === 2) year = `20${year}`;
    const p1 = Number(slashMatch[1]);
    const p2 = Number(slashMatch[2]);
    // If p1 > 12, it's DD/MM/YYYY
    const month = p1 > 12 ? p2 : p1;
    const day = p1 > 12 ? p1 : p2;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return todayISO(timeZone, parsed);
  }
  return todayISO(timeZone);
}

function extractOfxTag(block: string, tag: string): string | null {
  // Closed XML style <TAG>val</TAG> or SGML style <TAG>val\n
  const closedRe = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const closedMatch = block.match(closedRe);
  if (closedMatch) return closedMatch[1].trim();

  const sgmlRe = new RegExp(`<${tag}>([^<\\r\\n]+)`, "i");
  const sgmlMatch = block.match(sgmlRe);
  if (sgmlMatch) return sgmlMatch[1].trim();

  return null;
}

function parseCsvLine(line: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

/** The account a statement goes into: the chosen connection, else one named after the bank and account. */
function statementConnectionSourceId(
  payload: { bankConnectionSourceId?: string; institutionName?: string; accountName?: string },
  bankId: string | null,
  accountId: string | null,
): string {
  if (payload.bankConnectionSourceId) return payload.bankConnectionSourceId;
  const instName = payload.institutionName || bankId || "Bank statement";
  return `statement:${slugify(instName) || "bank"}:${slugify(payload.accountName ?? accountId) || "account"}`;
}

/** The statement's own ID of a stored transaction (its FITID), which is unique only within its account. */
function bankTxFitId(tx: { sourceId: string; rawJson: unknown }): string {
  const raw = isRecord(tx.rawJson) ? tx.rawJson : {};
  return typeof raw.fit_id === "string" && raw.fit_id ? raw.fit_id : tx.sourceId;
}

export function parseStatementRaw(
  db: DatabaseClient,
  payload: {
    content: string;
    filename?: string;
    format?: string;
    defaultCurrency?: string;
    bankConnectionSourceId?: string;
    institutionName?: string;
    accountName?: string;
  },
): {
  formatDetected: "ofx" | "csv";
  /** The account the statement is (or will be) imported into; duplicates are checked against it. */
  bankConnectionSourceId: string;
  currencyCode: string;
  accountId: string | null;
  bankId: string | null;
  ledgerBalance: number | null;
  transactions: ParsedStatementTransaction[];
} {
  const content = (payload.content || "").trim();
  const statementTz = businessTimezone(db);
  const ext = (payload.filename || "").toLowerCase();
  const isOfx =
    payload.format === "ofx" ||
    payload.format === "qfx" ||
    payload.format === "qbo" ||
    ext.endsWith(".ofx") ||
    ext.endsWith(".qfx") ||
    ext.endsWith(".qbo") ||
    /<OFX/i.test(content) ||
    /<STMTTRN>/i.test(content) ||
    /OFXHEADER:/i.test(content);

  const accountId = isOfx ? extractOfxTag(content, "ACCTID") : null;
  const bankId = isOfx ? extractOfxTag(content, "BANKID") || extractOfxTag(content, "ORG") : null;
  const bankConnectionSourceId = statementConnectionSourceId(payload, bankId, accountId);

  // Duplicates are looked up within this account only: OFX FITIDs (and our CSV row IDs) are unique
  // per account, so another account's statement may reuse them for different transactions.
  const existingBankTxs = db.select().from(bankTransactions).all();
  const existingExpenses = db.select().from(expenses).all();
  const txById = new Map(existingBankTxs.map((tx) => [tx.sourceId, tx]));

  const existingByFitId = new Map<string, { txId?: string; expId?: string }>();
  const existingBySig = new Map<string, { txId?: string; expId?: string }>();

  for (const tx of existingBankTxs) {
    if (tx.bankConnectionSourceId !== bankConnectionSourceId) continue;
    const entry = { txId: tx.sourceId, expId: tx.matchedExpenseSourceId ?? undefined };
    existingByFitId.set(bankTxFitId(tx), entry);
    const sig = statementSignature(tx.date, tx.amount, tx.merchant || tx.description);
    existingBySig.set(sig, entry);
  }
  for (const exp of existingExpenses) {
    if (exp.visibilityState === 1) continue;
    if (exp.transactionSourceId) {
      const tx = txById.get(exp.transactionSourceId);
      // An expense made from another account's transaction is never a match for this account.
      if (tx && tx.bankConnectionSourceId !== bankConnectionSourceId) continue;
      const key = tx ? bankTxFitId(tx) : exp.transactionSourceId;
      // Keep the transaction ID found above: it is what marks the row as already imported.
      const prev = existingByFitId.get(key);
      existingByFitId.set(key, { txId: prev?.txId, expId: prev?.expId ?? exp.sourceId });
    }
    const sig = statementSignature(exp.date, exp.amount, exp.vendor || exp.notes);
    if (!existingBySig.has(sig)) {
      existingBySig.set(sig, { expId: exp.sourceId });
    }
  }

  if (isOfx) {
    const currencyCode = (
      extractOfxTag(content, "CURDEF") ||
      payload.defaultCurrency ||
      getBankingDefaults(db).baseCurrency
    ).toUpperCase();
    const balStr = extractOfxTag(content, "BALAMT");
    const ledgerBalance = balStr !== null && !Number.isNaN(Number(balStr)) ? Number(balStr) : null;

    const parts = content.split(/<STMTTRN>/i).slice(1);
    const transactions: ParsedStatementTransaction[] = [];

    for (let idx = 0; idx < parts.length; idx++) {
      const rawBlock = parts[idx].split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0];
      const trnType = (extractOfxTag(rawBlock, "TRNTYPE") || "DEBIT").toUpperCase();
      const dtPosted = normalizeDateString(extractOfxTag(rawBlock, "DTPOSTED") || "", statementTz);
      const trnAmtRaw = Number(
        (extractOfxTag(rawBlock, "TRNAMT") || "0").replaceAll(/[^0-9.-]/g, ""),
      );
      const fitId =
        extractOfxTag(rawBlock, "FITID") ||
        `ofx-${dtPosted}-${normalizeMoney(Math.abs(trnAmtRaw))}-${idx + 1}`;
      const name = extractOfxTag(rawBlock, "NAME") || "";
      const memo = extractOfxTag(rawBlock, "MEMO") || "";
      const description = [name, memo].filter(Boolean).join(" ").trim() || "Bank Transaction";
      const merchant = cleanMerchantDisplayName(name || memo || description);

      // Determine if charge vs payment/credit
      const isCreditType =
        trnType === "CREDIT" ||
        trnType === "PAYMENT" ||
        trnType === "DEP" ||
        /payment thank you|paiement merci/i.test(description);
      const isCharge = !isCreditType && Math.abs(trnAmtRaw) > 0;
      const normalizedAmount = isCharge ? Math.abs(trnAmtRaw) : -Math.abs(trnAmtRaw);

      const cat = categorizeTransaction(db, {
        merchant,
        description,
        amount: Math.abs(trnAmtRaw),
        currencyCode,
      });

      const sig = statementSignature(dtPosted, trnAmtRaw, merchant || description);
      const dupMatch = existingByFitId.get(fitId) ?? existingBySig.get(sig);

      transactions.push({
        fitId,
        date: dtPosted,
        merchant,
        description,
        amount: normalizedAmount,
        isCharge,
        currencyCode,
        trnType,
        ...cat,
        isDuplicate: Boolean(dupMatch?.txId),
        matchedExpenseSourceId: dupMatch?.expId ?? null,
      });
    }

    return {
      formatDetected: "ofx",
      bankConnectionSourceId,
      currencyCode,
      accountId,
      bankId,
      ledgerBalance,
      transactions,
    };
  }

  // CSV parser: headered CSVs, and headerless 3-column (date, description, amount) or 4-column (date, description, debit, credit) exports
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const currencyCode = (
    payload.defaultCurrency || getBankingDefaults(db).baseCurrency
  ).toUpperCase();
  const transactions: ParsedStatementTransaction[] = [];

  if (lines.length === 0) {
    return {
      formatDetected: "csv",
      bankConnectionSourceId,
      currencyCode,
      accountId: null,
      bankId: null,
      ledgerBalance: null,
      transactions,
    };
  }

  const firstCols = parseCsvLine(lines[0]);
  const firstColLower = firstCols.map((c) => c.toLowerCase().trim());
  const hasHeader =
    firstColLower.some((c) =>
      [
        "date",
        "transaction date",
        "posted date",
        "description",
        "merchant",
        "amount",
        "debit",
        "credit",
      ].includes(c),
    ) &&
    !/^\d{4}-\d{2}-\d{2}$/.test(firstCols[0]) &&
    !/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(firstCols[0]);

  const startRow = hasHeader ? 1 : 0;

  // Map column indices
  let dateIdx = 0;
  let merchantIdx = -1;
  let descIdx = 1;
  let amountIdx = -1;
  let debitIdx = 2;
  let creditIdx = 3;
  let currencyIdx = -1;

  if (hasHeader) {
    dateIdx = firstColLower.findIndex((c) => c.includes("date"));
    if (dateIdx < 0) dateIdx = 0;

    merchantIdx = firstColLower.findIndex(
      (c) => c === "merchant" || c === "vendor" || c === "payee" || c === "name",
    );
    descIdx = firstColLower.findIndex((c) => c.includes("desc") || c === "memo" || c === "details");
    if (descIdx < 0) descIdx = merchantIdx >= 0 ? merchantIdx : 1;

    amountIdx = firstColLower.findIndex((c) => c === "amount" || c === "total" || c === "value");
    debitIdx = firstColLower.findIndex(
      (c) => c.includes("debit") || c.includes("charge") || c.includes("outflow"),
    );
    creditIdx = firstColLower.findIndex(
      (c) =>
        c.includes("credit") ||
        c.includes("payment") ||
        c.includes("inflow") ||
        c.includes("deposit"),
    );
    currencyIdx = firstColLower.findIndex((c) => c.includes("curr"));
  } else {
    // Headerless CSV: 3-column (Date, Description, Amount) or 4-column (Date, Description, Debit, Credit)
    if (firstCols.length === 3) {
      dateIdx = 0;
      descIdx = 1;
      amountIdx = 2;
      debitIdx = -1;
      creditIdx = -1;
    } else {
      dateIdx = 0;
      descIdx = 1;
      debitIdx = 2;
      creditIdx = 3;
      amountIdx = -1;
    }
  }

  for (let i = startRow; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length < 2) continue;

    const rawDate = cols[dateIdx] || "";
    const date = normalizeDateString(rawDate, statementTz);
    const rawDesc = (descIdx >= 0 ? cols[descIdx] : cols[1]) || "";
    const rawMerch = (merchantIdx >= 0 ? cols[merchantIdx] : "") || rawDesc;
    const description = rawDesc || rawMerch || "Bank Transaction";
    const merchant = cleanMerchantDisplayName(rawMerch || description);
    const rowCurrency = (
      currencyIdx >= 0 && cols[currencyIdx] ? cols[currencyIdx] : currencyCode
    ).toUpperCase();

    let amount = 0;
    let isCharge = true;
    let trnType = "DEBIT";

    if (debitIdx >= 0 && (creditIdx >= 0 || amountIdx < 0)) {
      const debitStr = (cols[debitIdx] || "").replaceAll(/[^0-9.-]/g, "");
      const creditStr = creditIdx >= 0 ? (cols[creditIdx] || "").replaceAll(/[^0-9.-]/g, "") : "";
      const debitVal = debitStr ? Number(debitStr) : 0;
      const creditVal = creditStr ? Number(creditStr) : 0;

      if (debitVal !== 0) {
        amount = Math.abs(debitVal);
        isCharge = true;
        trnType = "DEBIT";
      } else if (creditVal !== 0) {
        amount = -Math.abs(creditVal);
        isCharge = false;
        trnType = "CREDIT";
      } else {
        continue;
      }
    } else if (amountIdx >= 0) {
      const amtStr = (cols[amountIdx] || "").replaceAll(/[^0-9.-]/g, "");
      if (!amtStr) continue;
      const rawVal = Number(amtStr);
      if (!Number.isFinite(rawVal) || rawVal === 0) continue;
      const isPaymentText = /payment thank you|paiement merci|refund|credit/i.test(description);
      if (isPaymentText) {
        amount = -Math.abs(rawVal);
        isCharge = false;
        trnType = "CREDIT";
      } else {
        amount = Math.abs(rawVal);
        isCharge = true;
        trnType = "DEBIT";
      }
    } else {
      continue;
    }

    const fitId = `csv-${date}-${normalizeMoney(Math.abs(amount))}-${normalizeMerchantKey(merchant).replaceAll(/\s+/g, "-")}-${i}`;
    const cat = categorizeTransaction(db, {
      merchant,
      description,
      amount: Math.abs(amount),
      currencyCode: rowCurrency,
    });

    const sig = statementSignature(date, amount, merchant || description);
    const dupMatch = existingByFitId.get(fitId) ?? existingBySig.get(sig);

    transactions.push({
      fitId,
      date,
      merchant,
      description,
      amount,
      isCharge,
      currencyCode: rowCurrency,
      trnType,
      ...cat,
      isDuplicate: Boolean(dupMatch?.txId),
      matchedExpenseSourceId: dupMatch?.expId ?? null,
    });
  }

  return {
    formatDetected: "csv",
    bankConnectionSourceId,
    currencyCode,
    accountId: null,
    bankId: null,
    ledgerBalance: null,
    transactions,
  };
}

export function parseAndImportBankStatement(
  db: DatabaseClient,
  payload: {
    content: string;
    filename?: string;
    format?: string;
    bankConnectionSourceId?: string;
    institutionName?: string;
    accountName?: string;
    defaultCurrency?: string;
    autoConvertExpenses?: boolean;
  },
) {
  const parsed = parseStatementRaw(db, payload);
  const autoConvertExpenses = payload.autoConvertExpenses !== false;
  const instName = payload.institutionName || parsed.bankId || "Bank statement";
  const connectionSourceId = parsed.bankConnectionSourceId;

  // Ensure a connection row exists for this statement's account
  let conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();

  const nowIso = new Date().toISOString();
  if (!conn) {
    const mask = parsed.accountId ? parsed.accountId.slice(-4) : null;
    const acctName = payload.accountName || (mask ? `${instName} (…${mask})` : instName);
    db.insert(bankConnections)
      .values({
        sourceId: connectionSourceId,
        institutionName: instName,
        accountName: acctName,
        accountMask: mask,
        accountType: null,
        currencyCode: parsed.currencyCode,
        balance: parsed.ledgerBalance !== null ? normalizeMoney(parsed.ledgerBalance) : null,
        // Uploaded statements are not a live bank link.
        status: "imported",
        lastSyncedAt: nowIso,
        rawJson: {
          source_id: connectionSourceId,
          institution_name: instName,
          account_name: acctName,
          account_mask: mask,
          currency_code: parsed.currencyCode,
          provider: "statement",
        },
      })
      .run();
    conn = db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .get();
  }

  let importedTransactionsCount = 0;
  let createdExpensesCount = 0;
  let skippedDuplicatesCount = 0;
  const importedRows: Array<Record<string, unknown>> = [];

  for (const row of parsed.transactions) {
    if (row.isDuplicate) {
      skippedDuplicatesCount++;
      continue;
    }
    // The FITID is the row's ID unless another account already uses it; then it is scoped to this account.
    let txSourceId = row.fitId;
    if (
      db
        .select({ id: bankTransactions.id })
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, txSourceId))
        .get()
    ) {
      txSourceId = `${connectionSourceId}:${row.fitId}`;
      if (
        db
          .select({ id: bankTransactions.id })
          .from(bankTransactions)
          .where(eq(bankTransactions.sourceId, txSourceId))
          .get()
      ) {
        // Already imported into this account (e.g. the same FITID twice in one file).
        skippedDuplicatesCount++;
        continue;
      }
    }

    let matchedExpenseId = row.matchedExpenseSourceId ?? null;
    if (!matchedExpenseId && autoConvertExpenses && row.isCharge && row.amount > 0) {
      matchedExpenseId = createExpenseFromBankTx(db, {
        txSourceId,
        date: row.date,
        merchant: row.merchant,
        description: row.description,
        amount: row.amount,
        currencyCode: row.currencyCode,
        bankName: conn?.institutionName ?? null,
        accountName: conn?.accountName ?? null,
        categorization: {
          categorySourceId: row.categorySourceId,
          categoryName: row.categoryName,
          taxName1: row.taxName1,
          taxRate1: row.taxRate1,
          taxAmount1: row.taxAmount1,
          confidence: row.confidence,
          matchedRule: row.matchedRule,
        },
      });
      createdExpensesCount++;
    }

    const txRawJson = {
      id: txSourceId,
      source_id: txSourceId,
      fit_id: row.fitId,
      bank_connection_source_id: connectionSourceId,
      date: row.date,
      merchant: row.merchant,
      description: row.description,
      amount: normalizeMoney(row.amount),
      currency_code: row.currencyCode,
      trn_type: row.trnType,
      status: matchedExpenseId ? "imported" : "unmatched",
      matched_expense_source_id: matchedExpenseId,
      predictedCategorySourceId: row.categorySourceId,
      predictedCategoryName: row.categoryName,
      taxName1: row.taxName1,
      taxRate1: row.taxRate1,
      taxAmount1: row.taxAmount1,
      confidence: row.confidence,
      matchedRule: row.matchedRule,
    };

    db.insert(bankTransactions)
      .values({
        sourceId: txSourceId,
        bankConnectionSourceId: connectionSourceId,
        date: row.date,
        description: row.description,
        merchant: row.merchant,
        amount: normalizeMoney(row.amount),
        currencyCode: row.currencyCode,
        status: matchedExpenseId ? "imported" : "unmatched",
        matchedExpenseSourceId: matchedExpenseId,
        rawJson: txRawJson,
      })
      .onConflictDoNothing()
      .run();
    // Only count what was really stored (the Durable Object's driver reports no change counts, so look).
    const stored = db
      .select({ conn: bankTransactions.bankConnectionSourceId })
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, txSourceId))
      .get();
    if (stored?.conn !== connectionSourceId) {
      skippedDuplicatesCount++;
      continue;
    }

    importedTransactionsCount++;
    importedRows.push(txRawJson);
  }

  if (conn) {
    db.update(bankConnections)
      .set({
        lastSyncedAt: nowIso,
        ...(parsed.ledgerBalance !== null ? { balance: normalizeMoney(parsed.ledgerBalance) } : {}),
      })
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .run();
  }

  return {
    ok: true,
    formatDetected: parsed.formatDetected,
    bankConnectionSourceId: connectionSourceId,
    currencyCode: parsed.currencyCode,
    totalParsed: parsed.transactions.length,
    importedTransactionsCount,
    createdExpensesCount,
    skippedDuplicatesCount,
    transactions: importedRows,
  };
}

// ============================================================================
// C. Bank credentials: stored encrypted, outside bank_connections.raw_json
// ============================================================================

type BankSecret = { accessToken?: string; accessUrl?: string };

const ENCRYPTION_KEY_HELP =
  "Set the SETTINGS_ENCRYPTION_KEY secret (32+ characters, e.g. `openssl rand -base64 32`) before connecting a live bank account. It encrypts bank credentials at rest.";

/**
 * Bank credentials are encrypted with SETTINGS_ENCRYPTION_KEY, the same secret that protects
 * Settings secrets. FRESHBOS_ENCRYPTION_KEY is an older, separate key: when it is set it still
 * wins, so credentials stored with it keep working.
 */
async function getEncryptionKey(): Promise<CryptoKey | null> {
  const secret = readEnv("FRESHBOS_ENCRYPTION_KEY") ?? readEnv("SETTINGS_ENCRYPTION_KEY");
  if (!secret) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function requireEncryptionKey(): Promise<CryptoKey> {
  const key = await getEncryptionKey();
  if (!key) throw new Error(ENCRYPTION_KEY_HELP);
  return key;
}

async function storeBankCredentials(
  db: DatabaseClient,
  connectionSourceId: string,
  provider: string,
  secret: BankSecret,
) {
  const key = await requireEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(secret)),
  );
  const payload = JSON.stringify({
    iv: Buffer.from(iv).toString("base64"),
    data: Buffer.from(new Uint8Array(data)).toString("base64"),
  });
  const now = new Date().toISOString();
  db.insert(bankConnectionCredentials)
    .values({
      connectionSourceId,
      provider,
      encryption: "aes-256-gcm",
      payload,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: bankConnectionCredentials.connectionSourceId,
      set: { provider, encryption: "aes-256-gcm", payload, updatedAt: now },
    })
    .run();
}

async function readBankCredentials(
  db: DatabaseClient,
  connectionSourceId: string,
): Promise<BankSecret | null> {
  const row = db
    .select()
    .from(bankConnectionCredentials)
    .where(eq(bankConnectionCredentials.connectionSourceId, connectionSourceId))
    .get();
  if (!row) return null;

  if (row.encryption === "legacy-plaintext") {
    // Moved out of raw_json by migration 2; encrypt it now if a key is configured.
    const secret = JSON.parse(row.payload) as BankSecret;
    if (await getEncryptionKey())
      await storeBankCredentials(db, connectionSourceId, row.provider, secret);
    return secret;
  }

  const key = await requireEncryptionKey();
  const { iv, data } = JSON.parse(row.payload) as { iv: string; data: string };
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(Buffer.from(iv, "base64")) },
      key,
      new Uint8Array(Buffer.from(data, "base64")),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as BankSecret;
  } catch {
    throw new Error(
      "Could not decrypt the stored bank credentials. FRESHBOS_ENCRYPTION_KEY may have changed; reconnect this bank account.",
    );
  }
}

// ============================================================================
// D. Bank sync (statement reconcile, SimpleFIN Bridge, Plaid)
// ============================================================================

export async function syncBankConnection(db: DatabaseClient, connectionSourceId: string) {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  if (!conn) {
    throw new Error(`Bank connection '${connectionSourceId}' not found`);
  }

  const rawObj = isRecord(conn.rawJson) ? conn.rawJson : {};
  const provider = String(rawObj.provider ?? "statement").toLowerCase();

  if (provider === "simplefin" || provider === "plaid") {
    const secret = await readBankCredentials(db, conn.sourceId);
    if (provider === "simplefin" && secret?.accessUrl) {
      return syncSimpleFinConnection(db, conn, secret.accessUrl);
    }
    if (provider === "plaid" && secret?.accessToken) {
      return syncPlaidConnection(db, conn, { accessToken: secret.accessToken });
    }
    throw new Error(
      "This bank connection has no stored credentials. Reconnect it to resume syncing.",
    );
  }

  // Statement / imported connections: reconcile this connection's own transactions
  const defaults = getBankingDefaults(db);
  const txs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();

  let matchedExpenses = 0;
  let newExpenses = 0;
  const otherwiseMatched = nonExpenseMatchedTransactionIds(db);
  for (const tx of txs) {
    if (otherwiseMatched.has(tx.sourceId)) continue;
    if (tx.matchedExpenseSourceId) {
      matchedExpenses++;
      continue;
    }
    if (Number(tx.amount) > 0) {
      const cat = categorizeTransaction(db, {
        merchant: tx.merchant,
        description: tx.description,
        amount: tx.amount,
        currencyCode: tx.currencyCode,
      });
      const expId = createExpenseFromBankTx(db, {
        txSourceId: tx.sourceId,
        date: tx.date || todayISO(defaults.timezone),
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
        description: tx.description || tx.merchant || "",
        amount: Math.abs(Number(tx.amount)),
        currencyCode: tx.currencyCode || conn.currencyCode || defaults.baseCurrency,
        bankName: conn.institutionName ?? null,
        accountName: conn.accountName ?? null,
        categorization: cat,
      });
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: expId, status: "imported" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
      matchedExpenses++;
      newExpenses++;
    }
  }

  const lastSyncedAt = new Date().toISOString();
  db.update(bankConnections)
    .set({ lastSyncedAt })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();

  return {
    ok: true,
    provider: "statement_reconcile",
    connectionSourceId: conn.sourceId,
    syncedTransactions: txs.length,
    newTransactions: newExpenses,
    matchedExpenses,
    lastSyncedAt,
  };
}

// ============================================================================
// SimpleFIN Bridge
// ============================================================================

/**
 * Only https URLs on SimpleFIN hosts may be fetched (prevents the server being
 * used to reach internal addresses). Override the allow-list with
 * SIMPLEFIN_ALLOWED_HOSTS, e.g. "bridge.example.com,*.simplefin.org".
 */
function assertAllowedSimpleFinUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("The SimpleFIN URL is not valid.");
  }
  if (url.protocol !== "https:") {
    throw new Error("SimpleFIN URLs must use https.");
  }
  const host = url.hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":") || host === "localhost") {
    throw new Error("SimpleFIN URLs must use a SimpleFIN host name, not an IP address.");
  }
  const allowed = (readEnv("SIMPLEFIN_ALLOWED_HOSTS") ?? "simplefin.org,*.simplefin.org")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const ok = allowed.some((pattern) =>
    pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern,
  );
  if (!ok) {
    throw new Error(`SimpleFIN host ${host} is not allowed. Allowed hosts: ${allowed.join(", ")}.`);
  }
  return url;
}

async function simpleFinFetch(url: URL, init: RequestInit, label: string): Promise<Response> {
  const resp = await fetch(url.toString(), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(12000),
  });
  if (!resp.ok) {
    // Upstream bodies are logged on the server only, never returned to the client.
    const body = await resp.text().catch(() => "");
    console.error(`SimpleFIN ${label} failed (${resp.status}): ${body.slice(0, 500)}`);
    throw Object.assign(new Error(`SimpleFIN ${label} failed (HTTP ${resp.status}).`), {
      httpStatus: resp.status,
    });
  }
  return resp;
}

export async function connectSimpleFin(
  db: DatabaseClient,
  input: { setupToken?: string; accessUrl?: string },
) {
  // Fail before claiming the (single-use) setup token if credentials can't be stored.
  await requireEncryptionKey();

  let accessUrl = (input.accessUrl || "").trim();

  if (!accessUrl && input.setupToken) {
    const tokenTrimmed = input.setupToken.trim();
    if (/^https?:\/\//i.test(tokenTrimmed)) {
      accessUrl = tokenTrimmed;
    } else {
      const claimUrl = assertAllowedSimpleFinUrl(
        Buffer.from(tokenTrimmed, "base64").toString("utf-8").trim(),
      );
      const claimResp = await simpleFinFetch(
        claimUrl,
        { method: "POST", headers: { "Content-Length": "0" } },
        "claim",
      );
      accessUrl = (await claimResp.text()).trim();
    }
  }

  if (!accessUrl) {
    throw new Error("Provide a SimpleFIN setupToken or accessUrl");
  }

  assertAllowedSimpleFinUrl(accessUrl);
  return fetchAndImportSimpleFinAccounts(db, accessUrl);
}

async function fetchAndImportSimpleFinAccounts(db: DatabaseClient, accessUrl: string) {
  const defaults = getBankingDefaults(db);
  const parsedUrl = assertAllowedSimpleFinUrl(`${accessUrl.replace(/\/$/, "")}/accounts`);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (parsedUrl.username || parsedUrl.password) {
    const auth = Buffer.from(
      `${decodeURIComponent(parsedUrl.username)}:${decodeURIComponent(parsedUrl.password)}`,
      "utf-8",
    ).toString("base64");
    headers.Authorization = `Basic ${auth}`;
    parsedUrl.username = "";
    parsedUrl.password = "";
  }

  const resp = await simpleFinFetch(parsedUrl, { headers }, "/accounts request");

  const data = (await resp.json()) as {
    accounts?: Array<{
      id: string;
      name: string;
      currency?: string;
      balance?: string | number;
      org?: { name?: string; domain?: string };
      transactions?: Array<{
        id: string;
        posted?: number;
        amount?: string | number;
        description?: string;
        payee?: string;
        memo?: string;
      }>;
    }>;
  };

  const accountsList = data.accounts ?? [];
  const nowIso = new Date().toISOString();
  const syncedConnections: Array<Record<string, unknown>> = [];
  let totalImportedTxs = 0;
  let totalCreatedExpenses = 0;

  for (const acct of accountsList) {
    const connId = `simplefin-${acct.id}`;
    const instName = acct.org?.name || acct.org?.domain || "SimpleFIN";
    const acctName = acct.name || "SimpleFIN account";
    const currency = (
      acct.currency && /^[A-Za-z]{3}$/.test(acct.currency) ? acct.currency : defaults.baseCurrency
    ).toUpperCase();
    const balance = normalizeMoney(acct.balance ?? 0);
    const mask = String(acct.id).slice(-4);

    // No credentials in raw_json: it is returned by the API.
    const connRaw = {
      source_id: connId,
      provider: "simplefin",
      simplefinAccountId: acct.id,
      institution_name: instName,
      account_name: acctName,
      currency_code: currency,
      balance,
      org: acct.org,
    };

    db.insert(bankConnections)
      .values({
        sourceId: connId,
        institutionName: instName,
        accountName: acctName,
        accountMask: mask,
        accountType: "checking",
        currencyCode: currency,
        balance,
        status: "connected",
        lastSyncedAt: nowIso,
        rawJson: connRaw,
      })
      .onConflictDoUpdate({
        target: bankConnections.sourceId,
        set: {
          institutionName: instName,
          accountName: acctName,
          balance,
          currencyCode: currency,
          status: "connected",
          lastSyncedAt: nowIso,
          rawJson: connRaw,
        },
      })
      .run();
    await storeBankCredentials(db, connId, "simplefin", { accessUrl });

    for (const tx of acct.transactions ?? []) {
      const txId = `sfin-${acct.id}-${tx.id}`;
      const existing = db
        .select()
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, txId))
        .get();
      if (existing) continue;

      // `posted` is a Unix time: take the date where the business is, not in UTC.
      const date = tx.posted
        ? todayISO(defaults.timezone, new Date(tx.posted * 1000))
        : todayISO(defaults.timezone);
      const rawAmt = Number(tx.amount ?? 0);
      // SimpleFIN amounts are negative for money leaving the account.
      const isCharge = rawAmt < 0;
      const chargeAmt = Math.abs(rawAmt);
      const description =
        [tx.payee, tx.description, tx.memo].filter(Boolean).join(" ").trim() ||
        "SimpleFIN transaction";
      const merchant = cleanMerchantDisplayName(tx.payee || tx.description || description);

      const cat = categorizeTransaction(db, {
        merchant,
        description,
        amount: chargeAmt,
        currencyCode: currency,
      });

      let matchedExpId: string | null = null;
      if (isCharge && chargeAmt > 0) {
        matchedExpId = createExpenseFromBankTx(db, {
          txSourceId: txId,
          date,
          merchant,
          description,
          amount: chargeAmt,
          currencyCode: currency,
          bankName: instName,
          accountName: acctName,
          categorization: cat,
        });
        totalCreatedExpenses++;
      }

      db.insert(bankTransactions)
        .values({
          sourceId: txId,
          bankConnectionSourceId: connId,
          date,
          description,
          merchant,
          amount: normalizeMoney(isCharge ? chargeAmt : -chargeAmt),
          currencyCode: currency,
          status: matchedExpId ? "imported" : "unmatched",
          matchedExpenseSourceId: matchedExpId,
          rawJson: {
            id: txId,
            provider: "simplefin",
            raw: tx,
            predictedCategorySourceId: cat.categorySourceId,
            predictedCategoryName: cat.categoryName,
            taxName1: cat.taxName1,
            taxRate1: cat.taxRate1,
            taxAmount1: cat.taxAmount1,
          },
        })
        .run();
      totalImportedTxs++;
    }

    syncedConnections.push(connRaw);
  }

  return {
    ok: true,
    provider: "simplefin",
    connectionsCount: syncedConnections.length,
    connections: syncedConnections,
    newTransactions: totalImportedTxs,
    createdExpensesCount: totalCreatedExpenses,
    lastSyncedAt: nowIso,
  };
}

async function syncSimpleFinConnection(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  accessUrl: string,
) {
  const res = await fetchAndImportSimpleFinAccounts(db, accessUrl);
  const allConnTxs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();
  return {
    ...res,
    connectionSourceId: conn.sourceId,
    syncedTransactions: allConnTxs.length,
    matchedExpenses: allConnTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length,
  };
}

// ============================================================================
// Plaid
// ============================================================================

/**
 * Plaid API credentials come only from the server: the PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV
 * vars, or else the write-only Plaid fields in Settings (payments or banking section; the secret is
 * encrypted at rest). They are never accepted from requests and never returned.
 */
function resolvePlaidCreds(db: DatabaseClient) {
  const settings = readSettings(db);
  const fromSettings = (key: string): string | undefined => {
    for (const section of ["payments", "banking"]) {
      const s = settings[section];
      const v = isRecord(s) && typeof s[key] === "string" ? (s[key] as string).trim() : "";
      if (v) return v;
    }
    return undefined;
  };
  const envClientId = readEnv("PLAID_CLIENT_ID");
  const useEnv = Boolean(envClientId && readEnv("PLAID_SECRET"));
  const clientId = (useEnv ? envClientId : fromSettings("plaidClientId")) ?? "";
  const secret = (useEnv ? readEnv("PLAID_SECRET") : fromSettings("plaidSecret")) ?? "";
  const env = (
    (useEnv ? readEnv("PLAID_ENV") : fromSettings("plaidEnv")) ?? "sandbox"
  ).toLowerCase();
  // Plaid retired its "development" environment; anything but production uses the sandbox.
  const baseUrl =
    env === "production" ? "https://production.plaid.com" : "https://sandbox.plaid.com";
  if (!clientId || !secret) {
    throw new Error(
      "Plaid is not configured. Add your Plaid client ID and secret in Settings, or set PLAID_CLIENT_ID and PLAID_SECRET on the server.",
    );
  }
  return { clientId, secret, env, baseUrl };
}

/** Whether Plaid credentials exist (PLAID_CLIENT_ID/PLAID_SECRET Worker vars, or Settings → Payments), and which environment. */
export function plaidStatus(
  db: DatabaseClient,
  vars: Record<string, unknown> | undefined,
): { configured: boolean; environment: "sandbox" | "production" } {
  const previous = envVars;
  configureBankingEnv(vars);
  try {
    const { env } = resolvePlaidCreds(db);
    return { configured: true, environment: env === "production" ? "production" : "sandbox" };
  } catch {
    return { configured: false, environment: "sandbox" };
  } finally {
    envVars = previous;
  }
}

/** Plaid country codes: PLAID_COUNTRY_CODES (comma separated) or the business's country. */
function plaidCountryCodes(defaults: BankingDefaults): string[] {
  const fromEnv = (readEnv("PLAID_COUNTRY_CODES") ?? "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  if (fromEnv.length > 0) return fromEnv;
  if (defaults.countryCode) return [defaults.countryCode];
  throw new Error(
    "Set your business country in Settings (or PLAID_COUNTRY_CODES) before connecting with Plaid.",
  );
}

async function plaidPost<T extends Record<string, unknown>>(
  baseUrl: string,
  pathName: string,
  body: Record<string, unknown>,
) {
  const resp = await fetch(`${baseUrl}${pathName}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = (await resp.json().catch(() => ({}))) as T & {
    error_message?: string;
    error_code?: string;
  };
  if (!resp.ok) {
    throw Object.assign(
      new Error(
        String(
          data.error_message || data.error_code || `Plaid ${pathName} failed (HTTP ${resp.status})`,
        ),
      ),
      { plaidErrorCode: data.error_code ?? null, httpStatus: resp.status },
    );
  }
  return data;
}

export async function createPlaidLinkToken(db: DatabaseClient, _input?: unknown) {
  const { clientId, secret, env, baseUrl } = resolvePlaidCreds(db);
  const defaults = getBankingDefaults(db);
  const data = await plaidPost(baseUrl, "/link/token/create", {
    client_id: clientId,
    secret,
    user: { client_user_id: `${slugify(APP_NAME)}-${defaults.businessSourceId ?? "business"}` },
    client_name: defaults.businessName || APP_NAME,
    products: ["transactions"],
    country_codes: plaidCountryCodes(defaults),
    language: "en",
  });
  return { ok: true, env, ...data };
}

export async function connectPlaidSandbox(
  db: DatabaseClient,
  input: { institutionId?: string; institutionName?: string },
) {
  const { clientId, secret, env, baseUrl } = resolvePlaidCreds(db);
  if (env !== "sandbox") {
    throw new Error("Plaid sandbox connections are only available when PLAID_ENV=sandbox.");
  }

  const sbData = await plaidPost<{ public_token?: string }>(
    baseUrl,
    "/sandbox/public_token/create",
    {
      client_id: clientId,
      secret,
      // Plaid's documented sandbox test institution
      institution_id: input.institutionId || "ins_109508",
      initial_products: ["transactions"],
    },
  );
  if (typeof sbData.public_token !== "string") {
    throw new Error("Plaid sandbox did not return a public token");
  }

  return exchangePlaidPublicToken(db, {
    publicToken: sbData.public_token,
    institutionName: input.institutionName || "Plaid Sandbox",
  });
}

export async function exchangePlaidPublicToken(
  db: DatabaseClient,
  input: { publicToken: string; institutionName?: string },
) {
  const { clientId, secret, env, baseUrl } = resolvePlaidCreds(db);
  await requireEncryptionKey();
  const defaults = getBankingDefaults(db);

  const exData = await plaidPost<{ access_token?: string; item_id?: string }>(
    baseUrl,
    "/item/public_token/exchange",
    {
      client_id: clientId,
      secret,
      public_token: input.publicToken,
    },
  );
  if (typeof exData.access_token !== "string") {
    throw new Error("Plaid did not return an access token");
  }

  const accessToken = exData.access_token;
  const itemId = String(exData.item_id || `item-${Date.now()}`);

  const acctData = await plaidPost<{
    accounts?: Array<{
      account_id: string;
      name: string;
      official_name?: string;
      mask?: string;
      type?: string;
      subtype?: string;
      balances?: { current?: number; iso_currency_code?: string };
    }>;
  }>(baseUrl, "/accounts/get", { client_id: clientId, secret, access_token: accessToken });

  const nowIso = new Date().toISOString();
  const createdConns: Array<typeof bankConnections.$inferSelect> = [];

  for (const acct of acctData.accounts ?? []) {
    const connId = `plaid-${acct.account_id}`;
    const instName = input.institutionName || "Plaid";
    const acctName = acct.official_name || acct.name || "Bank account";
    const currency = (acct.balances?.iso_currency_code || defaults.baseCurrency).toUpperCase();
    const balance = normalizeMoney(acct.balances?.current ?? 0);

    // No credentials in raw_json: it is returned by the API.
    const connRaw = {
      source_id: connId,
      provider: "plaid",
      env,
      itemId,
      plaidAccountId: acct.account_id,
      institution_name: instName,
      account_name: acctName,
      currency_code: currency,
    };

    db.insert(bankConnections)
      .values({
        sourceId: connId,
        institutionName: instName,
        accountName: acctName,
        accountMask: acct.mask || acct.account_id.slice(-4),
        accountType: acct.subtype || acct.type || null,
        currencyCode: currency,
        balance,
        status: "connected",
        lastSyncedAt: nowIso,
        rawJson: connRaw,
      })
      .onConflictDoUpdate({
        target: bankConnections.sourceId,
        set: { balance, status: "connected", lastSyncedAt: nowIso, rawJson: connRaw },
      })
      .run();
    await storeBankCredentials(db, connId, "plaid", { accessToken });

    const row = db.select().from(bankConnections).where(eq(bankConnections.sourceId, connId)).get();
    if (row) createdConns.push(row);
  }

  let syncResult = { newTransactions: 0, syncedTransactions: 0, matchedExpenses: 0 };
  if (createdConns.length > 0) {
    syncResult = await syncPlaidConnection(db, createdConns[0]!, { accessToken });
  }

  return {
    ok: true,
    provider: "plaid",
    itemId,
    connections: createdConns,
    ...syncResult,
  };
}

async function syncPlaidConnection(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  opts: { accessToken: string },
) {
  const { clientId, secret, baseUrl } = resolvePlaidCreds(db);
  const defaults = getBankingDefaults(db);

  type PlaidTx = {
    transaction_id: string;
    account_id: string;
    date: string;
    name: string;
    merchant_name?: string;
    amount: number;
    iso_currency_code?: string;
    pending?: boolean;
    pending_transaction_id?: string | null;
  };

  // Plaid sends what changed since the saved cursor (the whole history without one), a page at a time.
  // Nothing is applied until every page is in: when a page fails (Plaid's
  // TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION included), the cursor stays and the next sync starts over.
  const connRaw = isRecord(conn.rawJson) ? conn.rawJson : {};
  let cursor = typeof connRaw.plaidCursor === "string" ? connRaw.plaidCursor : undefined;
  const added: PlaidTx[] = [];
  const removed = new Set<string>();
  for (;;) {
    const page = await plaidPost<{
      added?: PlaidTx[];
      removed?: Array<{ transaction_id: string }>;
      next_cursor?: string;
      has_more?: boolean;
    }>(baseUrl, "/transactions/sync", {
      client_id: clientId,
      secret,
      access_token: opts.accessToken,
      count: 500,
      ...(cursor ? { cursor } : {}),
    });
    added.push(...(page.added ?? []));
    for (const r of page.removed ?? []) removed.add(r.transaction_id);
    if (!page.has_more) {
      cursor = page.next_cursor ?? cursor;
      break;
    }
    // Without a new cursor the loop would ask for the same page until the Worker runs out of requests.
    if (!page.next_cursor || page.next_cursor === cursor)
      throw new Error("Plaid returned more transactions without a new cursor");
    cursor = page.next_cursor;
  }

  // shortcut: `modified` (a posted charge's name or amount changed by the bank) is not applied, so the
  // transaction and its expense keep the first values; apply it if banks turn out to change them often.
  const becamePosted = new Set(
    added.flatMap((t) => (t.pending_transaction_id ? [t.pending_transaction_id] : [])),
  );
  for (const id of removed) {
    if (becamePosted.has(id)) continue; // it posted: an imported pending row stays and stands in for the posted one, below
    const row = db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, `plaid-tx-${id}`))
      .get();
    // A removed transaction with an expense or another match, or one in a completed reconciliation,
    // stays: the books may already rely on it.
    if (
      row &&
      !row.matchedExpenseSourceId &&
      !nonExpenseMatchedTransactionIds(db).has(row.sourceId) &&
      !isBankTransactionReconciled(db, row.sourceId)
    ) {
      forgetBankTransaction(db, row.sourceId);
      db.delete(bankTransactions).where(eq(bankTransactions.sourceId, row.sourceId)).run();
    }
  }

  let newTransactions = 0;

  for (const ptx of added) {
    // A pending charge can still change or vanish: it is imported once it posts.
    if (ptx.pending) continue;
    const txId = `plaid-tx-${ptx.transaction_id}`;
    const existing = db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, txId))
      .get();
    if (existing) continue;
    // Its pending version, imported by an earlier version of this sync, already stands for it.
    if (
      ptx.pending_transaction_id &&
      db
        .select()
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, `plaid-tx-${ptx.pending_transaction_id}`))
        .get()
    ) {
      continue;
    }

    const connId = `plaid-${ptx.account_id}`;
    const targetConn =
      db.select().from(bankConnections).where(eq(bankConnections.sourceId, connId)).get() ?? conn;

    const currency = (
      ptx.iso_currency_code ||
      targetConn.currencyCode ||
      defaults.baseCurrency
    ).toUpperCase();
    const merchant = cleanMerchantDisplayName(ptx.merchant_name || ptx.name);
    const description = ptx.name || merchant;
    // Plaid amounts are positive for money leaving the account.
    const isCharge = ptx.amount > 0;
    const chargeAmt = Math.abs(ptx.amount);

    const cat = categorizeTransaction(db, {
      merchant,
      description,
      amount: chargeAmt,
      currencyCode: currency,
    });

    let matchedExpId: string | null = null;
    if (isCharge && chargeAmt > 0) {
      matchedExpId = createExpenseFromBankTx(db, {
        txSourceId: txId,
        date: ptx.date,
        merchant,
        description,
        amount: chargeAmt,
        currencyCode: currency,
        bankName: targetConn.institutionName ?? null,
        accountName: targetConn.accountName ?? null,
        categorization: cat,
      });
    }

    db.insert(bankTransactions)
      .values({
        sourceId: txId,
        bankConnectionSourceId: targetConn.sourceId,
        date: ptx.date,
        description,
        merchant,
        amount: normalizeMoney(ptx.amount),
        currencyCode: currency,
        status: matchedExpId ? "imported" : "unmatched",
        matchedExpenseSourceId: matchedExpId,
        rawJson: {
          id: txId,
          provider: "plaid",
          raw: ptx,
          predictedCategorySourceId: cat.categorySourceId,
          predictedCategoryName: cat.categoryName,
          taxName1: cat.taxName1,
          taxRate1: cat.taxRate1,
          taxAmount1: cat.taxAmount1,
        },
      })
      .run();

    newTransactions++;
  }

  const lastSyncedAt = new Date().toISOString();
  db.update(bankConnections)
    .set({ lastSyncedAt, status: "connected" })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();
  // The cursor belongs to the Plaid login, which every account connected with it shares; the sync above
  // brought in their transactions too.
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (
      row.sourceId !== conn.sourceId &&
      (raw.provider !== "plaid" || !connRaw.itemId || raw.itemId !== connRaw.itemId)
    )
      continue;
    db.update(bankConnections)
      .set({ lastSyncedAt, rawJson: { ...raw, plaidCursor: cursor } })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }

  const allConnTxs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();

  return {
    ok: true,
    provider: "plaid",
    connectionSourceId: conn.sourceId,
    syncedTransactions: allConnTxs.length,
    newTransactions,
    matchedExpenses: allConnTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length,
    lastSyncedAt,
  };
}
