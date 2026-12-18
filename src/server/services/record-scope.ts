/**
 * Row-level scoping: which expenses, time entries and projects a member may see and change.
 *
 * The module flags in ROLE_DEFINITIONS decide which *kinds* of record a role can open
 * (checkApiEndpointPermission). This decides which *rows*, following the role descriptions:
 *
 * - Expenses: everyone who approves expenses or keeps the books (owner, admin, manager, accountant)
 *   sees every expense. Anyone else (employee) sees and changes only the expenses they logged.
 * - Time entries: everyone who may view all time entries or approve time (owner, admin, manager)
 *   sees every entry. Anyone else (employee, contractor) sees and changes only their own hours.
 * - Projects: owners, admins, managers and accountants see every project. Employees and contractors
 *   see only the projects they are assigned to (Team → member → projects); any other project answers
 *   404. Employees may edit their assigned projects but not add new ones; contractors only view them.
 *   Time a member logged on a project they've since been taken off stays visible as their own time.
 * - Clients: anyone who bills, approves or keeps the books (owner, admin, manager, accountant) sees
 *   every client. An employee sees only the clients tied to their work: clients of the projects
 *   they're assigned to, and of the time entries and expenses they logged. Those clients are
 *   read-only to them (FreshBooks: team members see the clients they work with; adding and editing
 *   clients is for roles that bill them).
 *
 * - Client Access (Team → member → Client Access, as in FreshBooks): owners and admins can limit any
 *   member but an owner to some clients ("Only Specific Clients Visible") or hide some ("All Clients
 *   Visible" except a few). It narrows every record tied to a client: the client and its contacts,
 *   invoices, estimates, payments, credit notes, recurring templates, retainers, projects, time
 *   entries, expenses and sent emails, plus their child rows. Records with no client stay visible.
 *   An employee also sees the clients picked for them (read-only), besides the ones they work with.
 *
 * Custom permissions widen the scope through the same flags: granting an employee
 * canApproveTimeAndExpenses or canViewAllTimeEntries lets them see everyone's records.
 *
 * The rules are applied by src/server/ops/record-scope.ts, which the generic resources ops, the
 * expense ops and (through those ops) the MCP tools all call.
 */
import { seesAllClients, seesAllProjects } from "../../shared/roles";
import { clientAccessAllows, restrictsClients } from "../../shared/client-access";
import type { ClientAccess } from "../../shared/client-access";
import type { TeamMemberRecord } from "./auth-service";

export type RecordScope = {
  expenses: "all" | "own";
  timeEntries: "all" | "own";
  projects: "all" | "assigned";
  /** Contractors view their assigned projects but can't change them. */
  projectsReadOnly: boolean;
  clients: "all" | "related";
  /** IDs that mark a record as this member's (their user id, and their identity UUID if any). */
  ownerIds: ReadonlySet<string>;
  /** The member's own user id: what new records they create are attributed to. */
  userSourceId: string;
  assignedProjectIds: ReadonlySet<string>;
  /** Client Access, or null when the member sees every client (owners, and the default). */
  clientAccess: ClientAccess | null;
  /**
   * Projects the member is the project manager of (FreshBooks: a project manager can edit the
   * project and see all of its team's time, https://support.freshbooks.com/hc/en-us/articles/360004026291).
   * They see these projects and every time entry on them, as if assigned.
   */
  managedProjectIds: ReadonlySet<string>;
};

type ScopeMember = Pick<
  TeamMemberRecord,
  "role" | "userSourceId" | "assignedProjectIds" | "permissions"
> &
  Partial<Pick<TeamMemberRecord, "clientAccess">>;

export function recordScopeFor(
  member: ScopeMember,
  extraOwnerIds: Array<string | null | undefined> = [],
  managedProjectIds: Iterable<string> = [],
): RecordScope {
  const { capabilities: caps, modules } = member.permissions;
  const ownerIds = new Set(
    [member.userSourceId, ...extraOwnerIds].filter((v): v is string => Boolean(v)),
  );
  return {
    expenses: caps.canApproveTimeAndExpenses || modules.accounting ? "all" : "own",
    timeEntries: caps.canViewAllTimeEntries || caps.canApproveTimeAndExpenses ? "all" : "own",
    projects: seesAllProjects(member.permissions) ? "all" : "assigned",
    projectsReadOnly: member.role === "contractor" && !seesAllProjects(member.permissions),
    clients: seesAllClients(member.permissions) ? "all" : "related",
    ownerIds,
    userSourceId: member.userSourceId,
    assignedProjectIds: new Set(member.assignedProjectIds.map(String)),
    clientAccess:
      member.role !== "owner" && member.clientAccess && restrictsClients(member.clientAccess)
        ? member.clientAccess
        : null,
    managedProjectIds: new Set([...managedProjectIds].map(String)),
  };
}

/** Whether Client Access lets the member see records of this client. Records with no client pass. */
export function clientAllowed(scope: RecordScope, clientSourceId: string | null): boolean {
  if (!scope.clientAccess || !clientSourceId) return true;
  return clientAccessAllows(scope.clientAccess, clientSourceId);
}

/** Clients picked for the member under "Only Specific Clients Visible". */
export function pickedClient(scope: RecordScope, clientSourceId: string): boolean {
  return (
    scope.clientAccess?.mode === "specific" && scope.clientAccess.clientIds.includes(clientSourceId)
  );
}

/** True when the member sees every record of every scoped kind (no filtering needed). */
export function isUnscoped(scope: RecordScope): boolean {
  return (
    scope.expenses === "all" &&
    scope.timeEntries === "all" &&
    scope.projects === "all" &&
    scope.clients === "all" &&
    scope.clientAccess === null
  );
}

/**
 * How a record is tied to a client, for Client Access: through its own client field, or through a
 * parent record (a line of an invoice, a tax of an expense, ...). `table`/`id` name the parent row.
 */
export type ClientLink =
  | { kind: "client"; clientSourceId: string | null }
  | { kind: "parent"; table: ClientParentTable; sourceId: string | null }
  | { kind: "none" };

export type ClientParentTable = "invoices" | "estimates" | "credit_notes" | "projects" | "expenses";

/** Resources with their own client field. */
const DIRECT_CLIENT_RESOURCES = new Set([
  "clientContacts",
  "invoices",
  "estimates",
  "payments",
  "onlinePaymentOrders",
  "creditNotes",
  "recurringProfiles",
  "invoiceProfiles",
  "retainers",
  "sentEmails",
  "expenses",
  "projects",
]);

/** Child resources and the parent (table, id field) that carries their client. */
const PARENT_CLIENT_RESOURCES: Record<string, [ClientParentTable, ...string[]]> = {
  invoiceLines: ["invoices", "invoiceSourceId", "invoice_source_id"],
  invoicePaymentOptions: ["invoices", "invoiceSourceId", "invoice_source_id"],
  paymentOptions: ["invoices", "invoiceSourceId", "invoice_source_id"],
  estimateLines: ["estimates", "estimateSourceId", "estimate_source_id"],
  creditNoteLines: ["credit_notes", "creditNoteSourceId", "credit_note_source_id"],
  projectServices: ["projects", "projectSourceId", "project_source_id"],
  expenseTaxes: ["expenses", "expenseSourceId", "expense_source_id"],
  expenseAttachments: ["expenses", "expenseSourceId", "expense_source_id"],
};

/** Resources Client Access applies to. */
export const CLIENT_LINKED_RESOURCES: ReadonlySet<string> = new Set([
  "clients",
  "timeEntries",
  ...DIRECT_CLIENT_RESOURCES,
  ...Object.keys(PARENT_CLIENT_RESOURCES),
]);

/** Resources whose rows are filtered by a scope. Others are governed by module checks only. */
export const SCOPED_RESOURCES = new Set([
  "expenses",
  "expenseTaxes",
  "expenseAttachments",
  "timeEntries",
  "projects",
  "projectServices",
  "clients",
  "clientContacts",
  ...CLIENT_LINKED_RESOURCES,
]);

/** How a row of `resource` is tied to a client (see ClientLink). Time entries: their own client, else their project's. */
export function clientLinkOf(resource: string, row: Record<string, unknown>): ClientLink {
  if (resource === "clients")
    return { kind: "client", clientSourceId: field(row, "sourceId", "source_id") };
  if (resource === "timeEntries") {
    const client = field(row, "clientSourceId", "client_source_id");
    if (client) return { kind: "client", clientSourceId: client };
    return {
      kind: "parent",
      table: "projects",
      sourceId: field(row, "projectSourceId", "project_source_id"),
    };
  }
  if (DIRECT_CLIENT_RESOURCES.has(resource))
    return { kind: "client", clientSourceId: field(row, "clientSourceId", "client_source_id") };
  const parent = PARENT_CLIENT_RESOURCES[resource];
  if (parent) {
    const [table, ...keys] = parent;
    return { kind: "parent", table, sourceId: field(row, ...keys) };
  }
  return { kind: "none" };
}

/** Resources a member with clients scope "related" may read but not create, change or delete. */
export const READ_ONLY_CLIENT_RESOURCES = new Set(["clients", "clientContacts"]);

type Row = Record<string, unknown>;

function field(row: Row, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return null;
}

export function ownsExpense(scope: RecordScope, row: Row): boolean {
  if (scope.expenses === "all") return true;
  const staff = field(row, "staffSourceId", "staff_source_id");
  return staff !== null && scope.ownerIds.has(staff);
}

/** The member's own time entry (whatever they may see of others'). */
export function isOwnTimeEntry(scope: RecordScope, row: Row): boolean {
  const identity = field(row, "identitySourceId", "identity_source_id");
  return identity !== null && scope.ownerIds.has(identity);
}

export function ownsTimeEntry(scope: RecordScope, row: Row): boolean {
  if (scope.timeEntries === "all") return true;
  if (isOwnTimeEntry(scope, row)) return true;
  // A project manager sees the team's time on the projects they manage.
  const project = field(row, "projectSourceId", "project_source_id");
  return project !== null && scope.managedProjectIds.has(project);
}

export function canSeeProject(scope: RecordScope, projectSourceId: string | null): boolean {
  if (scope.projects === "all") return true;
  return (
    projectSourceId !== null &&
    (scope.assignedProjectIds.has(projectSourceId) || scope.managedProjectIds.has(projectSourceId))
  );
}

/**
 * Whether a row of `resource` is visible. `expenseOwned(id)` answers for child rows of an expense
 * (taxes, attachments), which carry only the expense id. `clientRelated(id)` answers whether a
 * client is tied to the member's work (only asked when the clients scope is "related").
 */
export function canSeeRow(
  scope: RecordScope,
  resource: string,
  row: Row,
  expenseOwned: (expenseSourceId: string) => boolean,
  clientRelated: (clientSourceId: string) => boolean = () => false,
): boolean {
  switch (resource) {
    case "expenses":
      return ownsExpense(scope, row);
    case "expenseTaxes":
    case "expenseAttachments": {
      if (scope.expenses === "all") return true;
      const id = field(row, "expenseSourceId", "expense_source_id");
      return id !== null && expenseOwned(id);
    }
    case "timeEntries":
      return ownsTimeEntry(scope, row);
    case "projects":
      return canSeeProject(scope, field(row, "sourceId", "source_id"));
    case "projectServices":
      return canSeeProject(scope, field(row, "projectSourceId", "project_source_id"));
    case "clients": {
      if (scope.clients === "all") return true;
      const id = field(row, "sourceId", "source_id");
      return id !== null && clientRelated(id);
    }
    case "clientContacts": {
      if (scope.clients === "all") return true;
      const id = field(row, "clientSourceId", "client_source_id");
      return id !== null && clientRelated(id);
    }
    default:
      return true;
  }
}
