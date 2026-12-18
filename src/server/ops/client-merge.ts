/**
 * POST /api/clients/:sourceId/merge { duplicateSourceId }: merges a duplicate client into this one.
 *
 * FreshBooks has no merge button: its help tells you to move every invoice, recurring template,
 * retainer, credit, expense, estimate, time entry and project from the duplicate to the original one
 * by one, then delete the duplicate ("How do I merge two duplicate client profiles?",
 * https://support.freshbooks.com/hc/en-us/articles/217181797). This does the same in one step:
 *
 * - Every record of the duplicate moves to the client you keep: invoices, estimates, payments,
 *   credits, expenses, mileage trips, time, projects, retainers, recurring templates, checkout
 *   orders, comments, sent emails, journal lines and other linked records. Their stored FreshBooks
 *   client id moves too.
 * - Team members' Client Access (and the team default) that names the duplicate names the kept
 *   client instead.
 * - Contacts move (an address the kept client already has is not added twice). The duplicate's own
 *   email becomes a contact, so the people who used it still get documents and can still sign in.
 * - Client portal access moves: the client's invited team, open sessions and sign-in links.
 * - The saved card moves when the kept client has none. When both have one, the kept client's card
 *   stays and the duplicate's is removed (and detached in Stripe afterwards).
 * - The duplicate's draft invoices and estimates take the kept client's name, address, tax number
 *   and email, as if they had been written for it. Sent documents keep what they were issued with.
 * - The duplicate is deleted (it stays in Deleted, marked as merged, and can't be merged again),
 *   balances are worked out again, and the merge is written to the activity log.
 *
 * All in one database transaction: either everything moves or nothing does. Owners and admins only.
 * The kept client's profile (name, address, currency, language) is left as it is.
 */
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clients, estimates, invoices } from "../../db/schema";
import {
  defaultClientAccess,
  normalizeClientAccess,
  remapClientAccess,
} from "../../shared/client-access";
import { isRecord } from "../app-helpers";
import { cardLabel, getSavedCard } from "../payments/saved-cards";
import { inTransaction, recomputeClientBalances } from "../repositories/resources";
import { moveClientPortalRows } from "../services/client-portal-store";
import { readSettings, writeSettingsSection } from "../settings-store";
import { detachStripePaymentMethod } from "../stripe";
import { clientDisplayName } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { getStripeConfig } from "./public-shared";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const MergeClientsBody = z.object({ duplicateSourceId: z.string().min(1).max(200) });
export const MergeClientsInput = MergeClientsBody.extend({ sourceId: z.string().min(1).max(200) });

/**
 * Tables whose rows belong to a client through `client_source_id`, with what each is called in the
 * result. Contacts, the saved card and the portal team are handled on their own.
 */
export const CLIENT_LINKED_TABLES = [
  ["invoices", "invoices"],
  ["estimates", "estimates"],
  ["payments", "payments"],
  ["credit_notes", "credits"],
  ["expenses", "expenses"],
  ["time_entries", "timeEntries"],
  ["projects", "projects"],
  ["retainers", "retainers"],
  ["recurring_profiles", "recurringTemplates"],
  ["online_payment_orders", "paymentOrders"],
  ["document_comments", "comments"],
  ["sent_emails", "emails"],
  ["notification_emails", "notificationEmails"],
  ["journal_entry_details", "journalLines"],
  ["business_resources", "otherRecords"],
  ["mileage_trips", "mileageTrips"],
] as const;

/** Keys FreshBooks-shaped raw records use for the client id. */
const RAW_CLIENT_KEYS = ["customerid", "clientid", "client_id"] as const;

type ClientRow = typeof clients.$inferSelect;
type Counts = Record<string, number>;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

function changes(result: unknown): number {
  return Number((result as { changes?: number } | undefined)?.changes ?? 0);
}

function hasColumn(ctx: OpContext, table: string, column: string): boolean {
  const cols = ctx.sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function requireClient(ctx: OpContext, sourceId: string, what: string): ClientRow {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client || client.visibilityState === 1) throw new OpError(404, `${what} not found`);
  assertVisible(ctx, "clients", client);
  return client;
}

/** The kept client's stored id the way FreshBooks-shaped records hold it (a number when it is one). */
function rawIdJson(sourceId: string): string {
  return /^\d+$/.test(sourceId) && Number.isSafeInteger(Number(sourceId))
    ? sourceId
    : JSON.stringify(sourceId);
}

/**
 * Team members' Client Access (and the team default) that names the duplicate names the kept
 * client instead (src/shared/client-access.ts remapClientAccess), so a member limited to the
 * duplicate keeps seeing its records once they're on the kept client. Returns the members changed.
 */
function moveClientAccess(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const changed = new Set<string>();
  for (const table of ["users", "memberships"] as const) {
    const rows = ctx.sqlite
      .prepare(
        `SELECT id, raw_json FROM "${table}"
         WHERE json_valid(raw_json) AND json_type(raw_json, '$.clientAccess') = 'object'`,
      )
      .all() as Array<{ id: number; raw_json: string }>;
    for (const row of rows) {
      const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
      const next = remapClientAccess(
        normalizeClientAccess(raw.clientAccess),
        dup.sourceId,
        keep.sourceId,
      );
      if (!next) continue;
      ctx.sqlite
        .prepare(
          `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.clientAccess', json(?)) WHERE id = ?`,
        )
        .run(JSON.stringify(next), row.id);
      changed.add(String(raw.email ?? `${table}:${row.id}`).toLowerCase());
    }
  }
  const teamDefault = remapClientAccess(
    defaultClientAccess(readSettings(ctx.db)),
    dup.sourceId,
    keep.sourceId,
  );
  if (teamDefault) writeSettingsSection(ctx.db, "team", { defaultClientAccess: teamDefault });
  return changed.size;
}

function moveContacts(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const existing = ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, keep.sourceId))
    .all();
  const emails = new Set([lc(keep.email), ...existing.map((c) => lc(c.email))].filter(Boolean));
  const ids = new Set(existing.map((c) => c.sourceId).filter(Boolean));
  let moved = 0;
  for (const contact of ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, dup.sourceId))
    .all()) {
    const email = lc(contact.email);
    if (email && emails.has(email)) continue; // already on the kept client
    let sourceId = contact.sourceId;
    if (sourceId && ids.has(sourceId))
      sourceId = `${sourceId}-merged-${crypto.randomUUID().slice(0, 8)}`;
    ctx.db
      .update(clientContacts)
      .set({ clientSourceId: keep.sourceId, sourceId, isPrimary: false })
      .where(eq(clientContacts.id, contact.id))
      .run();
    if (email) emails.add(email);
    if (sourceId) ids.add(sourceId);
    moved += 1;
  }
  // Whatever stayed behind was already on the kept client.
  ctx.db.delete(clientContacts).where(eq(clientContacts.clientSourceId, dup.sourceId)).run();

  // The duplicate's own address carries on as a contact.
  const dupEmail = lc(dup.email);
  if (dupEmail && !emails.has(dupEmail)) {
    const sourceId = `contact-${crypto.randomUUID()}`;
    ctx.db
      .insert(clientContacts)
      .values({
        clientSourceId: keep.sourceId,
        sourceId,
        firstName: dup.firstName,
        lastName: dup.lastName,
        email: dup.email?.trim() ?? null,
        phone: dup.phone ?? dup.busPhone ?? null,
        mobilePhone: dup.mobPhone ?? null,
        isPrimary: false,
        rawJson: {
          id: sourceId,
          fname: dup.firstName ?? "",
          lname: dup.lastName ?? "",
          email: dup.email?.trim() ?? "",
          merged_from_client: dup.sourceId,
        },
      })
      .run();
    moved += 1;
  }
  return moved;
}

const isDraft = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

/**
 * Gives drafts the kept client's details, the same fields a new invoice or estimate copies from its
 * client (src/server/repositories/resources.ts). Returns how many documents changed.
 */
function readdressDrafts(
  ctx: OpContext,
  keep: ClientRow,
  invoiceIds: string[],
  estimateIds: string[],
): number {
  const columns = {
    organization: keep.organization ?? null,
    firstName: keep.firstName ?? null,
    lastName: keep.lastName ?? null,
    street: keep.pStreet ?? null,
    street2: keep.pStreet2 ?? null,
    city: keep.pCity ?? null,
    province: keep.pProvince ?? null,
    code: keep.pCode ?? null,
    country: keep.pCountry ?? null,
    vatName: keep.vatName ?? null,
    vatNumber: keep.vatNumber ?? null,
  };
  const rawFields = {
    organization: keep.organization ?? "",
    current_organization: keep.organization ?? "",
    fname: keep.firstName ?? "",
    lname: keep.lastName ?? "",
    street: keep.pStreet ?? "",
    street2: keep.pStreet2 ?? "",
    city: keep.pCity ?? "",
    province: keep.pProvince ?? "",
    code: keep.pCode ?? "",
    country: keep.pCountry ?? "",
    vat_name: keep.vatName ?? null,
    vat_number: keep.vatNumber ?? "",
  };
  const contactsFor = (documentId: string, idKey: "invoiceid" | "estimateid") =>
    keep.email
      ? [
          {
            contactid: -1,
            email: keep.email,
            fname: keep.firstName ?? "",
            lname: keep.lastName ?? "",
            [idKey]: Number(documentId) || 0,
            userid: Number(keep.sourceId) || 0,
          },
        ]
      : [];
  let changed = 0;
  if (invoiceIds.length) {
    for (const inv of ctx.db
      .select()
      .from(invoices)
      .where(inArray(invoices.sourceId, invoiceIds))
      .all()) {
      const contacts = contactsFor(inv.sourceId, "invoiceid");
      const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
      ctx.db
        .update(invoices)
        .set({ ...columns, contactsJson: contacts, rawJson: { ...raw, ...rawFields, contacts } })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      changed += 1;
    }
  }
  if (estimateIds.length) {
    for (const est of ctx.db
      .select()
      .from(estimates)
      .where(inArray(estimates.sourceId, estimateIds))
      .all()) {
      const raw = isRecord(est.rawJson) ? est.rawJson : {};
      ctx.db
        .update(estimates)
        .set({ ...columns, rawJson: { ...raw, ...rawFields } })
        .where(eq(estimates.sourceId, est.sourceId))
        .run();
      changed += 1;
    }
  }
  return changed;
}

type Merged = {
  counts: Counts;
  droppedCard: { paymentMethodId: string; label: string } | null;
};

/** Moves everything of `dup` onto `keep` and deletes `dup`. Runs inside one transaction. */
export function mergeClientRecords(ctx: OpContext, keep: ClientRow, dup: ClientRow): Merged {
  const { sqlite } = ctx;
  const counts: Counts = {};
  // Found before anything moves: only the duplicate's drafts are readdressed.
  const draftInvoiceIds = ctx.db
    .select()
    .from(invoices)
    .where(eq(invoices.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const draftEstimateIds = ctx.db
    .select()
    .from(estimates)
    .where(eq(estimates.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.uiStatus, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const rawId = rawIdJson(keep.sourceId);
  for (const [table, label] of CLIENT_LINKED_TABLES) {
    if (!hasColumn(ctx, table, "client_source_id")) continue;
    counts[label] = changes(
      sqlite
        .prepare(`UPDATE "${table}" SET client_source_id = ? WHERE client_source_id = ?`)
        .run(keep.sourceId, dup.sourceId),
    );
    if (!counts[label] || !hasColumn(ctx, table, "raw_json")) continue;
    // The FreshBooks client id inside the stored record, on the rows that just moved.
    for (const key of RAW_CLIENT_KEYS) {
      sqlite
        .prepare(
          `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.${key}', json(?))
           WHERE client_source_id = ? AND json_valid(raw_json)
             AND CAST(json_extract(raw_json, '$.${key}') AS TEXT) = ?`,
        )
        .run(rawId, keep.sourceId, dup.sourceId);
    }
  }

  counts.draftsReaddressed = readdressDrafts(ctx, keep, draftInvoiceIds, draftEstimateIds);
  counts.contacts = moveContacts(ctx, keep, dup);
  counts.clientAccess = moveClientAccess(ctx, keep, dup);

  // Client portal: the invited team (an address the kept client already has stays once), then the
  // open sessions and sign-in links, which stay valid because the addresses moved with them.
  counts.portalTeam = changes(
    sqlite
      .prepare(
        "UPDATE OR IGNORE client_portal_members SET client_source_id = ? WHERE client_source_id = ?",
      )
      .run(keep.sourceId, dup.sourceId),
  );
  sqlite.prepare("DELETE FROM client_portal_members WHERE client_source_id = ?").run(dup.sourceId);
  moveClientPortalRows(sqlite, dup.sourceId, keep.sourceId);

  // Saved card: one per client.
  let droppedCard: Merged["droppedCard"] = null;
  const dupCard = getSavedCard(ctx.db, dup.sourceId);
  if (dupCard) {
    if (getSavedCard(ctx.db, keep.sourceId)) {
      droppedCard = { paymentMethodId: dupCard.paymentMethodId, label: cardLabel(dupCard) };
      sqlite
        .prepare("DELETE FROM client_payment_methods WHERE client_source_id = ?")
        .run(dup.sourceId);
      counts.savedCard = 0;
    } else {
      sqlite
        .prepare(
          "UPDATE client_payment_methods SET client_source_id = ? WHERE client_source_id = ?",
        )
        .run(keep.sourceId, dup.sourceId);
      counts.savedCard = 1;
    }
  }

  // Delete the duplicate (FreshBooks: "delete the duplicate client profile"), noting where it went.
  const raw = isRecord(dup.rawJson) ? dup.rawJson : {};
  const now = new Date().toISOString();
  ctx.db
    .update(clients)
    .set({
      visibilityState: 1,
      updatedAt: now,
      rawJson: { ...raw, vis_state: 1, merged_into: keep.sourceId, merged_at: now },
    })
    .where(eq(clients.sourceId, dup.sourceId))
    .run();

  recomputeClientBalances(ctx.db, keep.sourceId);
  recomputeClientBalances(ctx.db, dup.sourceId);
  return { counts, droppedCard };
}

export const mergeClients = defineOp({
  access: "session",
  input: MergeClientsInput,
  run: async (ctx, { sourceId, duplicateSourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can merge clients");
    if (sourceId === duplicateSourceId)
      throw new OpError(400, "Choose two different clients to merge.");

    const result = inTransaction(ctx.db, () => {
      // Read inside the transaction, so nothing changes between the check and the move.
      const keep = requireClient(ctx, sourceId, "Client");
      const dup = requireClient(ctx, duplicateSourceId, "Duplicate client");
      const merged = mergeClientRecords(ctx, keep, dup);
      // The activity log entry is written in the same transaction as the merge.
      ctx.services.recordEvent("clients.merged", "domain-api", {
        userSourceId: auth.userSourceId,
        clientSourceId: keep.sourceId,
        clientName: clientDisplayName(keep),
        mergedClientSourceId: dup.sourceId,
        mergedClientName: clientDisplayName(dup),
        moved: merged.counts,
        removedCard: merged.droppedCard?.label ?? null,
      });
      return { ...merged, keepName: clientDisplayName(keep), dupName: clientDisplayName(dup) };
    });

    // Detach the card that was dropped (the kept client's card stays). After the commit, best
    // effort: the merge has happened either way.
    let cardDetached: boolean | null = null;
    if (result.droppedCard) {
      const stripe = getStripeConfig(ctx);
      cardDetached = false;
      if (stripe) {
        try {
          await detachStripePaymentMethod(stripe, result.droppedCard.paymentMethodId);
          cardDetached = true;
        } catch (err) {
          ctx.services.recordEvent("stripe.card_remove_failed", "domain-api", {
            clientSourceId: duplicateSourceId,
            message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          });
        }
      }
    }

    return {
      ok: true as const,
      data: {
        sourceId,
        name: result.keepName,
        mergedSourceId: duplicateSourceId,
        mergedName: result.dupName,
        moved: result.counts,
        removedCard: result.droppedCard?.label ?? null,
        cardDetached,
      },
    };
  },
});

export const clientMergeOps = { "clients.merge": mergeClients } as const;
