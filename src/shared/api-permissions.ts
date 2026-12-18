/**
 * Which API endpoints a role may call: the server enforces it on every request
 * (src/server/ops/execute.ts), and the UI uses the same function to skip requests the signed-in
 * member's role can't make (src/client/lib/can.ts). Plain code, safe for client and server.
 */
import { ROLE_DEFINITIONS, seesAllClients, seesAllProjects } from "./roles";
import type { CapabilityKey, ModuleKey } from "./roles";

/** The parts of a member's resolved permissions the check reads. */
export type EndpointPermissions = {
  role: string;
  level: number;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
};

export type PermissionCheck = {
  allowed: boolean;
  requiredModule?: ModuleKey;
  requiredCapability?: CapabilityKey;
  reason?: string;
};

function denyModule(perms: EndpointPermissions, mod: ModuleKey, label: string): PermissionCheck {
  return {
    allowed: false,
    requiredModule: mod,
    reason: `Role '${perms.role}' does not have access to ${label}`,
  };
}

/** Resource names that must never be exposed through the generic /api/resources surface. */
export const BLOCKED_GENERIC_RESOURCES = new Set([
  "users",
  "memberships",
  "businessMemberships",
  "accounts",
  "businessSettings",
  "businesses",
]);

/**
 * Each area's module. `alt` is a second module that also opens the area, for reading: invoices
 * show their client's name, items and payments, the time tracker lists projects. When a member
 * reaches the area only through `alt`, a change also needs `altWrites` (no `altWrites`: read-only).
 * So an accountant (Clients off, invoices read-only) can't add or edit clients through Invoices,
 * while a manager with Clients turned off can still add a client from the invoice editor.
 */
const canWriteInvoices = (perms: EndpointPermissions) => perms.capabilities.canCreateInvoices;

const RESOURCE_MODULES: Array<{
  prefixes: string[];
  module: ModuleKey;
  alt?: ModuleKey;
  altWrites?: (perms: EndpointPermissions) => boolean;
  label: string;
}> = [
  {
    prefixes: [
      "/api/resources/expenses",
      "/api/resources/expenseCategories",
      "/api/resources/expenseTaxes",
      "/api/resources/expenseAttachments",
      "/api/expenses",
    ],
    module: "expenses",
    label: "Expenses",
  },
  {
    prefixes: ["/api/resources/estimates", "/api/resources/estimateLines", "/api/estimates"],
    module: "estimates",
    label: "Estimates",
  },
  {
    prefixes: [
      "/api/resources/payments",
      "/api/resources/onlinePaymentOrders",
      "/api/resources/checkoutLinks",
      "/api/resources/otherIncomes",
      "/api/resources/otherIncome",
      "/api/resources/creditNotes",
      "/api/resources/creditNoteLines",
      "/api/checkout-links",
    ],
    module: "payments",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Payments",
  },
  {
    prefixes: ["/api/resources/clients", "/api/resources/clientContacts", "/api/clients"],
    module: "clients",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Clients",
  },
  {
    prefixes: [
      "/api/resources/timeEntries",
      "/api/resources/services",
      "/api/resources/serviceRates",
      "/api/resources/tasks",
    ],
    module: "timeTracking",
    alt: "projects",
    label: "Time Tracking",
  },
  {
    // /api/projects/:id/comments and /files: the project's discussion and files.
    prefixes: ["/api/resources/projects", "/api/resources/projectServices", "/api/projects"],
    module: "projects",
    alt: "timeTracking",
    label: "Projects",
  },
  {
    prefixes: [
      "/api/resources/bills",
      "/api/resources/billLines",
      "/api/resources/billPayments",
      "/api/bills",
    ],
    module: "bills",
    label: "Bills",
  },
  // The bill editor adds vendors inline.
  {
    prefixes: ["/api/resources/billVendors"],
    module: "vendors",
    alt: "bills",
    altWrites: () => true,
    label: "Vendors",
  },
  {
    prefixes: ["/api/resources/items", "/api/resources/taxes"],
    module: "itemsAndServices",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Items & Services",
  },
  { prefixes: ["/api/dashboard"], module: "dashboard", label: "the Dashboard" },
  { prefixes: ["/api/apps"], module: "apps", label: "Apps" },
  {
    prefixes: ["/api/emails", "/api/resources/sentEmails"],
    module: "invoices",
    alt: "estimates",
    altWrites: () => true,
    label: "Email",
  },
  // The activity history shown on invoice and estimate pages.
  {
    prefixes: ["/api/resources/auditLogs"],
    module: "invoices",
    alt: "estimates",
    label: "Activity",
  },
  {
    prefixes: ["/api/files"],
    module: "expenses",
    alt: "invoices",
    altWrites: canWriteInvoices,
    label: "Files",
  },
];

/**
 * Checks if a request to an API path/method is permitted for the given user's resolved permissions.
 * Deny by default: any path that is not explicitly listed is only available to owners and admins.
 * Authentication (a valid session) is enforced separately by the API middleware.
 */
export function checkApiEndpointPermission(
  method: string,
  pathname: string,
  perms: EndpointPermissions,
): PermissionCheck {
  const isMutation =
    method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
  const isDelete = method === "DELETE";

  // Generic access to identity/credential tables is never allowed, for any role.
  const resourceMatch = pathname.match(/^\/api\/resources\/([^/]+)/);
  if (resourceMatch && BLOCKED_GENERIC_RESOURCES.has(resourceMatch[1])) {
    return { allowed: false, reason: "This resource is not available through the generic API" };
  }

  if (perms.role === "owner") return { allowed: true };

  // Personal endpoints every signed-in user may use.
  if (
    pathname === "/api/auth/session" ||
    pathname === "/api/auth/logout" ||
    pathname === "/api/auth/change-password" ||
    pathname === "/api/auth/profile" ||
    pathname === "/api/auth/tokens" ||
    pathname.startsWith("/api/auth/tokens/") ||
    pathname === "/api/auth/push" ||
    pathname.startsWith("/api/auth/push/") ||
    pathname === "/api/auth/connected-apps" ||
    pathname.startsWith("/api/auth/connected-apps/") ||
    pathname === "/api/oauth/authorize" ||
    pathname === "/api/mcp" ||
    pathname === "/api/notifications" ||
    pathname === "/api/notifications/mark-read" ||
    pathname === "/api/team-members/roles" ||
    (pathname === "/api/business-profile" && method === "GET") ||
    (pathname === "/api/businesses" && method === "GET")
  ) {
    return { allowed: true };
  }

  // Admin tooling and Settings → Backups (the whole database) are owner-only.
  if (pathname.startsWith("/api/admin/") || pathname.startsWith("/api/backups")) {
    return { allowed: false, reason: "Only the account owner can use this endpoint" };
  }

  // Importing data (Settings → Import from FreshBooks) is for owners and admins.
  if (pathname.startsWith("/api/import/")) {
    if (perms.level < ROLE_DEFINITIONS.admin.level) {
      return {
        allowed: false,
        requiredModule: "settings",
        reason: "Only owners and admins can import data",
      };
    }
    return { allowed: true };
  }

  // Discarding an emailed receipt waiting for review isn't deleting a record (a draft never reached
  // the books), so it doesn't need Delete Records. The op lets a member without it discard only their
  // own drafts (src/server/ops/domain-expense-drafts.ts); the Expenses module check below still applies.
  const isDraftDiscard = isDelete && /^\/api\/expenses\/drafts\/[^/]+$/.test(pathname);

  if (isDelete && !isDraftDiscard && !perms.capabilities.canDeleteRecords) {
    return {
      allowed: false,
      requiredCapability: "canDeleteRecords",
      reason: `Role '${perms.role}' does not have permission to delete records`,
    };
  }

  if (pathname.startsWith("/api/team-members")) {
    if (!perms.modules.teamMembers) return denyModule(perms, "teamMembers", "Team Members");
    if (
      isMutation &&
      !perms.capabilities.canInviteTeamMembers &&
      !perms.capabilities.canEditTeamRoles
    ) {
      return {
        allowed: false,
        requiredModule: "teamMembers",
        requiredCapability: "canEditTeamRoles",
        reason: `Role '${perms.role}' cannot create or modify team members`,
      };
    }
    return { allowed: true };
  }

  // Bank connections, statement imports, matching and reconciliation (/api/banking/reconciliations,
  // /api/banking/transactions/:id/match): the Banking module to read, Manage Bank Connections to change.
  if (
    pathname.startsWith("/api/banking") ||
    pathname.startsWith("/api/resources/bankConnections") ||
    pathname.startsWith("/api/resources/bankTransactions")
  ) {
    if (!perms.modules.banking) return denyModule(perms, "banking", "Bank Connections");
    if (isMutation && !perms.capabilities.canManageBankConnections) {
      return {
        allowed: false,
        requiredCapability: "canManageBankConnections",
        reason: `Role '${perms.role}' cannot modify Bank Connections`,
      };
    }
    return { allowed: true };
  }

  // The reminder and late-fee defaults the invoice editor shows ("Default settings: …"): anyone who
  // creates invoices may read them (FreshBooks shows them on every new invoice). Changing them stays
  // with Settings below.
  if (
    method === "GET" &&
    pathname === "/api/settings/reminders" &&
    perms.modules.invoices &&
    perms.capabilities.canCreateInvoices
  ) {
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/settings") ||
    pathname.startsWith("/api/business-profile") ||
    pathname.startsWith("/api/businesses")
  ) {
    if (!perms.modules.settings) return denyModule(perms, "settings", "Business Settings");
    if (isMutation && perms.level < ROLE_DEFINITIONS.admin.level) {
      return {
        allowed: false,
        requiredModule: "settings",
        reason: "Only owners and admins can change settings",
      };
    }
    return { allowed: true };
  }

  // Charging a client's saved card or bank account again (Retry payment), or charging a card entered
  // by staff (virtual terminal): owners and admins only.
  if (
    isMutation &&
    /^\/api\/invoices\/[^/]+\/(autopay|charge)(\/|$)/.test(pathname) &&
    perms.level < ROLE_DEFINITIONS.admin.level
  ) {
    return {
      allowed: false,
      requiredModule: "invoices",
      reason: "Only owners and admins can charge a client's payment method",
    };
  }

  if (pathname.startsWith("/api/reports")) {
    if (!perms.modules.reports) return denyModule(perms, "reports", "Financial Reports");
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/invoices") ||
    pathname.startsWith("/api/resources/invoices") ||
    pathname.startsWith("/api/resources/invoiceLines") ||
    pathname.startsWith("/api/resources/invoicePaymentOptions") ||
    pathname.startsWith("/api/resources/paymentOptions") ||
    pathname.startsWith("/api/resources/recurringProfiles") ||
    pathname.startsWith("/api/resources/invoiceProfiles") ||
    pathname.startsWith("/api/resources/retainers")
  ) {
    if (!perms.modules.invoices) return denyModule(perms, "invoices", "Invoices");
    if (isMutation && !perms.capabilities.canCreateInvoices) {
      return {
        allowed: false,
        requiredCapability: "canCreateInvoices",
        reason: `Role '${perms.role}' has read-only access to Invoices`,
      };
    }
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/resources/journalEntryAccounts") ||
    pathname.startsWith("/api/resources/journalEntrySubAccounts") ||
    pathname.startsWith("/api/resources/journalEntryDetails") ||
    pathname.startsWith("/api/resources/manualJournalEntries") ||
    // Sales tax payments post journal entries against Sales Taxes Payable.
    pathname === "/api/tax-payments" ||
    pathname.startsWith("/api/tax-payments/")
  ) {
    if (!perms.modules.accounting)
      return denyModule(perms, "accounting", "Accounting & Journal Entries");
    if (isMutation && !perms.capabilities.canPostJournalEntries) {
      return {
        allowed: false,
        requiredCapability: "canPostJournalEntries",
        reason: `Role '${perms.role}' cannot post Journal Entries`,
      };
    }
    return { allowed: true };
  }

  // Mileage rates (Expenses → Mileage → Rates) apply to everyone's trips: owners and admins change them.
  if (pathname === "/api/expenses/mileage/rates" && isMutation) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "expenses",
      reason: "Only owners and admins can change mileage rates",
    };
  }

  // Refunding an online payment sends money back to the client: owners and admins only, as in
  // FreshBooks.
  if (pathname.startsWith("/api/payments/") && pathname.endsWith("/refund")) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "payments",
      reason: "Only owners and admins can refund payments",
    };
  }

  // Employees see the clients they work with, read-only (src/server/services/record-scope.ts).
  if (
    isMutation &&
    /^\/api\/resources\/(clients|clientContacts)(\/|$)/.test(pathname) &&
    (perms.modules.clients || perms.modules.invoices) &&
    !seesAllClients(perms)
  ) {
    return {
      allowed: false,
      requiredModule: "clients",
      reason: `Role '${perms.role}' can view the clients they work with but not change them`,
    };
  }

  // Employees and contractors work on the projects they're assigned to; adding projects is for roles
  // that see them all (src/server/services/record-scope.ts).
  if (method === "POST" && pathname === "/api/resources/projects" && !seesAllProjects(perms)) {
    return {
      allowed: false,
      requiredModule: "projects",
      reason: `Role '${perms.role}' works on assigned projects but can't add new ones`,
    };
  }

  // Merging two clients moves every record of one onto the other and deletes it; taking away a
  // client team member's portal access: owners and admins only.
  if (/^\/api\/clients\/[^/]+\/merge$/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can merge clients",
    };
  }
  if (isMutation && /^\/api\/clients\/[^/]+\/portal-team(\/|$)/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can remove portal team members",
    };
  }

  // Inviting a client to their client account emails them a sign-in link: owners and admins only.
  if (/^\/api\/clients\/[^/]+\/portal-invite$/.test(pathname)) {
    if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
    return {
      allowed: false,
      requiredModule: "clients",
      reason: "Only owners and admins can send portal invites",
    };
  }

  for (const rule of RESOURCE_MODULES) {
    if (
      rule.prefixes.some(
        (p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(`${p}?`),
      )
    ) {
      if (perms.modules[rule.module]) return { allowed: true };
      if (rule.alt && perms.modules[rule.alt]) {
        if (!isMutation || rule.altWrites?.(perms)) return { allowed: true };
        return {
          allowed: false,
          requiredModule: rule.module,
          reason: `Role '${perms.role}' has read-only access to ${rule.label}`,
        };
      }
      return denyModule(perms, rule.module, rule.label);
    }
  }

  // Deny by default. Admins (who hold every module) may use the remaining endpoints.
  if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
  return { allowed: false, reason: `Role '${perms.role}' does not have access to this endpoint` };
}
