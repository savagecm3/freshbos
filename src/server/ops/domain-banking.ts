/**
 * Banking (/api/banking/*) and the expense categorizer app (/api/apps/expense-categorizer/*).
 * Business logic lives in services/banking-service.ts.
 */
import { z } from "zod";
import { ROLE_DEFINITIONS } from "../services/auth-service";
import {
  categorizeTransaction,
  configureBankingEnv,
  connectPlaidSandbox,
  connectSimpleFin,
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  getExpenseCategorizerStats,
  parseAndImportBankStatement,
  parseStatementRaw,
  runExpenseCategorizer,
} from "../services/banking-service";
import { syncAndTrackHealth } from "../banking/bank-refresh";
import { asClientError, PathId, sessionOf, stringOrNull } from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Banking integrations read their secrets from the Worker vars of this request's runtime. */
function bankingEnv(ctx: OpContext) {
  configureBankingEnv(ctx.env.vars);
}

/** Live bank-feed connections (SimpleFIN, Plaid) and syncing them are limited to owners and admins. */
function requireLiveBankingAccess(ctx: OpContext) {
  if (sessionOf(ctx).member.level < ROLE_DEFINITIONS.admin.level) {
    throw new OpError(403, "Only owners and admins can manage live bank connections");
  }
  bankingEnv(ctx);
}

export const SyncInput = z.object({ sourceId: PathId });

export const sync = defineOp({
  access: "session",
  input: SyncInput,
  run: async (ctx, { sourceId }) => {
    requireLiveBankingAccess(ctx);
    // A connection that needs reconnecting is marked Disconnected and the owner is told once.
    const result = await asClientError(() =>
      syncAndTrackHealth(
        { db: ctx.db, recordEvent: ctx.services.recordEvent },
        sourceId,
        "banking-service",
      ),
    );
    ctx.services.recordEvent("banking.sync", "banking-service", {
      sourceId,
      syncedTransactions: (result as Record<string, unknown>).syncedTransactions ?? null,
    });
    return result;
  },
});

/** A bank statement, already read from the multipart form or the JSON body by the route. */
export const StatementInput = z.object({
  content: z.string(),
  filename: z.string().max(500).optional(),
  format: z.string().max(20).optional(),
  bankConnectionSourceId: z.string().max(300).optional(),
  institutionName: z.string().max(200).optional(),
  accountName: z.string().max(200).optional(),
  defaultCurrency: z.string().max(10).optional(),
  autoConvertExpenses: z.boolean().optional(),
});
export type StatementInput = z.infer<typeof StatementInput>;

function requireContent(payload: StatementInput) {
  if (!payload.content.trim()) throw new OpError(400, "Statement content is empty");
}

export const parsePreview = defineOp({
  access: "session",
  input: StatementInput,
  run: async (ctx, payload) => {
    requireContent(payload);
    bankingEnv(ctx);
    const parsed = await asClientError(() => parseStatementRaw(ctx.db, payload));
    return { ok: true as const, data: parsed, ...parsed };
  },
});

export const importStatement = defineOp({
  access: "session",
  input: StatementInput,
  run: async (ctx, payload) => {
    requireContent(payload);
    bankingEnv(ctx);
    const result = await asClientError(() =>
      parseAndImportBankStatement(ctx.db, {
        ...payload,
        autoConvertExpenses: payload.autoConvertExpenses ?? true,
      }),
    );
    ctx.services.recordEvent("banking.import_statement", "banking-service", {
      bankConnectionSourceId: result.bankConnectionSourceId,
      formatDetected: result.formatDetected,
      importedTransactionsCount: result.importedTransactionsCount,
      createdExpensesCount: result.createdExpensesCount,
    });
    return result;
  },
});

export const SimpleFinConnectInput = z.object({
  setupToken: z.string().max(4000).optional(),
  accessUrl: z.string().max(4000).optional(),
});

export const simplefinConnect = defineOp({
  access: "session",
  input: SimpleFinConnectInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const result = await asClientError(() => connectSimpleFin(ctx.db, body));
    ctx.services.recordEvent("banking.simplefin.connect", "banking-service", {
      connectionsCount: result.connectionsCount,
      newTransactions: result.newTransactions,
    });
    return result;
  },
});

/**
 * Plaid credentials come only from the server (PLAID_* vars or the write-only Settings fields, read
 * by the banking service). Credentials in request bodies are ignored and never returned.
 */
export const plaidLinkToken = defineOp({
  access: "session",
  run: async (ctx) => {
    requireLiveBankingAccess(ctx);
    return asClientError(() => createPlaidLinkToken(ctx.db));
  },
});

export const PlaidExchangeInput = z.object({
  publicToken: z.unknown().optional(),
  public_token: z.unknown().optional(),
  institutionName: z.unknown().optional(),
});

export const plaidExchange = defineOp({
  access: "session",
  input: PlaidExchangeInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const publicToken = stringOrNull(body.publicToken ?? body.public_token);
    if (!publicToken) throw new OpError(400, "publicToken is required");
    const result = await asClientError(() =>
      exchangePlaidPublicToken(ctx.db, {
        publicToken,
        institutionName: stringOrNull(body.institutionName) ?? undefined,
      }),
    );
    ctx.services.recordEvent("banking.plaid.exchange", "banking-service", {
      itemId: result.itemId,
    });
    return result;
  },
});

export const PlaidSandboxInput = z.object({
  institutionId: z.unknown().optional(),
  institutionName: z.unknown().optional(),
});

export const plaidSandboxConnect = defineOp({
  access: "session",
  input: PlaidSandboxInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const result = await asClientError(() =>
      connectPlaidSandbox(ctx.db, {
        institutionId: stringOrNull(body.institutionId) ?? undefined,
        institutionName: stringOrNull(body.institutionName) ?? undefined,
      }),
    );
    ctx.services.recordEvent("banking.plaid.sandbox_connect", "banking-service", {
      itemId: result.itemId,
    });
    return result;
  },
});

// ---------------------------------------------------------------------------
// Expense categorizer app
// ---------------------------------------------------------------------------

export const categorizerStats = defineOp({
  access: "session",
  run: (ctx) => {
    bankingEnv(ctx);
    const stats = getExpenseCategorizerStats(ctx.db);
    return { ok: true as const, data: stats, ...stats };
  },
});

export const CategorizerRunInput = z.object({
  dryRun: z.boolean().optional(),
  backfillTaxes: z.boolean().optional(),
});

export const categorizerRun = defineOp({
  access: "session",
  input: CategorizerRunInput,
  run: (ctx, body) => {
    bankingEnv(ctx);
    const result = runExpenseCategorizer(ctx.db, body);
    ctx.services.recordEvent("apps.expense_categorizer.run", "banking-service", {
      categorizedCount: result.categorizedCount,
      taxBackfilledCount: result.taxBackfilledCount,
      dryRun: result.dryRun,
    });
    return { data: result, ...result };
  },
});

export const CategorizerTestInput = z.object({
  merchant: z.string().max(500).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  amount: z
    .union([z.number(), z.string().max(32)])
    .nullable()
    .optional(),
  currencyCode: z.string().max(10).nullable().optional(),
});

export const categorizerTest = defineOp({
  access: "session",
  input: CategorizerTestInput,
  run: (ctx, body) => {
    bankingEnv(ctx);
    const result = categorizeTransaction(ctx.db, body);
    return { ok: true as const, data: result, ...result };
  },
});
