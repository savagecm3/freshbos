/**
 * Bank reconciliation (/api/banking/reconciliations/*, /api/banking/transactions/:id/*).
 * Business logic lives in services/reconciliation-service.ts. Access is the banking rule in
 * src/shared/api-permissions.ts: the Banking module to read, Manage Bank Connections to change.
 */
import { z } from "zod";
import {
  completeReconciliation,
  deleteReconciliation,
  findMatchCandidates,
  getReconciliation,
  listReconciliations,
  MATCH_TYPES,
  matchBankTransaction,
  setCleared,
  startReconciliation,
  undoReconciliation,
  unmatchBankTransaction,
  updateReconciliation,
} from "../services/reconciliation-service";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { defineOp } from "./types";

const Balance = z.union([z.number(), z.string().max(32)]);
const IsoDate = z.string().max(32);

export const list = defineOp({
  access: "session",
  run: (ctx) => asClientError(() => listReconciliations(ctx.db)),
});

export const ReconciliationIdInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) => asClientError(() => getReconciliation(ctx.db, sourceId)),
});

export const StartReconciliationInput = z.object({
  bankConnectionSourceId: PathId,
  statementEndDate: IsoDate,
  endingBalance: Balance,
  openingBalance: Balance.nullable().optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const start = defineOp({
  access: "session",
  input: StartReconciliationInput,
  run: async (ctx, input) => {
    const result = await asClientError(() => startReconciliation(ctx.db, input, actorOf(ctx)));
    ctx.services.recordEvent("banking.reconciliation.start", "reconciliation", {
      sourceId: result.reconciliation.sourceId,
      bankConnectionSourceId: input.bankConnectionSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});

export const UpdateReconciliationBody = z.object({
  statementEndDate: IsoDate.optional(),
  endingBalance: Balance.optional(),
  openingBalance: Balance.optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const update = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: UpdateReconciliationBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() => updateReconciliation(ctx.db, sourceId, body)),
});

export const ClearBody = z.object({
  transactionSourceIds: z.array(PathId).max(5000),
  cleared: z.boolean(),
});

export const clear = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: ClearBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() => setCleared(ctx.db, sourceId, body.transactionSourceIds, body.cleared)),
});

export const finish = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() =>
      completeReconciliation(ctx.db, sourceId, actorOf(ctx)),
    );
    ctx.services.recordEvent("banking.reconciliation.complete", "reconciliation", {
      sourceId,
      clearedCount: result.summary.clearedCount,
    });
    return result;
  },
});

export const undo = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() => undoReconciliation(ctx.db, sourceId));
    ctx.services.recordEvent("banking.reconciliation.undo", "reconciliation", { sourceId });
    return result;
  },
});

export const remove = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) => asClientError(() => deleteReconciliation(ctx.db, sourceId)),
});

export const TransactionIdInput = z.object({ transactionId: PathId });

export const matchCandidates = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: (ctx, { transactionId }) => asClientError(() => findMatchCandidates(ctx.db, transactionId)),
});

export const MatchBody = z.object({
  type: z.enum(MATCH_TYPES),
  sourceId: z.string().max(300).nullable().optional(),
});

export const match = defineOp({
  access: "session",
  input: z.object({ transactionId: PathId, body: MatchBody }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() => matchBankTransaction(ctx.db, transactionId, body));
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: body.type,
      sourceId: body.sourceId ?? null,
    });
    return result;
  },
});

export const unmatch = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => {
    const result = await asClientError(() => unmatchBankTransaction(ctx.db, transactionId));
    ctx.services.recordEvent("banking.transaction.unmatch", "reconciliation", { transactionId });
    return result;
  },
});
