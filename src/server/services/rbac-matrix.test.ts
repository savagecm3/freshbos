/**
 * Table-driven check of checkApiEndpointPermission: every role against every API area and method.
 *
 * The expected roles are written out by hand from each role's description and its module and
 * capability flags (src/server/services/auth-service.ts ROLE_DEFINITIONS), not derived from the
 * function under test:
 *   owner      everything
 *   admin      every module; can delete; cannot use owner-only admin tooling
 *   manager    clients, invoices, estimates, payments, expenses, bills, vendors, projects, time,
 *              reports, items, dashboard, team (read-only); creates invoices; never deletes
 *   accountant dashboard, invoices (read-only), payments, expenses, bills, vendors, accounting
 *              (posts journal entries), reports, banking (manages connections)
 *   employee   clients, expenses, projects, time tracking
 *   contractor projects, time tracking
 */
import { describe, expect, it } from "vite-plus/test";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  checkApiEndpointPermission,
  normalizeRoleName,
  resolveMemberPermissions,
  sanitizeCustomPermissions,
} from "./auth-service";
import type { RoleName } from "./auth-service";

const ROLES: RoleName[] = ["owner", "admin", "manager", "accountant", "employee", "contractor"];

const ALL = "owner admin manager accountant employee contractor";
const NONE = "";
/** Everyone with the projects or time tracking module (accountants have neither). */
const TIME = "owner admin manager employee contractor";

// [method, path, roles allowed]
const MATRIX: Array<[string, string, string]> = [
  // Identity and credential tables are never exposed through the generic API, not even to owners.
  ["GET", "/api/resources/users", NONE],
  ["GET", "/api/resources/users/1", NONE],
  ["POST", "/api/resources/memberships", NONE],
  ["GET", "/api/resources/businessMemberships", NONE],
  ["GET", "/api/resources/accounts", NONE],
  ["PUT", "/api/resources/businessSettings/1", NONE],
  ["DELETE", "/api/resources/businesses/1", NONE],

  // Personal endpoints: every signed-in member.
  ["GET", "/api/auth/session", ALL],
  ["POST", "/api/auth/logout", ALL],
  ["POST", "/api/auth/change-password", ALL],
  ["PUT", "/api/auth/profile", ALL],
  ["GET", "/api/auth/tokens", ALL],
  ["POST", "/api/auth/tokens", ALL],
  ["DELETE", "/api/auth/tokens/tok_1", ALL],
  ["POST", "/api/mcp", ALL],
  ["GET", "/api/notifications", ALL],
  ["POST", "/api/notifications/mark-read", ALL],
  ["GET", "/api/team-members/roles", ALL],
  ["GET", "/api/business-profile", ALL],
  ["GET", "/api/businesses", ALL],

  // Owner-only tooling and owner/admin-only imports.
  ["GET", "/api/admin/status", "owner"],
  ["GET", "/api/admin/export", "owner"],
  ["POST", "/api/admin/set-password", "owner"],
  ["POST", "/api/import/freshbooks/start", "owner admin"],
  ["GET", "/api/import/freshbooks", "owner admin"],

  // Team members: managers may look, only owners/admins change.
  ["GET", "/api/team-members", "owner admin manager"],
  ["POST", "/api/team-members", "owner admin"],
  ["PUT", "/api/team-members/5", "owner admin"],
  ["PUT", "/api/team-members/5/permissions", "owner admin"],
  ["DELETE", "/api/team-members/5", "owner admin"],

  // Banking.
  ["GET", "/api/resources/bankConnections", "owner admin accountant"],
  ["GET", "/api/resources/bankTransactions", "owner admin accountant"],
  ["POST", "/api/banking/import-statement", "owner admin accountant"],
  ["POST", "/api/resources/bankTransactions", "owner admin accountant"],
  ["DELETE", "/api/resources/bankConnections/1", "owner admin"],
  // Bank reconciliation: the Banking module to read, Manage Bank Connections to change.
  ["GET", "/api/banking/reconciliations", "owner admin accountant"],
  ["GET", "/api/banking/reconciliations/rec-1", "owner admin accountant"],
  ["POST", "/api/banking/reconciliations", "owner admin accountant"],
  ["PATCH", "/api/banking/reconciliations/rec-1", "owner admin accountant"],
  ["POST", "/api/banking/reconciliations/rec-1/clear", "owner admin accountant"],
  ["POST", "/api/banking/reconciliations/rec-1/finish", "owner admin accountant"],
  ["POST", "/api/banking/reconciliations/rec-1/undo", "owner admin accountant"],
  ["DELETE", "/api/banking/reconciliations/rec-1", "owner admin"],
  ["GET", "/api/banking/transactions/tx-1/match", "owner admin accountant"],
  ["POST", "/api/banking/transactions/tx-1/match", "owner admin accountant"],
  ["POST", "/api/banking/transactions/tx-1/unmatch", "owner admin accountant"],

  // Settings.
  ["GET", "/api/settings", "owner admin"],
  ["PUT", "/api/settings/emails", "owner admin"],
  ["PUT", "/api/business-profile", "owner admin"],
  ["POST", "/api/businesses", "owner admin"],

  // Reports.
  ["GET", "/api/reports/profit-loss", "owner admin manager accountant"],
  ["GET", "/api/reports/balance-sheet", "owner admin manager accountant"],

  // Invoices and invoice-like documents: accountants read, managers and up write, owners/admins delete.
  ["GET", "/api/resources/invoices", "owner admin manager accountant"],
  ["GET", "/api/resources/invoices/1", "owner admin manager accountant"],
  ["POST", "/api/resources/invoices", "owner admin manager"],
  ["PUT", "/api/resources/invoices/1", "owner admin manager"],
  ["PATCH", "/api/resources/invoices/1", "owner admin manager"],
  ["DELETE", "/api/resources/invoices/1", "owner admin"],
  ["POST", "/api/resources/invoices/1/actions/mark_sent", "owner admin manager"],
  ["GET", "/api/resources/invoiceLines", "owner admin manager accountant"],
  ["GET", "/api/invoices/1/pdf", "owner admin manager accountant"],
  ["POST", "/api/invoices/1/share-link", "owner admin manager"],
  ["GET", "/api/resources/recurringProfiles", "owner admin manager accountant"],
  ["POST", "/api/resources/recurringProfiles", "owner admin manager"],
  ["POST", "/api/resources/retainers", "owner admin manager"],

  // Accounting.
  ["GET", "/api/resources/journalEntryAccounts", "owner admin accountant"],
  ["POST", "/api/resources/journalEntryAccounts", "owner admin accountant"],
  ["POST", "/api/resources/manualJournalEntries", "owner admin accountant"],
  ["DELETE", "/api/resources/manualJournalEntries/1", "owner admin"],
  ["GET", "/api/tax-payments", "owner admin accountant"],
  ["POST", "/api/tax-payments", "owner admin accountant"],
  ["PATCH", "/api/tax-payments/taxpay-1", "owner admin accountant"],
  ["DELETE", "/api/tax-payments/taxpay-1", "owner admin"],

  // Estimates.
  ["GET", "/api/resources/estimates", "owner admin manager"],
  ["POST", "/api/resources/estimates", "owner admin manager"],
  ["GET", "/api/estimates/1/pdf", "owner admin manager"],

  // Payments, credit notes, checkout links (payments or invoices module).
  ["GET", "/api/resources/payments", "owner admin manager accountant"],
  ["POST", "/api/resources/payments", "owner admin manager accountant"],
  ["DELETE", "/api/resources/payments/1", "owner admin"],
  ["POST", "/api/resources/creditNotes", "owner admin manager accountant"],
  ["GET", "/api/resources/otherIncomes", "owner admin manager accountant"],
  ["POST", "/api/checkout-links/1/share-link", "owner admin manager accountant"],

  // Expenses.
  ["GET", "/api/resources/expenses", "owner admin manager accountant employee"],
  ["POST", "/api/resources/expenses", "owner admin manager accountant employee"],
  ["DELETE", "/api/resources/expenses/1", "owner admin"],
  ["GET", "/api/expenses/duplicates", "owner admin manager accountant employee"],
  ["GET", "/api/resources/expenseCategories", "owner admin manager accountant employee"],

  // Clients (clients or invoices module).
  ["GET", "/api/resources/clients", "owner admin manager accountant employee"],
  ["GET", "/api/clients/1/statement", "owner admin manager accountant employee"],
  ["DELETE", "/api/resources/clients/1", "owner admin"],
  // Changing clients needs the Clients module, or invoices the member can write (the invoice
  // editor's "Add client"). Accountants read clients through Invoices but don't change them;
  // employees see the clients they work with, read-only.
  ["POST", "/api/resources/clients", "owner admin manager"],
  ["PUT", "/api/resources/clients/1", "owner admin manager"],
  ["PATCH", "/api/resources/clients/1", "owner admin manager"],
  ["POST", "/api/resources/clientContacts", "owner admin manager"],
  ["POST", "/api/resources/clients/1/actions/archive", "owner admin manager"],

  // Time tracking and projects.
  ["GET", "/api/resources/timeEntries", TIME],
  ["POST", "/api/resources/timeEntries", TIME],
  ["DELETE", "/api/resources/timeEntries/1", "owner admin"],
  ["GET", "/api/resources/tasks", TIME],
  ["GET", "/api/resources/projects", TIME],
  ["GET", "/api/resources/projectServices", TIME],

  // Bills and vendors.
  ["GET", "/api/resources/bills", "owner admin manager accountant"],
  ["POST", "/api/resources/billPayments", "owner admin manager accountant"],
  ["GET", "/api/resources/billVendors", "owner admin manager accountant"],

  // Items and taxes (items or invoices module).
  ["GET", "/api/resources/items", "owner admin manager accountant"],
  ["GET", "/api/resources/taxes", "owner admin manager accountant"],
  ["POST", "/api/resources/items", "owner admin manager"],
  ["PUT", "/api/resources/taxes/1", "owner admin manager"],

  // Dashboard, apps, email, files.
  ["GET", "/api/dashboard", "owner admin manager accountant"],
  ["GET", "/api/apps/expense-categorizer/stats", "owner admin"],
  ["GET", "/api/emails", "owner admin manager accountant"],
  ["POST", "/api/emails/send", "owner admin manager accountant"],
  // Invoice and estimate activity history (read by the invoice and estimate pages).
  ["GET", "/api/resources/auditLogs", "owner admin manager accountant"],
  ["GET", "/api/files", "owner admin manager accountant employee"],
  ["POST", "/api/files/upload", "owner admin manager accountant employee"],

  // Anything not listed is deny-by-default: owners and admins only.
  ["GET", "/api/resources/webhookCallbacks", "owner admin"],
  ["GET", "/api/some-future-endpoint", "owner admin"],
  ["POST", "/api/some-future-endpoint", "owner admin"],
];

describe("checkApiEndpointPermission (role × endpoint × method)", () => {
  const cases = MATRIX.flatMap(([method, path, allowed]) => {
    const allowedSet = new Set(allowed.split(" ").filter(Boolean));
    return ROLES.map((role) => [method, path, role, allowedSet.has(role)] as const);
  });

  it.each(cases)("%s %s as %s -> allowed=%s", (method, path, role, expected) => {
    const result = checkApiEndpointPermission(method, path, resolveMemberPermissions(role));
    expect(result.allowed).toBe(expected);
    if (!expected) expect(result.reason).toBeTruthy();
  });

  it("treats HEAD and OPTIONS like reads, never as writes", () => {
    const accountant = resolveMemberPermissions("accountant");
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(
        checkApiEndpointPermission(method, "/api/resources/invoices", accountant).allowed,
      ).toBe(true);
    }
  });

  it("explains which module or capability is missing", () => {
    const contractor = resolveMemberPermissions("contractor");
    expect(checkApiEndpointPermission("GET", "/api/resources/invoices", contractor)).toMatchObject({
      allowed: false,
      requiredModule: "invoices",
    });
    const manager = resolveMemberPermissions("manager");
    expect(
      checkApiEndpointPermission("DELETE", "/api/resources/invoices/1", manager),
    ).toMatchObject({
      allowed: false,
      requiredCapability: "canDeleteRecords",
    });
    const accountant = resolveMemberPermissions("accountant");
    expect(checkApiEndpointPermission("POST", "/api/resources/invoices", accountant)).toMatchObject(
      {
        allowed: false,
        requiredCapability: "canCreateInvoices",
      },
    );
  });
});

describe("custom permission overrides", () => {
  it("can grant a module to a lower role without raising its level", () => {
    const employee = resolveMemberPermissions("employee", { modules: { invoices: true } });
    expect(employee.level).toBe(30);
    expect(checkApiEndpointPermission("GET", "/api/resources/invoices", employee).allowed).toBe(
      true,
    );
    // Read access only: creating invoices is a separate capability.
    expect(checkApiEndpointPermission("POST", "/api/resources/invoices", employee).allowed).toBe(
      false,
    );
    // Settings changes need the admin level, which overrides can never grant.
    const withSettings = resolveMemberPermissions("employee", {
      modules: { settings: true },
      level: 100,
    });
    expect(withSettings.level).toBe(30);
    expect(checkApiEndpointPermission("GET", "/api/settings", withSettings).allowed).toBe(true);
    expect(checkApiEndpointPermission("PUT", "/api/settings/emails", withSettings).allowed).toBe(
      false,
    );
    expect(checkApiEndpointPermission("GET", "/api/admin/status", withSettings).allowed).toBe(
      false,
    );
  });

  it("lets a module that only opens another area for reading never write to it", () => {
    const allowed = (perms: ReturnType<typeof resolveMemberPermissions>, m: string, p: string) =>
      checkApiEndpointPermission(m, p, perms).allowed;
    // A manager with Clients turned off still adds a client from the invoice editor.
    const manager = resolveMemberPermissions("manager", { modules: { clients: false } });
    expect(allowed(manager, "POST", "/api/resources/clients")).toBe(true);
    // ...but not once invoices are read-only for them too.
    const readOnly = resolveMemberPermissions("manager", {
      modules: { clients: false, payments: false, itemsAndServices: false },
      capabilities: { canCreateInvoices: false },
    });
    expect(allowed(readOnly, "GET", "/api/resources/clients")).toBe(true);
    expect(checkApiEndpointPermission("POST", "/api/resources/clients", readOnly)).toMatchObject({
      allowed: false,
      requiredModule: "clients",
    });
    expect(allowed(readOnly, "PUT", "/api/resources/clients/1")).toBe(false);
    expect(allowed(readOnly, "POST", "/api/resources/payments")).toBe(false);
    expect(allowed(readOnly, "POST", "/api/resources/items")).toBe(false);
    // Projects and time tracking open each other read-only.
    const timeOnly = resolveMemberPermissions("employee", { modules: { projects: false } });
    expect(allowed(timeOnly, "GET", "/api/resources/projects")).toBe(true);
    expect(allowed(timeOnly, "PUT", "/api/resources/projects/1")).toBe(false);
    expect(allowed(timeOnly, "POST", "/api/projects/1/comments")).toBe(false);
    const projectsOnly = resolveMemberPermissions("employee", { modules: { timeTracking: false } });
    expect(allowed(projectsOnly, "GET", "/api/resources/timeEntries")).toBe(true);
    expect(allowed(projectsOnly, "POST", "/api/resources/timeEntries")).toBe(false);
    // The bill editor adds vendors inline.
    const bills = resolveMemberPermissions("manager", { modules: { vendors: false } });
    expect(allowed(bills, "POST", "/api/resources/billVendors")).toBe(true);
  });

  it("can take access away from admins but never from owners", () => {
    const admin = resolveMemberPermissions("admin", {
      modules: { banking: false },
      capabilities: { canDeleteRecords: false },
    });
    expect(checkApiEndpointPermission("GET", "/api/resources/bankConnections", admin).allowed).toBe(
      false,
    );
    expect(checkApiEndpointPermission("DELETE", "/api/resources/expenses/1", admin).allowed).toBe(
      false,
    );

    const owner = resolveMemberPermissions("owner", {
      modules: { banking: false, settings: false },
      capabilities: { canDeleteRecords: false },
    });
    for (const k of ALL_MODULE_KEYS) expect(owner.modules[k]).toBe(true);
    for (const k of ALL_CAPABILITY_KEYS) expect(owner.capabilities[k]).toBe(true);
  });

  it("drops non-boolean values and grants the editor does not hold", () => {
    expect(sanitizeCustomPermissions("nope")).toBeNull();
    expect(sanitizeCustomPermissions({ modules: { invoices: "yes" } })).toBeNull();
    const manager = resolveMemberPermissions("manager");
    const sanitized = sanitizeCustomPermissions(
      {
        modules: { settings: true, banking: true, invoices: false },
        capabilities: { canDeleteRecords: true, canCreateInvoices: true },
      },
      manager,
    );
    // The manager cannot hand out settings, banking or deleting; removing access is always fine.
    expect(sanitized).toEqual({
      modules: { invoices: false },
      capabilities: { canCreateInvoices: true },
    });
  });
});

describe("normalizeRoleName", () => {
  it("maps aliases and defaults unknown roles to the least-privileged staff role", () => {
    expect(normalizeRoleName(" Business_Owner ")).toBe("owner");
    expect(normalizeRoleName("Administrator")).toBe("admin");
    expect(normalizeRoleName("project_manager")).toBe("manager");
    expect(normalizeRoleName("bookkeeper")).toBe("accountant");
    expect(normalizeRoleName("freelancer")).toBe("contractor");
    expect(normalizeRoleName("superuser")).toBe("employee");
    expect(normalizeRoleName(undefined)).toBe("employee");
    expect(normalizeRoleName(null)).toBe("employee");
  });
});
