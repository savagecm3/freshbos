/**
 * Client Access: which clients a team member can see, as in FreshBooks (Team → member → Client
 * Access, https://support.freshbooks.com/hc/en-us/articles/115002261367):
 *
 * - "all": All Clients Visible, optionally except some (`clientIds` are the excluded clients).
 * - "specific": Only Specific Clients Visible (`clientIds` are the clients they see).
 *
 * Owners always see every client. A member's role still decides which kinds of record they open;
 * Client Access narrows the rows to the clients they may see (src/server/services/record-scope.ts).
 * Plain data, safe to import from client and server code.
 */
export type ClientAccessMode = "all" | "specific";

export type ClientAccess = {
  mode: ClientAccessMode;
  /** Excluded clients for "all", visible clients for "specific". */
  clientIds: string[];
};

/** FreshBooks allows up to 2,500 specific clients per member. */
export const MAX_CLIENT_ACCESS_IDS = 2500;

export const DEFAULT_CLIENT_ACCESS: ClientAccess = { mode: "all", clientIds: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A stored or submitted value as a ClientAccess; anything unrecognised is the default (all clients). */
export function normalizeClientAccess(input: unknown): ClientAccess {
  if (!isRecord(input)) return { ...DEFAULT_CLIENT_ACCESS, clientIds: [] };
  const mode: ClientAccessMode = input.mode === "specific" ? "specific" : "all";
  const ids = Array.isArray(input.clientIds) ? input.clientIds : [];
  const clientIds = [
    ...new Set(
      ids
        .filter((v) => typeof v === "string" || typeof v === "number")
        .map((v) => String(v).trim())
        .filter((v) => v && v.length <= 100),
    ),
  ].slice(0, MAX_CLIENT_ACCESS_IDS);
  return { mode, clientIds };
}

/** True when the access leaves out at least one client. */
export function restrictsClients(access: ClientAccess): boolean {
  return access.mode === "specific" || access.clientIds.length > 0;
}

/** Whether a client is visible under `access`. */
export function clientAccessAllows(access: ClientAccess, clientSourceId: string): boolean {
  const listed = access.clientIds.includes(clientSourceId);
  return access.mode === "specific" ? listed : !listed;
}

/**
 * Client Access after `fromId` is merged into `toId` (Clients → Merge Duplicate), or null when
 * `fromId` isn't in the list. The duplicate's place in the list goes to the kept client: a member
 * who saw only the duplicate ("specific") still sees its records, now on the kept client, and a
 * member kept away from the duplicate ("all" except it) is kept away from the merged client.
 */
export function remapClientAccess(
  access: ClientAccess,
  fromId: string,
  toId: string,
): ClientAccess | null {
  if (!access.clientIds.includes(fromId)) return null;
  const clientIds = [...new Set(access.clientIds.map((id) => (id === fromId ? toId : id)))];
  return { mode: access.mode, clientIds };
}

/**
 * The team's default Client Access (Settings → Team), which members invited without one of their
 * own get when they accept the invite. All clients when it's never been set.
 */
export function defaultClientAccess(settings: Record<string, unknown>): ClientAccess {
  const team = settings.team;
  return normalizeClientAccess(
    typeof team === "object" && team !== null
      ? (team as Record<string, unknown>).defaultClientAccess
      : null,
  );
}
