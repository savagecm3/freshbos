/**
 * The generic resources API: /api/resources/:resource[/:sourceId[/actions/:action]].
 * Typed resources go through the repository (validation, totals, audit logs); bank connections and
 * transactions have small dedicated writers; anything else is a generic `business_resources` row.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  businessResources,
} from "../../db/schema";
import type { DatabaseClient } from "../../db/client";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getRawSourceRecord,
  getResource,
  inTransaction,
  isTypedResource,
  listResources,
  updateTypedResource,
} from "../repositories/resources";
import {
  auditSnapshot,
  isAuditedResource,
  recordAudit,
  recordHistory,
} from "../audit/record-changes";
import { isUnscoped } from "../services/record-scope";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { copyPreviousWeek } from "../repositories/time-copy";
import { canSeeProject } from "../services/record-scope";
import type { ResourceName } from "../repositories/resources";
import {
  assertBankTransactionUnlocked,
  forgetBankTransaction,
  prepareBankConnectionDelete,
} from "../repositories/reconciliation-lock";
import {
  BLOCKED_GENERIC_RESOURCES,
  checkApiEndpointPermission,
  updateTeamMemberRecord,
} from "../services/auth-service";
import { generateNow } from "../recurring/recurring";
import { sendReminderNow } from "../reminders/reminders";
import { generateRetainerInvoice, invoiceRetainerExcess } from "../recurring/retainers";
import { getBusinessProfile } from "../settings-store";
import { loadDocumentAttachments } from "./document-attachments";
import { assertFileAllowed } from "./domain-files";
import { proposalSectionFileIds } from "../../shared/rich-text";
import {
  assertClientRefsVisible,
  assertVisible,
  filterVisible,
  scopeOf,
  scopeWriteBody,
} from "./record-scope";
import {
  checkProjectManager,
  convertEstimateToProject,
  invoicesAsProjectManager,
  projectInvoiceBody,
} from "./projects";
import {
  actorOf,
  asClientError,
  isRecord,
  JsonObject,
  PathId,
  stringOrNull,
  stripProtectedKeys,
} from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const READ_ONLY_ERROR = "This resource cannot be changed through the generic API";

/**
 * Untyped records (stored in business_resources) the app reads even when there are none yet.
 * Any other untyped name must have records, or it answers 404 like any unknown path.
 */
const KNOWN_GENERIC_RESOURCES = new Set(["auditLogs"]);

function readableResource(db: DatabaseClient, resource: string): ResourceName {
  if (BLOCKED_GENERIC_RESOURCES.has(resource)) throw new OpError(404, "Not available");
  if (!isTypedResource(resource) && !KNOWN_GENERIC_RESOURCES.has(resource)) {
    const stored = db
      .select({ id: businessResources.id })
      .from(businessResources)
      .where(eq(businessResources.endpointId, resource))
      .get();
    if (!stored) throw new OpError(404, `Unknown resource '${resource}'`);
  }
  return resource as ResourceName;
}

function writableResource(resource: string): ResourceName {
  if (BLOCKED_GENERIC_RESOURCES.has(resource) || resource === "businesses")
    throw new OpError(405, READ_ONLY_ERROR);
  return resource as ResourceName;
}

const optionalText = z.string().max(500).optional();

/** Named visibility filters understood by listResources (besides the numeric vis_state). */
export const VISIBILITY_NAMES = ["all", "active", "archived", "deleted"] as const;
const pageNumber = z.number().int().min(0).max(1_000_000).optional();

/** Query parameters of GET /api/resources/:resource (already normalised by the route). */
export const ListResourcesInput = z.object({
  resource: PathId,
  q: optionalText,
  includeArchived: z.boolean().optional(),
  includeDeleted: z.boolean().optional(),
  /** A vis_state number (0 active, 1 deleted, 2 archived) or "all" / "active" / "archived" / "deleted". */
  visibilityState: z.union([z.number().int(), z.enum(VISIBILITY_NAMES)]).optional(),
  status: optionalText,
  clientSourceId: optionalText,
  projectSourceId: optionalText,
  invoiceSourceId: optionalText,
  currencyCode: optionalText,
  from: optionalText,
  to: optionalText,
  /** Page size; omit for every matching row. */
  limit: pageNumber,
  /** Rows to skip before the page starts. */
  offset: pageNumber,
});

export const list = defineOp({
  access: "session",
  input: ListResourcesInput,
  run: (ctx, { resource, q, ...opts }) => {
    const name = readableResource(ctx.db, resource);
    // Scope before paging, so a page holds only rows the member may see.
    const { limit, offset, ...filters } = opts;
    const rows = filterVisible(ctx, name, listResources(ctx.db, name, q, filters));
    if (!Array.isArray(rows) || (limit === undefined && !offset)) return { data: rows };
    const start = offset ?? 0;
    return { data: rows.slice(start, limit !== undefined ? start + limit : undefined) };
  },
});

export const ResourceRefInput = z.object({ resource: PathId, sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, { resource, sourceId }) => {
    const { db } = ctx;
    const name = readableResource(db, resource);
    const data = getResource(db, name, sourceId);
    if (!data) throw new OpError(404, "Not found");
    assertVisible(ctx, name, data);
    return {
      data,
      raw:
        (data as Record<string, unknown>).rawJson ??
        getRawSourceRecord(db, name, sourceId)?.rawJson ??
        null,
    };
  },
});

/**
 * GET /api/resources/:resource/:sourceId/history: every audited change to a financial record,
 * oldest first, with each field's value before and after (#171). Same access as reading the
 * record; a record that no longer exists only to members who see every record.
 */
export const history = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, { resource, sourceId }) => {
    const name = readableResource(ctx.db, resource);
    if (!isAuditedResource(name)) throw new OpError(404, "This record type has no change history");
    const existing = getResource(ctx.db, name, sourceId);
    if (existing) assertVisible(ctx, name, existing);
    else if (!isUnscoped(scopeOf(ctx))) throw new OpError(404, "Not found");
    return { data: recordHistory(ctx.sqlite, ctx.db, name, sourceId) };
  },
});

export const CreateResourceInput = z.object({ resource: PathId, body: JsonObject });

function createBankConnection(
  ctx: OpContext,
  body: Record<string, unknown>,
  defaultCurrency: string,
) {
  const sourceId = stringOrNull(body.sourceId) ?? `bank-${crypto.randomUUID()}`;
  const institutionName = stringOrNull(body.institutionName ?? body.institution_name ?? body.title);
  if (!institutionName) throw new OpError(400, "institutionName is required");
  const accountName =
    stringOrNull(body.accountName ?? body.account_name ?? body.name) ?? institutionName;
  const accountMask = stringOrNull(body.accountMask ?? body.account_mask);
  const accountType = stringOrNull(body.accountType ?? body.account_type) ?? "checking";
  const currencyCode = (
    stringOrNull(body.currencyCode ?? body.currency_code) ?? defaultCurrency
  ).toUpperCase();
  const balance = body.balance !== undefined ? (Number(body.balance) || 0).toFixed(2) : "0.00";
  const status = stringOrNull(body.status) ?? "manual";
  const rawJson = {
    source_id: sourceId,
    institution_name: institutionName,
    account_name: accountName,
    account_mask: accountMask,
    account_type: accountType,
    currency_code: currencyCode,
    balance,
    status,
  };
  ctx.db
    .insert(bankConnections)
    .values({
      sourceId,
      institutionName,
      accountName,
      accountMask,
      accountType,
      currencyCode,
      balance,
      status,
      lastSyncedAt: null,
      rawJson,
    })
    .onConflictDoNothing()
    .run();
  ctx.services.recordEvent("bankConnections.create", "local-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId,
  });
  return getResource(ctx.db, "bankConnections", sourceId);
}

function createBankTransaction(
  ctx: OpContext,
  body: Record<string, unknown>,
  defaultCurrency: string,
) {
  const sourceId = stringOrNull(body.sourceId) ?? `tx-${crypto.randomUUID()}`;
  const bankConnectionSourceId = stringOrNull(
    body.bankConnectionSourceId ?? body.bank_connection_source_id,
  );
  if (!bankConnectionSourceId) throw new OpError(400, "bankConnectionSourceId is required");
  const connection = ctx.db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, bankConnectionSourceId))
    .get();
  if (!connection) throw new OpError(404, "Bank connection not found");
  const date = stringOrNull(body.date);
  if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date))
    throw new OpError(400, "date (YYYY-MM-DD) is required");
  const merchant = stringOrNull(body.merchant ?? body.vendor ?? body.title) ?? "";
  const description = stringOrNull(body.description ?? body.notes) ?? merchant;
  const amountNum = Number(body.amount);
  if (!Number.isFinite(amountNum)) throw new OpError(400, "amount must be a number");
  const amount = amountNum.toFixed(2);
  const currencyCode = (
    stringOrNull(body.currencyCode ?? body.currency_code) ??
    connection.currencyCode ??
    defaultCurrency
  ).toUpperCase();
  const status = stringOrNull(body.status) ?? "imported";
  const matchedExpenseSourceId = stringOrNull(
    body.matchedExpenseSourceId ?? body.matched_expense_source_id,
  );
  ctx.db
    .insert(bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId,
      date,
      description,
      merchant,
      amount,
      currencyCode,
      status,
      matchedExpenseSourceId,
      rawJson: { source_id: sourceId, manual: true },
    })
    .onConflictDoNothing()
    .run();
  ctx.services.recordEvent("bankTransactions.create", "local-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId,
  });
  return getResource(ctx.db, "bankTransactions", sourceId);
}

/**
 * Images in proposal sections are served to anyone with the estimate's share link, so a member can
 * only show files they could open themselves (not, say, a receipt of an expense outside their scope).
 */
function assertProposalImagesReadable(ctx: OpContext, body: Record<string, unknown>) {
  const sections = body.proposalSections ?? body.proposal_sections;
  if (sections === undefined) return;
  for (const id of proposalSectionFileIds(sections)) assertFileAllowed(ctx, id, "read");
}

/** The "email the client" box on a new credit or a credit refund. Off unless ticked. */
function sendsClientNotification(body: Record<string, unknown>): boolean {
  return body.sendClientNotification === true || body.send_client_notification === true;
}

export const create = defineOp({
  access: "session",
  input: CreateResourceInput,
  run: async (ctx, input) => {
    const resource = writableResource(input.resource);
    const body = scopeWriteBody(ctx, resource, stripProtectedKeys(input.body));
    if (resource === "estimates") assertProposalImagesReadable(ctx, body);
    if (resource === "projects") checkProjectManager(ctx, body);
    const defaultCurrency = getBusinessProfile(ctx.db).currency;
    let data: unknown;
    if (resource === "bankConnections") {
      data = createBankConnection(ctx, body, defaultCurrency);
    } else if (resource === "bankTransactions") {
      data = createBankTransaction(ctx, body, defaultCurrency);
    } else if (isTypedResource(resource)) {
      const before = auditSnapshot(ctx.db, resource, null);
      const created = await asClientError(() =>
        // Settings → Accounting → Lock Date: a transaction dated in the locked period is rolled back.
        inTransaction(ctx.db, () => {
          const row = createTypedResource(ctx.db, resource, body, { actor: actorOf(ctx) }) as
            | Record<string, unknown>
            | undefined;
          assertTransactionUnlocked(ctx.db, resource, stringOrNull(row?.sourceId));
          return row;
        }),
      );
      // Client Access: a member who sees only specific clients keeps seeing a client they add.
      if (resource === "clients" && created?.sourceId) {
        const access = scopeOf(ctx).clientAccess;
        if (access?.mode === "specific" && ctx.session) {
          updateTeamMemberRecord(ctx.db, ctx.session.userSourceId, {
            clientAccess: {
              mode: "specific",
              clientIds: [...access.clientIds, String(created.sourceId)],
            },
          });
        }
      }
      ctx.services.recordEvent(`${resource}.create`, "local-api", {
        userSourceId: ctx.session?.userSourceId ?? null,
        resource,
        sourceId: created?.sourceId ?? null,
        ...recordAudit(ctx.db, resource, stringOrNull(created?.sourceId), before),
        // A credit: "Email the client about this credit" (src/server/notifications).
        ...(resource === "creditNotes" && sendsClientNotification(body)
          ? { sendClientNotification: true }
          : {}),
      });
      data = created;
    } else {
      throw new OpError(404, `Unknown resource '${resource}'`);
    }
    ctx.setStatus(201);
    return { ok: true as const, data };
  },
});

export const UpdateResourceInput = z.object({
  resource: PathId,
  sourceId: PathId,
  body: JsonObject,
});

export const update = defineOp({
  access: "session",
  input: UpdateResourceInput,
  run: async (ctx, input) => {
    const { db } = ctx;
    const resource = writableResource(input.resource);
    const { sourceId } = input;
    const existing = getResource(db, resource, sourceId);
    if (!existing) throw new OpError(404, "Not found");
    assertVisible(ctx, resource, existing);

    const body = scopeWriteBody(ctx, resource, stripProtectedKeys(input.body), existing);
    delete body.sourceId;
    if (resource === "estimates") assertProposalImagesReadable(ctx, body);
    if (resource === "projects")
      checkProjectManager(ctx, body, existing as Record<string, unknown>);
    if (setsDeleted(body)) {
      requirePermission(
        ctx,
        "DELETE",
        `/api/resources/${resource}/${encodeURIComponent(sourceId)}`,
      );
      removeResource(ctx, resource, sourceId);
      return { ok: true as const, data: getResource(db, resource, sourceId) };
    }
    const existingRecord = existing as Record<string, unknown>;
    const currentRaw = isRecord(existingRecord.rawJson) ? existingRecord.rawJson : {};

    if (resource === "bankConnections") {
      db.update(bankConnections)
        .set({
          institutionName: stringOrNull(
            body.institutionName ?? body.institution_name ?? existingRecord.institutionName,
          ),
          accountName: stringOrNull(
            body.accountName ?? body.account_name ?? existingRecord.accountName,
          ),
          accountMask: stringOrNull(
            body.accountMask ?? body.account_mask ?? existingRecord.accountMask,
          ),
          accountType: stringOrNull(
            body.accountType ?? body.account_type ?? existingRecord.accountType,
          ),
          currencyCode: stringOrNull(
            body.currencyCode ?? body.currency_code ?? existingRecord.currencyCode,
          ),
          balance:
            body.balance !== undefined
              ? (Number(body.balance) || 0).toFixed(2)
              : stringOrNull(existingRecord.balance),
          status: stringOrNull(body.status ?? existingRecord.status),
          rawJson: { ...currentRaw, locallyUpdated: true },
        })
        .where(eq(bankConnections.sourceId, sourceId))
        .run();
      return { ok: true as const, data: getResource(db, "bankConnections", sourceId) };
    }

    if (resource === "bankTransactions") {
      assertBankTransactionUnlocked(db, sourceId);
      const newExpenseMatch = stringOrNull(body.matchedExpenseSourceId);
      // An expense match replaces any other match (payment, transfer, ...).
      if (newExpenseMatch)
        db.delete(bankTransactionMatches)
          .where(eq(bankTransactionMatches.bankTransactionSourceId, sourceId))
          .run();
      db.update(bankTransactions)
        .set({
          date: stringOrNull(body.date ?? existingRecord.date),
          merchant: stringOrNull(body.merchant ?? existingRecord.merchant),
          description: stringOrNull(body.description ?? existingRecord.description),
          amount:
            body.amount !== undefined
              ? (Number(body.amount) || 0).toFixed(2)
              : stringOrNull(existingRecord.amount),
          currencyCode: stringOrNull(body.currencyCode ?? existingRecord.currencyCode),
          status: stringOrNull(body.status ?? existingRecord.status),
          matchedExpenseSourceId: stringOrNull(
            body.matchedExpenseSourceId ?? existingRecord.matchedExpenseSourceId,
          ),
          rawJson: { ...currentRaw, locallyUpdated: true },
        })
        .where(eq(bankTransactions.sourceId, sourceId))
        .run();
      return { ok: true as const, data: getResource(db, "bankTransactions", sourceId) };
    }

    if (isTypedResource(resource)) {
      // Lock Date: neither the date it has nor the date it would get may be in the locked period.
      assertTransactionUnlocked(db, resource, sourceId);
      const before = auditSnapshot(db, resource, sourceId);
      const updated = await asClientError(() =>
        inTransaction(db, () => {
          const row = updateTypedResource(db, resource, sourceId, body);
          assertTransactionUnlocked(db, resource, sourceId);
          return row;
        }),
      );
      ctx.services.recordEvent(`${resource}.update`, "local-api", {
        userSourceId: ctx.session?.userSourceId ?? null,
        resource,
        sourceId,
        fields: Object.keys(body),
        ...recordAudit(db, resource, sourceId, before),
      });
      return { ok: true as const, data: updated };
    }

    db.update(businessResources)
      .set({
        title: stringOrNull(body.title ?? body.organization ?? body.name ?? existingRecord.title),
        status: stringOrNull(body.status ?? existingRecord.status),
        type: stringOrNull(body.type ?? existingRecord.type),
        amount: stringOrNull(body.amount ?? existingRecord.amount),
        balance: stringOrNull(body.balance ?? existingRecord.balance),
        dueDate: stringOrNull(body.dueDate ?? existingRecord.dueDate),
        updatedAt: new Date().toISOString(),
        rawJson: { ...currentRaw, ...body, locallyUpdated: true },
      })
      .where(
        and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
      )
      .run();
    ctx.services.recordEvent(`${resource}.update`, "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId,
      fields: Object.keys(body),
    });
    return { ok: true as const, data: getResource(db, resource, sourceId) };
  },
});

/**
 * Role check for something an op does beyond what its URL says: the URL's own permission was
 * checked before the op ran, but some writes touch another record type or are a delete in disguise.
 */
function requirePermission(ctx: OpContext, method: string, path: string): void {
  const perms = ctx.session?.member.permissions;
  if (!perms) throw new OpError(401, "unauthorized");
  const check = checkApiEndpointPermission(method, path, perms);
  if (!check.allowed) throw new OpError(403, check.reason || "Access denied for your role");
}

/** An update that sets the deleted state (1) is a delete: same permission and guards as DELETE. */
function setsDeleted(body: Record<string, unknown>): boolean {
  return [body.visibilityState, body.visibility_state, body.vis_state].some(
    (v) => v === 1 || v === "1",
  );
}

export const remove = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, input) => removeResource(ctx, writableResource(input.resource), input.sourceId),
});

function removeResource(
  ctx: OpContext,
  resource: ReturnType<typeof writableResource>,
  sourceId: string,
) {
  {
    const { db } = ctx;
    const existing = getResource(db, resource, sourceId);
    if (!existing) throw new OpError(404, "Not found");
    assertVisible(ctx, resource, existing);
    // Contractors only view their assigned projects; deleting one is a change too.
    scopeWriteBody(ctx, resource, {}, existing);
    const before = auditSnapshot(db, resource, sourceId);

    if (resource === "bankConnections") {
      prepareBankConnectionDelete(db, sourceId);
      db.delete(bankConnections).where(eq(bankConnections.sourceId, sourceId)).run();
    } else if (resource === "bankTransactions") {
      assertBankTransactionUnlocked(db, sourceId);
      forgetBankTransaction(db, sourceId);
      db.delete(bankTransactions).where(eq(bankTransactions.sourceId, sourceId)).run();
    } else if (isTypedResource(resource)) {
      assertTransactionUnlocked(db, resource, sourceId);
      // Repository errors keep their own status (e.g. 409 for an invoice that has payments).
      deleteTypedResource(db, resource, sourceId);
    } else {
      db.update(businessResources)
        .set({ status: "deleted", visibilityState: 1, updatedAt: new Date().toISOString() })
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .run();
    }
    ctx.services.recordEvent(`${resource}.delete`, "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId,
      ...recordAudit(db, resource, sourceId, before, "delete"),
    });
    return { ok: true as const };
  }
}

export const ResourceActionInput = z.object({
  resource: PathId,
  sourceId: PathId,
  action: z.string().min(1).max(100),
  body: JsonObject,
});

/**
 * Actions that only make sense on one kind of record. The role check runs against the URL's
 * resource, so without this an action could be sent through any URL the role may use (say,
 * convert_to_invoice through /api/resources/timeEntries/...).
 */
const ACTION_RESOURCES: Record<string, readonly string[]> = {
  accept: ["estimates"],
  decline: ["estimates"],
  convert_to_invoice: ["estimates"],
  convert_to_project: ["estimates"],
  apply_credit: ["invoices", "creditNotes"],
  refund_credit: ["creditNotes"],
  delete_refund: ["creditNotes"],
  generate_invoice: ["timeEntries", "projects", "retainers"],
  generate_now: ["recurringProfiles"],
  invoice_excess: ["retainers"],
  mark_unbilled: ["timeEntries"],
  copy_previous_week: ["timeEntries"],
  send_reminder: ["invoices"],
};

/** Every action executeResourceAction implements. Anything else is a 400, never a silent "success". */
export const KNOWN_ACTIONS = new Set([
  "send_by_email",
  "share_link",
  "mark_sent",
  "accept",
  "decline",
  "convert_to_invoice",
  // Handled in this op (src/server/ops/projects.ts).
  "convert_to_project",
  "duplicate",
  "archive",
  "restore",
  "undelete",
  "apply_credit",
  "refund_credit",
  "delete_refund",
  "start_timer",
  "stop_timer",
  "mark_billed",
  "generate_invoice",
  "resolve_duplicate",
  // Handled in this op (src/server/recurring) and by the time-billing code.
  "generate_now",
  "invoice_excess",
  "mark_unbilled",
  // Time Tracking → Week → Copy Previous Week (src/server/repositories/time-copy.ts).
  "copy_previous_week",
  // A one-off late-payment reminder (src/server/reminders).
  "send_reminder",
]);

/** Actions that bring back a deleted or archived record. */
const RESTORE_ACTIONS = new Set(["restore", "undelete"]);

/** Actions refused on a transaction dated on or before Settings → Accounting → Lock Date. */
const LOCKED_PERIOD_ACTIONS = new Set(["mark_sent", "undelete", "restore", "delete_refund"]);

/** Actions that also write invoices, so they need the invoice permission as well as the URL's. */
const ACTION_ALSO_NEEDS: Record<string, [method: string, path: string]> = {
  convert_to_invoice: ["POST", "/api/resources/invoices"],
  convert_to_project: ["POST", "/api/resources/projects"],
  generate_invoice: ["POST", "/api/resources/invoices"],
  apply_credit: ["PUT", "/api/resources/invoices/_"],
  generate_now: ["POST", "/api/resources/invoices"],
  invoice_excess: ["POST", "/api/resources/invoices"],
};

export const action = defineOp({
  access: "session",
  input: ResourceActionInput,
  run: async (ctx, input) => {
    const resource = writableResource(input.resource);
    if (!KNOWN_ACTIONS.has(input.action))
      throw new OpError(400, `Unknown action '${input.action}'`);
    const allowedOn = ACTION_RESOURCES[input.action];
    if (allowedOn && !allowedOn.includes(resource)) {
      throw new OpError(400, `The ${input.action} action isn't available for ${resource}`);
    }
    // A project manager invoices the projects they manage without the Invoices permission.
    const asManager =
      input.action === "generate_invoice" &&
      resource === "projects" &&
      invoicesAsProjectManager(ctx, input.sourceId);
    const alsoNeeds = ACTION_ALSO_NEEDS[input.action];
    if (alsoNeeds && !asManager) requirePermission(ctx, alsoNeeds[0], alsoNeeds[1]);
    let body = stripProtectedKeys(input.body);
    let expenseCounts: { expensesAdded: number; expensesOtherCurrency: number } | null = null;
    if (input.action === "generate_invoice" && resource === "projects") {
      const prepared = projectInvoiceBody(ctx, input.sourceId, body, asManager);
      body = prepared.body;
      expenseCounts = {
        expensesAdded: prepared.expensesAdded,
        expensesOtherCurrency: prepared.expensesOtherCurrency,
      };
    }
    if (input.action === "copy_previous_week") {
      // A member's own timesheet; members who see everyone's time can copy a team member's.
      const scope = scopeOf(ctx);
      const asked = stringOrNull(body.identitySourceId);
      const own = scope.timeEntries === "own" || !asked || scope.ownerIds.has(asked);
      const result = copyPreviousWeek(ctx.db, {
        weekStart: String(body.weekStart ?? ""),
        ownerIds: own ? scope.ownerIds : new Set([asked!]),
        identitySourceId: own ? scope.userSourceId : asked!,
        canUseProject: (pid) => canSeeProject(scope, pid),
        actor: actorOf(ctx),
      });
      ctx.services.recordEvent("timeEntries.copy_previous_week", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        ok: result.ok,
        copied: result.ok ? result.copied : 0,
      });
      if (!result.ok) {
        ctx.setStatus(result.status);
        return { ok: false, error: result.error };
      }
      return result;
    }
    const existing = getResource(ctx.db, resource, input.sourceId);
    if (existing) {
      assertVisible(ctx, resource, existing);
      scopeWriteBody(ctx, resource, {}, existing);
    } else if (input.action === "start_timer" && resource === "timeEntries") {
      // Starting a timer on an unknown ID creates a new running entry: the same rules as a create.
      body = scopeWriteBody(ctx, resource, body);
    } else if (
      input.action === "generate_invoice" &&
      resource === "timeEntries" &&
      (input.sourceId === "all" || input.sourceId === "new")
    ) {
      // Invoicing time picked by client/project (or a list of ids) rather than one entry: only for
      // members who can see everyone's time; ids given in the body are checked one by one below.
      if (scopeOf(ctx).timeEntries !== "all")
        throw new OpError(403, "Invoicing time across entries needs access to everyone's time");
      assertClientRefsVisible(ctx, body);
    } else {
      throw new OpError(404, "Not found");
    }
    if (
      (input.action === "mark_billed" ||
        input.action === "generate_invoice" ||
        input.action === "mark_unbilled") &&
      Array.isArray(body.timeEntryIds ?? body.sourceIds)
    ) {
      for (const id of (body.timeEntryIds ?? body.sourceIds) as unknown[]) {
        assertVisible(ctx, resource, getResource(ctx.db, resource, String(id)));
      }
    }
    if (input.action === "convert_to_project")
      return convertEstimateToProject(ctx, input.sourceId, body);
    if (input.action === "generate_now") {
      // Recurring template → invoice now (src/server/recurring), dated today, left as a draft.
      try {
        const issued = await generateNow(
          { db: ctx.db, sqlite: ctx.sqlite },
          input.sourceId,
          ctx.services.recordEvent,
        );
        ctx.services.recordEvent("recurringProfiles.generate_now", "local-action", {
          sourceId: input.sourceId,
          invoiceSourceId: issued.invoiceSourceId,
        });
        return {
          ok: true,
          invoiceSourceId: issued.invoiceSourceId,
          data: issued.invoiceSourceId
            ? getResource(ctx.db, "invoices", issued.invoiceSourceId)
            : null,
        };
      } catch (err) {
        const status = (err as { status?: number }).status;
        throw new OpError(
          typeof status === "number" ? status : 400,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    if (input.action === "send_reminder") {
      try {
        const email = await sendReminderNow(
          { db: ctx.db, sqlite: ctx.sqlite, appUrl: ctx.env.appUrl },
          input.sourceId,
          { toEmail: typeof body.toEmail === "string" ? body.toEmail : null },
        );
        ctx.services.recordEvent("invoices.send_reminder", "local-action", {
          userSourceId: ctx.session?.userSourceId ?? null,
          sourceId: input.sourceId,
        });
        return { ok: true, email, data: getResource(ctx.db, "invoices", input.sourceId) };
      } catch (err) {
        const status = (err as { status?: number }).status;
        throw new OpError(
          typeof status === "number" ? status : 400,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    // Lock Date: actions that change a transaction in the locked period (sending a draft into the
    // books, bringing a deleted one back) are refused like an edit.
    if (LOCKED_PERIOD_ACTIONS.has(input.action))
      assertTransactionUnlocked(ctx.db, resource, input.sourceId);
    // The document's attachments go with the email, like FreshBooks includes them with the PDF.
    // On by default whenever the PDF is attached; `includeAttachments: false` leaves them out.
    const attachmentKind =
      resource === "invoices" ? "invoice" : resource === "estimates" ? "estimate" : null;
    const emailAttachments =
      input.action === "send_by_email" &&
      attachmentKind &&
      (body.includeAttachments ?? body.attachPdf ?? true) !== false
        ? await loadDocumentAttachments(ctx, attachmentKind, input.sourceId)
        : undefined;
    if (resource === "retainers" && input.action === "generate_invoice") {
      // The next retainer period, invoiced now (src/server/recurring/retainers.ts).
      const { early } = input.body as { early?: unknown };
      const result = await generateRetainerInvoice(
        { db: ctx.db, sqlite: ctx.sqlite },
        input.sourceId,
        { early },
      );
      ctx.services.recordEvent("retainers.generate_invoice", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: input.sourceId,
        ok: result.ok,
        invoiceSourceId: result.invoiceSourceId ?? null,
        // The invoice it made, for the audit trail.
        ...(result.ok
          ? recordAudit(ctx.db, "invoices", stringOrNull(result.invoiceSourceId), null)
          : {}),
      });
      if (!result.ok) ctx.setStatus(400);
      return result;
    }
    if (input.action === "invoice_excess") {
      // A period's excess hours at the excess rate, once the period has ended.
      const result = invoiceRetainerExcess(ctx.db, input.sourceId, {
        periodStart: (input.body as { periodStart?: unknown }).periodStart,
      });
      ctx.services.recordEvent("retainers.invoice_excess", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: input.sourceId,
        ok: result.ok,
        invoiceSourceId: result.invoiceSourceId ?? null,
        // The invoice it made, for the audit trail.
        ...(result.ok
          ? recordAudit(ctx.db, "invoices", stringOrNull(result.invoiceSourceId), null)
          : {}),
      });
      if (!result.ok) ctx.setStatus(400);
      return result;
    }
    const before = auditSnapshot(ctx.db, resource, input.sourceId);
    // Email errors (not configured 503 / invalid recipient 400 / delivery failure 502) keep their status.
    const result = await executeResourceAction(
      ctx.db,
      resource,
      input.sourceId,
      input.action,
      body,
      { actor: actorOf(ctx), emailAttachments },
    );
    ctx.services.recordEvent(`${resource}.${input.action}`, "local-action", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId: input.sourceId,
      action: input.action,
      ok: result.ok,
      // What the action changed on this record (a restore, a status, an applied credit).
      ...(result.ok
        ? recordAudit(
            ctx.db,
            resource,
            input.sourceId,
            before,
            RESTORE_ACTIONS.has(input.action) ? "restore" : undefined,
          )
        : {}),
      // A record the action made (a duplicate, an invoice from an estimate or time): webhooks send its create event.
      createdSourceId: (result as { sourceId?: unknown }).sourceId ?? null,
      invoiceSourceId: (result as { invoiceSourceId?: unknown }).invoiceSourceId ?? null,
      // A credit refund: which one, and whether to email the client (src/server/notifications).
      ...(input.action === "refund_credit" && result.ok
        ? {
            refundId: (result as { refund?: { id?: unknown } }).refund?.id ?? null,
            ...(sendsClientNotification(body) ? { sendClientNotification: true } : {}),
          }
        : {}),
    });
    if (!result.ok) ctx.setStatus(400);
    if (expenseCounts && result.ok) Object.assign(result, expenseCounts);
    // A project manager made the draft but can't open invoices: they get its id, not the invoice.
    if (asManager) {
      const { data: _invoice, ...rest } = result as Record<string, unknown>;
      return { ...rest, ok: result.ok };
    }
    return result;
  },
});
