/**
 * Which account in the chart each posting goes to.
 *
 *  - Every posting has a *role* (cash, accounts receivable, sales tax, expenses, ...). The default
 *    account for a role is the first account in the chart, in the order the accounts were added,
 *    whose type and name fit the role ("Sales Taxes Payable" for sales tax). With no such account a
 *    built-in default is used, so the books are complete on a fresh install with no chart at all.
 *    When several accounts fit a role the choice is ambiguous: `accountRoleSummary` reports it and
 *    the Chart of Accounts page warns about it.
 *  - An expense category can name its own expense account and a tax its own liability account
 *    (FreshBooks maps each expense category to an account in the chart in the same way). Those
 *    mappings win over the role default; with none (or one pointing at an account that no longer
 *    exists) the role default is used, so books keep posting where they did until a mapping is set.
 *  - A tax is recoverable (tax paid on expenses is claimed back, so it posts to the tax account and
 *    is left out of the expense cost) or not (it is part of the cost). Each tax can say which; a tax
 *    that doesn't follows the business-wide setting.
 *
 *  - A locked period keeps its numbers (#170): when the books are locked, these settings are recorded
 *    for the locked dates (src/server/repositories/period-closes.ts), and a posting dated in a locked
 *    period is resolved with them. Pass the posting's date to the methods below to get that.
 *
 * Bills and anything else that posts tax should use `AccountMapper.tax(name, date)` and
 * `TaxRules.recoverable(name, date)` from here, so every posting maps the same way.
 */
import { asc } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { expenseCategories, journalEntryAccounts, periodCloses, taxes } from "../../db/schema";
import { financialLockDate } from "./lock-date";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";

export type Role =
  | "cash"
  | "ar"
  | "ap"
  | "salesTax"
  | "clientCredit"
  | "revenue"
  | "otherIncome"
  | "expense"
  | "cogs"
  | "equity"
  | "loan";

export type RoleAccount = {
  accountSourceId: string | null;
  accountName: string;
  accountNumber: string;
  accountType: AccountType;
};

/** What each role is called on screen (Chart of Accounts warnings). */
export const ROLE_LABELS: Record<Role, string> = {
  cash: "Cash (payments, expenses)",
  ar: "Accounts Receivable",
  ap: "Accounts Payable",
  salesTax: "Sales tax",
  clientCredit: "Client credits",
  revenue: "Sales (invoices)",
  otherIncome: "Other income",
  expense: "Expenses",
  cogs: "Cost of goods sold",
  equity: "Owner's equity",
  loan: "Loans",
};

export const DEFAULT_ROLE_ACCOUNTS: Record<Role, RoleAccount> = {
  cash: { accountSourceId: null, accountName: "Cash", accountNumber: "1000", accountType: "asset" },
  ar: {
    accountSourceId: null,
    accountName: "Accounts Receivable",
    accountNumber: "1200",
    accountType: "asset",
  },
  ap: {
    accountSourceId: null,
    accountName: "Accounts Payable",
    accountNumber: "2000",
    accountType: "liability",
  },
  salesTax: {
    accountSourceId: null,
    accountName: "Sales Taxes Payable",
    accountNumber: "2200",
    accountType: "liability",
  },
  clientCredit: {
    accountSourceId: null,
    accountName: "Client Credits",
    accountNumber: "2300",
    accountType: "liability",
  },
  revenue: {
    accountSourceId: null,
    accountName: "Sales",
    accountNumber: "4000",
    accountType: "income",
  },
  otherIncome: {
    accountSourceId: null,
    accountName: "Other Income",
    accountNumber: "4900",
    accountType: "income",
  },
  cogs: {
    accountSourceId: null,
    accountName: "Cost of Goods Sold",
    accountNumber: "5000",
    accountType: "expense",
  },
  expense: {
    accountSourceId: null,
    accountName: "Expenses",
    accountNumber: "6000",
    accountType: "expense",
  },
  equity: {
    accountSourceId: null,
    accountName: "Owner's Equity",
    accountNumber: "3000",
    accountType: "equity",
  },
  loan: {
    accountSourceId: null,
    accountName: "Loans Payable",
    accountNumber: "2500",
    accountType: "liability",
  },
};

/** Normalise the many spellings an account type can have ("Assets", "Revenue", "COGS", ...). */
export function normalizeAccountType(raw: string | null | undefined): AccountType | null {
  const t = (raw ?? "").trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith("asset")) return "asset";
  if (t.startsWith("liabilit")) return "liability";
  if (t.startsWith("equity")) return "equity";
  if (t.startsWith("income") || t.startsWith("revenue") || t.startsWith("sales")) return "income";
  if (t.startsWith("expense") || t.includes("cost of goods") || t === "cogs") return "expense";
  return null;
}

export const ROLE_MATCHERS: Record<Role, { type: AccountType; name: RegExp; exclude?: RegExp }> = {
  cash: { type: "asset", name: /\b(cash|bank|checking|chequing)\b/i },
  ar: { type: "asset", name: /receivable/i },
  ap: { type: "liability", name: /accounts payable|^payable/i, exclude: /tax/i },
  salesTax: { type: "liability", name: /tax/i },
  clientCredit: { type: "liability", name: /credit|deposit|unearned|prepaid/i },
  revenue: { type: "income", name: /sales|revenue|income/i, exclude: /other/i },
  otherIncome: { type: "income", name: /other/i },
  cogs: { type: "expense", name: /cost of goods|cogs/i },
  expense: { type: "expense", name: /expense/i, exclude: /cost of goods|cogs/i },
  equity: { type: "equity", name: /owner|equity|capital/i, exclude: /retained/i },
  loan: { type: "liability", name: /loan/i },
};

export type ChartAccount = {
  sourceId: string;
  name: string;
  number: string;
  type: AccountType | null;
};

/** The chart of accounts in the order the accounts were added (the order role defaults use). */
export function loadChart(db: DatabaseClient): ChartAccount[] {
  return db
    .select()
    .from(journalEntryAccounts)
    .orderBy(asc(journalEntryAccounts.id))
    .all()
    .map((a) => ({
      sourceId: a.sourceId,
      name: (a.accountName || a.name || "").trim(),
      number: (a.accountNumber || "").trim(),
      type: normalizeAccountType(a.accountType),
    }));
}

const fitsRole = (a: ChartAccount, role: Role): boolean => {
  const m = ROLE_MATCHERS[role];
  return a.type === m.type && m.name.test(a.name) && !(m.exclude && m.exclude.test(a.name));
};

const toRoleAccount = (a: ChartAccount, type: AccountType, fallback: RoleAccount): RoleAccount => ({
  accountSourceId: a.sourceId,
  accountName: a.name || fallback.accountName,
  accountNumber: a.number || fallback.accountNumber,
  accountType: type,
});

const ROLES = Object.keys(ROLE_MATCHERS) as Role[];

/** The default account for every role: the first fitting account in the chart, else the built-in one. */
export function resolveRoleAccounts(
  chart: ChartAccount[] | DatabaseClient,
): Record<Role, RoleAccount> {
  const accounts = Array.isArray(chart) ? chart : loadChart(chart);
  const resolved = { ...DEFAULT_ROLE_ACCOUNTS };
  for (const role of ROLES) {
    const hit = accounts.find((a) => fitsRole(a, role));
    if (hit)
      resolved[role] = toRoleAccount(hit, ROLE_MATCHERS[role].type, DEFAULT_ROLE_ACCOUNTS[role]);
  }
  return resolved;
}

export type AccountRoleSummary = {
  role: Role;
  label: string;
  /** Every account that fits the role, in chart order; the first is the default. */
  candidates: Array<{ sourceId: string; name: string; number: string }>;
  /** More than one account fits: postings go to the first unless a mapping says otherwise. */
  ambiguous: boolean;
};

/** For each role, the accounts that could receive its postings (for the Chart of Accounts warning). */
export function accountRoleSummary(db: DatabaseClient): AccountRoleSummary[] {
  const chart = loadChart(db);
  return ROLES.map((role) => {
    const candidates = chart
      .filter((a) => fitsRole(a, role))
      .map(({ sourceId, name, number }) => ({ sourceId, name, number }));
    return { role, label: ROLE_LABELS[role], candidates, ambiguous: candidates.length > 1 };
  });
}

const taxKey = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

export type TaxRule = {
  /** The configured tax this name refers to, if any. */
  taxSourceId: string | null;
  /** Liability account mapped to the tax, or null for the Sales tax role default. */
  accountSourceId: string | null;
  /** Tax paid on expenses is claimed back (true) or part of the expense cost (false). */
  recoverable: boolean;
};

/** A tax's settings that decide how it posts (a `taxes` row). */
export type TaxSetting = {
  sourceId: string;
  name: string | null;
  accountSourceId: string | null;
  recoverable: boolean | null;
};

/** An expense category's settings that decide how and where its expenses post and report. */
export type CategorySetting = {
  sourceId: string;
  category: string | null;
  parentSourceId: string | null;
  isCogs: boolean;
  accountSourceId: string | null;
};

/**
 * Everything a posting is resolved with: recorded for each locked range of dates (`period_closes`,
 * see src/server/repositories/period-closes.ts) so a closed period keeps its numbers (#170).
 */
export type PostingSettings = {
  recoverableByDefault: boolean;
  /** In the order they were added (the first of two same-named taxes wins). */
  taxes: TaxSetting[];
  categories: CategorySetting[];
  /** In the order the accounts were added (the order role defaults use). */
  chart: ChartAccount[];
};

/** A locked range of dates (after the previous close, up to `through`) and its settings. */
export type PeriodClose = { through: string; settings: PostingSettings };

export function loadTaxSettings(db: DatabaseClient): TaxSetting[] {
  return db
    .select()
    .from(taxes)
    .orderBy(asc(taxes.id))
    .all()
    .map((t) => ({
      sourceId: t.sourceId,
      name: t.name,
      accountSourceId: t.accountSourceId || null,
      recoverable: t.recoverable === null || t.recoverable === undefined ? null : !!t.recoverable,
    }));
}

export function loadCategorySettings(db: DatabaseClient): CategorySetting[] {
  return db
    .select()
    .from(expenseCategories)
    .orderBy(asc(expenseCategories.id))
    .all()
    .map((c) => ({
      sourceId: c.sourceId,
      category: c.category,
      parentSourceId: c.parentSourceId || null,
      isCogs: Boolean(c.isCogs),
      accountSourceId: c.accountSourceId || null,
    }));
}

/**
 * The closed periods in date order, trimmed to the current lock date: a date after the lock date
 * is open and always uses today's settings, whatever is stored.
 */
export function loadPeriodCloses(db: DatabaseClient): PeriodClose[] {
  const lock = financialLockDate(db);
  if (!lock) return [];
  const out: PeriodClose[] = [];
  for (const row of db
    .select()
    .from(periodCloses)
    .orderBy(asc(periodCloses.throughDate), asc(periodCloses.id))
    .all()) {
    const prev = out.at(-1)?.through ?? "";
    if (prev >= lock) break;
    const through = row.throughDate > lock ? lock : row.throughDate;
    if (through <= prev) continue;
    out.push({ through, settings: row.settingsJson as PostingSettings });
  }
  return out;
}

/** The close whose range holds `date`, or null for an open date (or no date). */
function closeFor(closes: PeriodClose[], date: string | null | undefined): PeriodClose | null {
  const day = (date ?? "").slice(0, 10);
  if (!day || closes.length === 0) return null;
  return closes.find((c) => day <= c.through) ?? null;
}

export type TaxRules = {
  /**
   * The rule for a tax by its name as recorded on a document (case and spaces ignored). With the
   * document's `date`, a date in a locked period uses the settings recorded when it was locked.
   */
  forName(name: string | null | undefined, date?: string | null): TaxRule;
  recoverable(name: string | null | undefined, date?: string | null): boolean;
  /** The closed period holding `date`, or null when it is open. */
  closeFor(date: string | null | undefined): PeriodClose | null;
};

type NameRules = (name: string | null | undefined) => TaxRule;

function nameRules(rows: TaxSetting[], recoverableByDefault: boolean): NameRules {
  const byName = new Map<string, TaxRule>();
  for (const t of rows) {
    const key = taxKey(t.name);
    if (!key || byName.has(key)) continue;
    byName.set(key, {
      taxSourceId: t.sourceId,
      accountSourceId: t.accountSourceId || null,
      recoverable: t.recoverable === null ? recoverableByDefault : t.recoverable,
    });
  }
  const fallback: TaxRule = {
    taxSourceId: null,
    accountSourceId: null,
    recoverable: recoverableByDefault,
  };
  return (name) => byName.get(taxKey(name)) ?? fallback;
}

/**
 * The account and recoverability of each tax. Documents record taxes by name; a name that matches
 * no configured tax (or a tax with no setting) is recoverable when the business-wide setting says
 * so. With two taxes of the same name, the first one added wins. A date in a locked period uses the
 * taxes and the business-wide setting as they were when it was locked.
 */
export function loadTaxRules(db: DatabaseClient, recoverableByDefault: boolean): TaxRules {
  const live = nameRules(loadTaxSettings(db), recoverableByDefault);
  const closes = loadPeriodCloses(db);
  const frozen = new Map<PeriodClose, NameRules>();
  const rulesAt = (date: string | null | undefined): NameRules => {
    const close = closeFor(closes, date);
    if (!close) return live;
    let rules = frozen.get(close);
    if (!rules) {
      rules = nameRules(close.settings.taxes, close.settings.recoverableByDefault);
      frozen.set(close, rules);
    }
    return rules;
  };
  const forName = (name: string | null | undefined, date?: string | null) => rulesAt(date)(name);
  return {
    forName,
    recoverable: (name, date) => forName(name, date).recoverable,
    closeFor: (date) => closeFor(closes, date),
  };
}

/**
 * Expense categories by id, as they were on `date`: a date in a locked period sees the names,
 * parents, COGS flags and accounts recorded when it was locked.
 */
export function loadCategoriesAt(
  db: DatabaseClient,
  rules?: TaxRules,
): (date: string | null | undefined) => Map<string, CategorySetting> {
  const live = new Map(loadCategorySettings(db).map((c) => [c.sourceId, c]));
  const closes = rules ? null : loadPeriodCloses(db);
  const frozen = new Map<PeriodClose, Map<string, CategorySetting>>();
  return (date) => {
    const close = rules ? rules.closeFor(date) : closeFor(closes!, date);
    if (!close) return live;
    let cats = frozen.get(close);
    if (!cats) {
      cats = new Map(close.settings.categories.map((c) => [c.sourceId, c]));
      frozen.set(close, cats);
    }
    return cats;
  };
}

/** Resolves the account for a role, an expense category or a tax, on a posting's date. */
export type AccountMapper = {
  role(role: Role, date?: string | null): RoleAccount;
  /** The account an expense in this category posts its cost to. */
  expense(
    category: { accountSourceId?: string | null; isCogs?: boolean | null } | undefined,
    isCogs: boolean,
    date?: string | null,
  ): RoleAccount;
  /** The liability account a tax posts to. */
  tax(name: string | null | undefined, date?: string | null): RoleAccount;
  /** An expense category's settings on `date`. */
  category(sourceId: string | null | undefined, date?: string | null): CategorySetting | undefined;
};

type DayMapper = Omit<AccountMapper, "category">;

function dayMapper(chart: ChartAccount[], taxRule: NameRules, live?: ChartAccount[]): DayMapper {
  const roles = resolveRoleAccounts(chart);
  const byId = new Map(chart.map((a) => [a.sourceId, a]));
  // A closed period keeps its accounts, but an account renamed or renumbered since is still the
  // same account: it shows under its current name and number.
  const current = live ? new Map(live.map((a) => [a.sourceId, a])) : null;
  const label = (a: RoleAccount): RoleAccount => {
    const now = current && a.accountSourceId ? current.get(a.accountSourceId) : undefined;
    return now
      ? {
          ...a,
          accountName: now.name || a.accountName,
          accountNumber: now.number || a.accountNumber,
        }
      : a;
  };
  /** A mapped account, if it still exists and has the expected type. */
  const mapped = (sourceId: string | null | undefined, type: AccountType, role: Role) => {
    const a = sourceId ? byId.get(sourceId) : undefined;
    return a && a.type === type ? toRoleAccount(a, type, roles[role]) : null;
  };
  return {
    role: (role) => label(roles[role]),
    expense(category, isCogs) {
      const role: Role = isCogs ? "cogs" : "expense";
      // An expense marked COGS on its own, in a category that isn't, goes to COGS.
      if (isCogs && !category?.isCogs) return label(roles.cogs);
      return label(mapped(category?.accountSourceId, "expense", role) ?? roles[role]);
    },
    tax(name) {
      return label(
        mapped(taxRule(name).accountSourceId, "liability", "salesTax") ?? roles.salesTax,
      );
    },
  };
}

export function createAccountMapper(db: DatabaseClient, rules: TaxRules): AccountMapper {
  const chart = loadChart(db);
  const live = dayMapper(chart, (name) => rules.forName(name));
  const categoriesAt = loadCategoriesAt(db, rules);
  const frozen = new Map<PeriodClose, DayMapper>();
  const at = (date: string | null | undefined): DayMapper => {
    const close = rules.closeFor(date);
    if (!close) return live;
    let m = frozen.get(close);
    if (!m) {
      m = dayMapper(close.settings.chart, (name) => rules.forName(name, close.through), chart);
      frozen.set(close, m);
    }
    return m;
  };
  return {
    role: (role, date) => at(date).role(role),
    expense: (category, isCogs, date) => at(date).expense(category, isCogs),
    tax: (name, date) => at(date).tax(name),
    category: (sourceId, date) => (sourceId ? categoriesAt(date).get(sourceId) : undefined),
  };
}

/**
 * For a NEW expense category or tax: the account of the given type whose name is exactly the same
 * (case and surrounding spaces ignored), or null. With two such accounts the first one added wins.
 * Only used when the category or tax is created without a mapping, so existing ones never move.
 */
export function sameNameAccount(
  db: DatabaseClient,
  name: string | null | undefined,
  type: AccountType,
): string | null {
  const key = (name ?? "").trim().toLowerCase();
  if (!key) return null;
  return (
    loadChart(db).find((a) => a.type === type && a.name.toLowerCase() === key)?.sourceId ?? null
  );
}

/**
 * Checks a mapping sent to the API: null/"" clears it, otherwise it must name an account of the
 * given type. Returns the value to store, or throws a message for a 400.
 */
export function checkedAccountMapping(
  db: DatabaseClient,
  value: unknown,
  type: AccountType,
): string | null {
  if (value === null || value === undefined || value === "") return null;
  const id = String(value).trim();
  const account = loadChart(db).find((a) => a.sourceId === id);
  if (!account) throw new Error(`No account with id ${id} in the chart of accounts`);
  if (account.type !== type)
    throw new Error(
      `"${account.name || id}" is not ${type === "expense" ? "an" : "a"} ${type} account`,
    );
  return id;
}
