/**
 * The roles and what each one may use: the single source of truth for the server's permission
 * checks (src/server/services/auth-service.ts) and the Team page's role presets and matrix.
 * Plain data, safe to import from client and server code.
 */
export type RoleName = "owner" | "admin" | "manager" | "accountant" | "employee" | "contractor";

export type ModuleKey =
  | "dashboard"
  | "clients"
  | "invoices"
  | "estimates"
  | "payments"
  | "expenses"
  | "bills"
  | "vendors"
  | "projects"
  | "timeTracking"
  | "accounting"
  | "reports"
  | "itemsAndServices"
  | "teamMembers"
  | "banking"
  | "apps"
  | "settings";

export type CapabilityKey =
  | "canManageMultipleBusinesses"
  | "canCreateBusiness"
  | "canInviteTeamMembers"
  | "canEditTeamRoles"
  | "canDeleteTeamMembers"
  | "canManageBilling"
  | "canManageBankConnections"
  | "canViewAllReports"
  | "canPostJournalEntries"
  | "canApproveTimeAndExpenses"
  | "canViewAllTimeEntries"
  | "canCreateInvoices"
  | "canDeleteRecords";

export interface RolePermissionSet {
  role: RoleName;
  label: string;
  level: number;
  description: string;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
}

export const ROLE_DEFINITIONS: Record<RoleName, RolePermissionSet> = {
  owner: {
    role: "owner",
    label: "Owner",
    level: 100,
    description:
      "Full administrative access to billing, businesses, bank connections, settings, team roles, reports, and all client records.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: true,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: true,
      apps: true,
      settings: true,
    },
    capabilities: {
      canManageMultipleBusinesses: true,
      canCreateBusiness: true,
      canInviteTeamMembers: true,
      canEditTeamRoles: true,
      canDeleteTeamMembers: true,
      canManageBilling: true,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: true,
    },
  },
  admin: {
    role: "admin",
    label: "Admin",
    level: 80,
    description:
      "Business Partner / Admin access: can manage clients, invoices, estimates, payments, expenses, projects, time tracking, reports, banking, and non-owner team members.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: true,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: true,
      apps: true,
      settings: true,
    },
    capabilities: {
      canManageMultipleBusinesses: true,
      canCreateBusiness: false,
      canInviteTeamMembers: true,
      canEditTeamRoles: true,
      canDeleteTeamMembers: true,
      canManageBilling: false,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: true,
    },
  },
  manager: {
    role: "manager",
    label: "Manager",
    level: 60,
    description:
      "Operations & Project Manager: can manage clients, invoices, estimates, projects, team time tracking, expenses, and operational reports.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: false,
    },
  },
  accountant: {
    role: "accountant",
    label: "Accountant",
    level: 50,
    description:
      "Access to Accounting, Journal Entries, Chart of Accounts, General Ledger, Trial Balance, Balance Sheet, Tax Reports, Expenses, Bills, Invoices, and Bank Reconciliation.",
    modules: {
      dashboard: true,
      clients: false,
      invoices: true,
      estimates: false,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: false,
      timeTracking: false,
      accounting: true,
      reports: true,
      itemsAndServices: false,
      teamMembers: false,
      banking: true,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
  employee: {
    role: "employee",
    label: "Employee",
    level: 30,
    description:
      "Standard team member: can track time, view and manage assigned projects, log expenses and upload receipts, and view assigned clients.",
    modules: {
      dashboard: false,
      clients: true,
      invoices: false,
      estimates: false,
      payments: false,
      expenses: true,
      bills: false,
      vendors: false,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: false,
      itemsAndServices: false,
      teamMembers: false,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
  contractor: {
    role: "contractor",
    label: "Contractor",
    level: 10,
    description:
      "External contractor / freelancer: can track time on assigned projects and view their own logged hours.",
    modules: {
      dashboard: false,
      clients: false,
      invoices: false,
      estimates: false,
      payments: false,
      expenses: false,
      bills: false,
      vendors: false,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: false,
      itemsAndServices: false,
      teamMembers: false,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
};

/**
 * Whether a member sees (and may add or change) every client. Roles that bill clients, approve
 * their team's work or keep the books do (owner, admin, manager, accountant). Anyone else with the
 * Clients module (employee) sees only the clients tied to their own work, read-only: see
 * src/server/services/record-scope.ts.
 */
export function seesAllClients(perms: {
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
}): boolean {
  const { modules, capabilities: caps } = perms;
  return (
    caps.canCreateInvoices ||
    caps.canApproveTimeAndExpenses ||
    caps.canViewAllTimeEntries ||
    modules.invoices ||
    modules.estimates ||
    modules.accounting
  );
}

/**
 * Whether a member sees every project. Roles that see the whole team's time, approve it, bill it or
 * keep the books do (owner, admin, manager, accountant). Employees and contractors see only the
 * projects they're assigned to, as in FreshBooks ("Projects – only projects they're invited to").
 */
export function seesAllProjects(perms: {
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
}): boolean {
  const { modules, capabilities: caps } = perms;
  return (
    caps.canViewAllTimeEntries ||
    caps.canApproveTimeAndExpenses ||
    caps.canCreateInvoices ||
    modules.accounting
  );
}

export const ALL_MODULE_KEYS: ModuleKey[] = [
  "dashboard",
  "clients",
  "invoices",
  "estimates",
  "payments",
  "expenses",
  "bills",
  "vendors",
  "projects",
  "timeTracking",
  "accounting",
  "reports",
  "itemsAndServices",
  "teamMembers",
  "banking",
  "apps",
  "settings",
];

export const ALL_CAPABILITY_KEYS: CapabilityKey[] = [
  "canManageMultipleBusinesses",
  "canCreateBusiness",
  "canInviteTeamMembers",
  "canEditTeamRoles",
  "canDeleteTeamMembers",
  "canManageBilling",
  "canManageBankConnections",
  "canViewAllReports",
  "canPostJournalEntries",
  "canApproveTimeAndExpenses",
  "canViewAllTimeEntries",
  "canCreateInvoices",
  "canDeleteRecords",
];

/** Every role, highest level first. */
export const ROLE_NAMES = Object.keys(ROLE_DEFINITIONS) as RoleName[];

/**
 * The role a name stands for (accepts the label, any case, and a few aliases such as "bookkeeper"),
 * or null when it isn't a role.
 */
export function parseRoleName(input: unknown): RoleName | null {
  const clean = String(input ?? "")
    .trim()
    .toLowerCase();
  if (clean === "owner" || clean === "business_owner" || clean === "admin_owner") return "owner";
  if (
    clean === "admin" ||
    clean === "administrator" ||
    clean === "partner" ||
    clean === "business_partner"
  )
    return "admin";
  if (clean === "manager" || clean === "project_manager") return "manager";
  if (clean === "accountant" || clean === "bookkeeper") return "accountant";
  if (clean === "employee" || clean === "staff" || clean === "member") return "employee";
  if (clean === "contractor" || clean === "freelancer") return "contractor";
  return null;
}

export type PermissionOverrides = {
  modules?: Partial<Record<ModuleKey, boolean>>;
  capabilities?: Partial<Record<CapabilityKey, boolean>>;
};

/**
 * The parts of `modules` / `capabilities` that differ from `role`'s defaults, or null when they
 * match it. Saving only the differences keeps a member on their role: if the role's defaults
 * change later, the member gets the change too.
 */
export function permissionOverrides(
  role: RoleName,
  modules: Partial<Record<string, boolean>>,
  capabilities: Partial<Record<string, boolean>>,
): PermissionOverrides | null {
  const base = ROLE_DEFINITIONS[role];
  const out: Required<PermissionOverrides> = { modules: {}, capabilities: {} };
  for (const k of ALL_MODULE_KEYS) {
    if (typeof modules[k] === "boolean" && modules[k] !== base.modules[k])
      out.modules[k] = modules[k];
  }
  for (const k of ALL_CAPABILITY_KEYS) {
    if (typeof capabilities[k] === "boolean" && capabilities[k] !== base.capabilities[k])
      out.capabilities[k] = capabilities[k];
  }
  return Object.keys(out.modules).length || Object.keys(out.capabilities).length ? out : null;
}
