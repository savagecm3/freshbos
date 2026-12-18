/**
 * Freshbos MCP (Model Context Protocol) server — stateless Streamable HTTP JSON-RPC 2.0 handler.
 *
 * Runs inside `FreshbosDatabaseDO` via `ops["mcp.handle"]`, so auth, RBAC, read-only token
 * enforcement and the underlying Freshbos ops all execute in a single Workers RPC round trip.
 */
import { ZodError } from "zod";
import { APP_NAME } from "../../shared/app-info";
import * as business from "../ops/business";
import * as expenses from "../ops/domain-expenses";
import * as reporting from "../ops/domain-reporting";
import * as resources from "../ops/domain-resources";
import { errorToResult } from "../ops/execute";
import type { OpContext, OpDefinition } from "../ops/types";
import { BLOCKED_GENERIC_RESOURCES, checkApiEndpointPermission } from "../services/auth-service";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const SERVER_INFO = { name: APP_NAME.toLowerCase(), version: "0.0.1" };

export const REPORT_TYPES = [
  "profit-loss",
  "balance-sheet",
  "cash-flow",
  "tax-summary",
  "trial-balance",
  "account-balances",
  "general-ledger",
  "journal-entry",
  "expense-report",
  "mileage",
  "revenue-by-client",
  "invoice-details",
  "payments-collected",
  "accounts-aging",
  "accounts-payable-aging",
  "item-sales",
  "credit-balance",
  "online-payments",
  "time-entry-details",
  "project-profitability",
  "team-utilization",
  "retainer-summary",
  "recurring-revenue",
  "bank-reconciliation",
  "audit-log",
] as const;

export const ALLOWED_RESOURCES = [
  "clients",
  "clientContacts",
  "invoices",
  "invoiceLines",
  "estimates",
  "estimateLines",
  "payments",
  "checkoutLinks",
  "otherIncomes",
  "expenses",
  "expenseCategories",
  "expenseTaxes",
  "items",
  "taxes",
  "projects",
  "services",
  "tasks",
  "timeEntries",
  "bills",
  "billLines",
  "billPayments",
  "billVendors",
  "creditNotes",
  "creditNoteLines",
  "journalEntryAccounts",
  "journalEntrySubAccounts",
  "journalEntryDetails",
  "manualJournalEntries",
  "recurringProfiles",
  "retainers",
  "bankConnections",
  "bankTransactions",
] as const;

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 types
// ---------------------------------------------------------------------------

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
};

type JsonRpcSuccess = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

type JsonRpcError = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
};

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

function rpcOk(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  return {
    jsonrpc: "2.0",
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// ---------------------------------------------------------------------------
// Tool helpers
// ---------------------------------------------------------------------------

type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

type ToolDef = {
  name: string;
  description: string;
  readOnly: boolean;
  destructive?: boolean;
  inputSchema: Record<string, unknown>;
  /** Equivalent API endpoint checked against the caller's RBAC permissions. */
  permission: (args: Record<string, unknown>) => { method: HttpMethod; pathname: string };
  /** Static endpoint check used when filtering `tools/list`. Omit for dynamic-resource tools. */
  staticPermission?: { method: HttpMethod; pathname: string };
  execute: (ctx: OpContext, args: Record<string, unknown>) => unknown | Promise<unknown>;
};

async function runOp<TInput, TOutput>(
  ctx: OpContext,
  op: OpDefinition<TInput, TOutput>,
  rawInput?: unknown,
): Promise<TOutput> {
  const parsed = op.input ? op.input.parse(rawInput ?? {}) : (undefined as TInput);
  return await op.run(ctx, parsed);
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${key} is required`);
  return v.trim();
}

function requireBody(args: Record<string, unknown>, key = "data"): Record<string, unknown> {
  const v = args[key];
  if (!isObject(v)) throw new Error(`${key} must be a JSON object`);
  return v;
}

function listArgs(resource: string, args: Record<string, unknown>) {
  return {
    resource,
    q: typeof args.q === "string" ? args.q : undefined,
    includeArchived: typeof args.includeArchived === "boolean" ? args.includeArchived : undefined,
    includeDeleted: typeof args.includeDeleted === "boolean" ? args.includeDeleted : undefined,
    status: typeof args.status === "string" ? args.status : undefined,
    clientSourceId: typeof args.clientSourceId === "string" ? args.clientSourceId : undefined,
    projectSourceId: typeof args.projectSourceId === "string" ? args.projectSourceId : undefined,
    invoiceSourceId: typeof args.invoiceSourceId === "string" ? args.invoiceSourceId : undefined,
    currencyCode: typeof args.currencyCode === "string" ? args.currencyCode : undefined,
    from: typeof args.from === "string" ? args.from : undefined,
    to: typeof args.to === "string" ? args.to : undefined,
    limit: typeof args.limit === "number" ? args.limit : undefined,
    offset: typeof args.offset === "number" ? args.offset : undefined,
  };
}

const COMMON_LIST_PROPERTIES = {
  q: { type: "string", description: "Free-text search query" },
  includeArchived: { type: "boolean", description: "Include archived records" },
  limit: {
    type: "integer",
    minimum: 1,
    maximum: 500,
    description: "Maximum number of rows to return",
  },
  offset: { type: "integer", minimum: 0, description: "Number of rows to skip" },
};

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS: ToolDef[] = [
  // Business & Dashboard
  {
    name: "get_business_profile",
    description:
      "Get the Freshbos business profile (name, address, base currency, tax info, timezone).",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    staticPermission: { method: "GET", pathname: "/api/business-profile" },
    permission: () => ({ method: "GET", pathname: "/api/business-profile" }),
    execute: (ctx) => runOp(ctx, business.getProfile),
  },
  {
    name: "get_dashboard_summary",
    description:
      "Get the dashboard overview: outstanding invoices, profit & loss by month, spending by category, and unbilled time.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        year: {
          type: "integer",
          minimum: 1900,
          maximum: 9999,
          description: "Calendar year for period widgets (defaults to current year)",
        },
        currency: {
          type: "string",
          description: "ISO 3-letter currency code (defaults to business base currency)",
        },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/dashboard" },
    permission: () => ({ method: "GET", pathname: "/api/dashboard" }),
    execute: (ctx, args) => runOp(ctx, reporting.dashboard, args),
  },

  // Reports
  {
    name: "run_report",
    description: `Run a financial report. Supported types: ${REPORT_TYPES.join(", ")}.`,
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: [...REPORT_TYPES], description: "Report type identifier" },
        start: { type: "string", description: "Start date (YYYY-MM-DD)" },
        end: { type: "string", description: "End date (YYYY-MM-DD)" },
        asOf: {
          type: "string",
          description: "Point-in-time date for balance sheet / aging reports (YYYY-MM-DD)",
        },
        currency: { type: "string", description: "ISO 3-letter currency code" },
        method: {
          type: "string",
          enum: ["accrual", "cash"],
          description: "Accounting method (default: accrual)",
        },
      },
      required: ["type"],
    },
    staticPermission: { method: "GET", pathname: "/api/reports/profit-loss" },
    permission: (args) => ({ method: "GET", pathname: `/api/reports/${String(args.type ?? "")}` }),
    execute: (ctx, args) => runOp(ctx, reporting.report, args),
  },

  // Clients
  {
    name: "list_clients",
    description: "List or search clients.",
    readOnly: true,
    inputSchema: { type: "object", properties: { ...COMMON_LIST_PROPERTIES } },
    staticPermission: { method: "GET", pathname: "/api/resources/clients" },
    permission: () => ({ method: "GET", pathname: "/api/resources/clients" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("clients", args)),
  },
  {
    name: "get_client",
    description: "Get full details for a single client by sourceId.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string", description: "Client sourceId" } },
      required: ["sourceId"],
    },
    staticPermission: { method: "GET", pathname: "/api/resources/clients" },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/resources/clients/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.get, { resource: "clients", sourceId: requireString(args, "sourceId") }),
  },
  {
    name: "create_client",
    description: "Create a new client.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description:
            "Client fields (e.g. organization, firstName, lastName, email, phone, currencyCode, street, city, province, postalCode, country, note)",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/clients" },
    permission: () => ({ method: "POST", pathname: "/api/resources/clients" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "clients", body: requireBody(args) }),
  },
  {
    name: "update_client",
    description: "Update an existing client by sourceId.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "Client sourceId" },
        data: { type: "object", description: "Client fields to update" },
      },
      required: ["sourceId", "data"],
    },
    staticPermission: { method: "PUT", pathname: "/api/resources/clients" },
    permission: (args) => ({
      method: "PUT",
      pathname: `/api/resources/clients/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.update, {
        resource: "clients",
        sourceId: requireString(args, "sourceId"),
        body: requireBody(args),
      }),
  },

  // Invoices
  {
    name: "list_invoices",
    description:
      "List or search invoices with optional filters by status, client, currency, or date range.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_LIST_PROPERTIES,
        status: {
          type: "string",
          description: "Filter by status (e.g. draft, sent, viewed, partial, paid, overdue)",
        },
        clientSourceId: { type: "string", description: "Filter by client sourceId" },
        currencyCode: { type: "string", description: "Filter by 3-letter currency code" },
        from: { type: "string", description: "Start date (YYYY-MM-DD)" },
        to: { type: "string", description: "End date (YYYY-MM-DD)" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/resources/invoices" },
    permission: () => ({ method: "GET", pathname: "/api/resources/invoices" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("invoices", args)),
  },
  {
    name: "get_invoice",
    description: "Get full details (including line items and totals) for an invoice by sourceId.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string", description: "Invoice sourceId" } },
      required: ["sourceId"],
    },
    staticPermission: { method: "GET", pathname: "/api/resources/invoices" },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/resources/invoices/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.get, {
        resource: "invoices",
        sourceId: requireString(args, "sourceId"),
      }),
  },
  {
    name: "create_invoice",
    description: "Create a new invoice with client, dates, currency, notes, and line items.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description:
            "Invoice fields (e.g. clientSourceId, invoiceNumber, createDate, dueDate, currencyCode, notes, terms, lines: [{ name, description, qty, unitCost, taxName1, taxAmount1 }])",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/invoices" },
    permission: () => ({ method: "POST", pathname: "/api/resources/invoices" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "invoices", body: requireBody(args) }),
  },
  {
    name: "update_invoice",
    description: "Update an existing invoice by sourceId.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "Invoice sourceId" },
        data: { type: "object", description: "Invoice fields to update" },
      },
      required: ["sourceId", "data"],
    },
    staticPermission: { method: "PUT", pathname: "/api/resources/invoices" },
    permission: (args) => ({
      method: "PUT",
      pathname: `/api/resources/invoices/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.update, {
        resource: "invoices",
        sourceId: requireString(args, "sourceId"),
        body: requireBody(args),
      }),
  },
  {
    name: "invoice_action",
    description:
      "Run an action on an invoice (e.g. mark-sent, record-payment, archive, duplicate, send).",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "Invoice sourceId" },
        action: {
          type: "string",
          description: "Action name (e.g. mark-sent, record-payment, archive, duplicate)",
        },
        data: {
          type: "object",
          description:
            "Optional action payload (e.g. { amount, date, type, note } for record-payment)",
        },
      },
      required: ["sourceId", "action"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/invoices" },
    permission: (args) => ({
      method: "POST",
      pathname: `/api/resources/invoices/${String(args.sourceId ?? "")}/actions/${String(args.action ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.action, {
        resource: "invoices",
        sourceId: requireString(args, "sourceId"),
        action: requireString(args, "action"),
        body: isObject(args.data) ? args.data : {},
      }),
  },

  // Estimates
  {
    name: "list_estimates",
    description: "List or search estimates.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_LIST_PROPERTIES,
        status: { type: "string", description: "Filter by status" },
        clientSourceId: { type: "string", description: "Filter by client sourceId" },
        from: { type: "string", description: "Start date (YYYY-MM-DD)" },
        to: { type: "string", description: "End date (YYYY-MM-DD)" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/resources/estimates" },
    permission: () => ({ method: "GET", pathname: "/api/resources/estimates" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("estimates", args)),
  },
  {
    name: "get_estimate",
    description: "Get full details for an estimate by sourceId.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string", description: "Estimate sourceId" } },
      required: ["sourceId"],
    },
    staticPermission: { method: "GET", pathname: "/api/resources/estimates" },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/resources/estimates/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.get, {
        resource: "estimates",
        sourceId: requireString(args, "sourceId"),
      }),
  },
  {
    name: "create_estimate",
    description: "Create a new estimate.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description: "Estimate fields (clientSourceId, createDate, lines, notes, etc.)",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/estimates" },
    permission: () => ({ method: "POST", pathname: "/api/resources/estimates" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "estimates", body: requireBody(args) }),
  },
  {
    name: "update_estimate",
    description: "Update an existing estimate by sourceId.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "Estimate sourceId" },
        data: { type: "object", description: "Estimate fields to update" },
      },
      required: ["sourceId", "data"],
    },
    staticPermission: { method: "PUT", pathname: "/api/resources/estimates" },
    permission: (args) => ({
      method: "PUT",
      pathname: `/api/resources/estimates/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.update, {
        resource: "estimates",
        sourceId: requireString(args, "sourceId"),
        body: requireBody(args),
      }),
  },

  // Expenses
  {
    name: "list_expenses",
    description: "List or filter expenses by vendor, category, receipt status, or search text.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        vendor: { type: "string", description: "Filter by vendor name (partial match)" },
        category: { type: "string", description: "Filter by categorySourceId" },
        receipt: {
          type: "string",
          enum: ["true", "false"],
          description: "Filter by whether a receipt is attached",
        },
        q: { type: "string", description: "Search vendor, notes, or category" },
        includeArchived: { type: "boolean", description: "Include archived expenses" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/expenses" },
    permission: () => ({ method: "GET", pathname: "/api/expenses" }),
    execute: (ctx, args) => runOp(ctx, expenses.list, args),
  },
  {
    name: "get_expense",
    description: "Get full details for a single expense by sourceId.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { sourceId: { type: "string", description: "Expense sourceId" } },
      required: ["sourceId"],
    },
    staticPermission: { method: "GET", pathname: "/api/expenses" },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/expenses/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) => runOp(ctx, expenses.get, { sourceId: requireString(args, "sourceId") }),
  },
  {
    name: "create_expense",
    description: "Record a new business expense.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        vendor: { type: "string", description: "Vendor or merchant name" },
        amount: { type: ["number", "string"], description: "Expense amount" },
        date: { type: "string", description: "Expense date (YYYY-MM-DD)" },
        currencyCode: { type: "string", description: "3-letter currency code (e.g. USD, CAD)" },
        categorySourceId: { type: "string", description: "Expense category sourceId" },
        notes: { type: "string", description: "Notes or description" },
        clientSourceId: { type: "string", description: "Optional client sourceId if billable" },
        projectSourceId: { type: "string", description: "Optional project sourceId" },
        billable: { type: "boolean", description: "Whether the expense is billable to a client" },
        taxName1: { type: "string", description: "Optional first tax name" },
        taxAmount1: { type: ["number", "string"], description: "Optional first tax amount" },
        taxPercent1: { type: ["number", "string"], description: "Optional first tax percent" },
      },
      required: ["amount"],
    },
    staticPermission: { method: "POST", pathname: "/api/expenses" },
    permission: () => ({ method: "POST", pathname: "/api/expenses" }),
    execute: (ctx, args) => runOp(ctx, expenses.create, args),
  },
  {
    name: "update_expense",
    description: "Update an existing expense by sourceId.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        sourceId: { type: "string", description: "Expense sourceId" },
        data: {
          type: "object",
          description:
            "Expense fields to update (vendor, amount, date, categorySourceId, notes, etc.)",
        },
      },
      required: ["sourceId", "data"],
    },
    staticPermission: { method: "PUT", pathname: "/api/expenses" },
    permission: (args) => ({
      method: "PUT",
      pathname: `/api/expenses/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) =>
      runOp(ctx, expenses.update, {
        sourceId: requireString(args, "sourceId"),
        body: requireBody(args),
      }),
  },
  {
    name: "find_duplicate_expenses",
    description: "Find potential duplicate expenses (matching date, amount, and currency).",
    readOnly: true,
    inputSchema: { type: "object", properties: {} },
    staticPermission: { method: "GET", pathname: "/api/expenses/duplicates" },
    permission: () => ({ method: "GET", pathname: "/api/expenses/duplicates" }),
    execute: (ctx) => runOp(ctx, expenses.duplicates),
  },

  // Payments
  {
    name: "list_payments",
    description: "List or filter recorded payments.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_LIST_PROPERTIES,
        clientSourceId: { type: "string", description: "Filter by client sourceId" },
        invoiceSourceId: { type: "string", description: "Filter by invoice sourceId" },
        from: { type: "string", description: "Start date (YYYY-MM-DD)" },
        to: { type: "string", description: "End date (YYYY-MM-DD)" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/resources/payments" },
    permission: () => ({ method: "GET", pathname: "/api/resources/payments" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("payments", args)),
  },
  {
    name: "create_payment",
    description: "Record a payment against an invoice.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description:
            "Payment fields (e.g. invoiceSourceId, clientSourceId, amount, date, type, note, currencyCode)",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/payments" },
    permission: () => ({ method: "POST", pathname: "/api/resources/payments" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "payments", body: requireBody(args) }),
  },

  // Projects & Time Tracking
  {
    name: "list_projects",
    description: "List or search projects.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_LIST_PROPERTIES,
        clientSourceId: { type: "string", description: "Filter by client sourceId" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/resources/projects" },
    permission: () => ({ method: "GET", pathname: "/api/resources/projects" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("projects", args)),
  },
  {
    name: "create_project",
    description: "Create a new project.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description:
            "Project fields (e.g. title, clientSourceId, projectType hourly_rate|fixed_price, billingMethod project_rate|service_rate|team_member_rate|business_rate, rate, fixedPrice, budgetHours, dueDate, description)",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/projects" },
    permission: () => ({ method: "POST", pathname: "/api/resources/projects" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "projects", body: requireBody(args) }),
  },
  {
    name: "list_time_entries",
    description: "List or filter time tracking entries.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_LIST_PROPERTIES,
        clientSourceId: { type: "string", description: "Filter by client sourceId" },
        projectSourceId: { type: "string", description: "Filter by project sourceId" },
        from: { type: "string", description: "Start date (YYYY-MM-DD)" },
        to: { type: "string", description: "End date (YYYY-MM-DD)" },
      },
    },
    staticPermission: { method: "GET", pathname: "/api/resources/timeEntries" },
    permission: () => ({ method: "GET", pathname: "/api/resources/timeEntries" }),
    execute: (ctx, args) => runOp(ctx, resources.list, listArgs("timeEntries", args)),
  },
  {
    name: "create_time_entry",
    description: "Log a time tracking entry.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        data: {
          type: "object",
          description:
            "Time entry fields (e.g. projectSourceId, clientSourceId, duration in seconds, startedAt ISO string, note, billable). Or give date (YYYY-MM-DD), startTime and endTime (e.g. 09:00 and 17:30) instead of startedAt and duration.",
        },
      },
      required: ["data"],
    },
    staticPermission: { method: "POST", pathname: "/api/resources/timeEntries" },
    permission: () => ({ method: "POST", pathname: "/api/resources/timeEntries" }),
    execute: (ctx, args) =>
      runOp(ctx, resources.create, { resource: "timeEntries", body: requireBody(args) }),
  },

  {
    name: "generate_invoice_from_time",
    description:
      "Create a draft invoice from unbilled, billable time: pick timeEntryIds, or a clientSourceId and/or projectSourceId. Each entry is billed at the rate its project's billing method gives (project, service or team member rate, falling back to the business default); a flat-rate project is billed once at its fixed price. Pass preview: true to see the lines and total without creating anything.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        timeEntryIds: {
          type: "array",
          items: { type: "string" },
          description: "Time entries to bill (one client)",
        },
        clientSourceId: { type: "string", description: "Bill all unbilled time for this client" },
        projectSourceId: { type: "string", description: "Bill all unbilled time on this project" },
        rate: {
          type: "number",
          description: "Optional hourly rate that overrides the rate rule for hourly time",
        },
        rebill: {
          type: "boolean",
          description: "Bill a flat-rate project that was already billed again",
        },
        preview: {
          type: "boolean",
          description: "Return the lines and total without creating the invoice",
        },
        format: {
          type: "string",
          enum: ["detailed", "grouped", "simple"],
          description:
            "How time appears on the invoice: detailed (one line per entry, the default), grouped (one line per service, listing each entry) or simple (one line per project)",
        },
      },
    },
    staticPermission: { method: "POST", pathname: "/api/resources/invoices" },
    permission: () => ({
      method: "POST",
      pathname: "/api/resources/timeEntries/all/actions/generate_invoice",
    }),
    execute: (ctx, args) =>
      runOp(ctx, resources.action, {
        resource: "timeEntries",
        sourceId: "all",
        action: "generate_invoice",
        body: Object.fromEntries(
          [
            "timeEntryIds",
            "clientSourceId",
            "projectSourceId",
            "rate",
            "rebill",
            "preview",
            "format",
          ]
            .filter((k) => args[k] !== undefined)
            .map((k) => [k, args[k]]),
        ),
      }),
  },

  // Generic Resources (items, taxes, expenseCategories, bills, billVendors, creditNotes, journal entries, etc.)
  {
    name: "list_resources",
    description: `List records for any Freshbos resource type (e.g. items, taxes, expenseCategories, bills, billVendors, creditNotes, recurringProfiles, retainers, journalEntryAccounts, manualJournalEntries, bankConnections, bankTransactions, otherIncomes).`,
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: [...ALLOWED_RESOURCES], description: "Resource name" },
        ...COMMON_LIST_PROPERTIES,
        status: { type: "string", description: "Filter by status" },
        clientSourceId: { type: "string", description: "Filter by clientSourceId" },
        projectSourceId: { type: "string", description: "Filter by projectSourceId" },
        invoiceSourceId: { type: "string", description: "Filter by invoiceSourceId" },
        currencyCode: { type: "string", description: "Filter by currencyCode" },
        from: { type: "string", description: "Start date (YYYY-MM-DD)" },
        to: { type: "string", description: "End date (YYYY-MM-DD)" },
      },
      required: ["resource"],
    },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/resources/${String(args.resource ?? "")}`,
    }),
    execute: (ctx, args) => {
      const resource = requireString(args, "resource");
      if (BLOCKED_GENERIC_RESOURCES.has(resource))
        throw new Error("This resource is not available");
      return runOp(ctx, resources.list, listArgs(resource, args));
    },
  },
  {
    name: "get_resource",
    description: "Get a single record by resource name and sourceId.",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: [...ALLOWED_RESOURCES], description: "Resource name" },
        sourceId: { type: "string", description: "Record sourceId" },
      },
      required: ["resource", "sourceId"],
    },
    permission: (args) => ({
      method: "GET",
      pathname: `/api/resources/${String(args.resource ?? "")}/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) => {
      const resource = requireString(args, "resource");
      if (BLOCKED_GENERIC_RESOURCES.has(resource))
        throw new Error("This resource is not available");
      return runOp(ctx, resources.get, { resource, sourceId: requireString(args, "sourceId") });
    },
  },
  {
    name: "create_resource",
    description:
      "Create a record for any writable Freshbos resource type (e.g. items, taxes, expenseCategories, bills, billVendors, creditNotes, otherIncomes).",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: [...ALLOWED_RESOURCES], description: "Resource name" },
        data: { type: "object", description: "Record fields" },
      },
      required: ["resource", "data"],
    },
    permission: (args) => ({
      method: "POST",
      pathname: `/api/resources/${String(args.resource ?? "")}`,
    }),
    execute: (ctx, args) => {
      const resource = requireString(args, "resource");
      if (BLOCKED_GENERIC_RESOURCES.has(resource))
        throw new Error("This resource is not available");
      return runOp(ctx, resources.create, { resource, body: requireBody(args) });
    },
  },
  {
    name: "update_resource",
    description: "Update a record for any writable Freshbos resource type by sourceId.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: [...ALLOWED_RESOURCES], description: "Resource name" },
        sourceId: { type: "string", description: "Record sourceId" },
        data: { type: "object", description: "Fields to update" },
      },
      required: ["resource", "sourceId", "data"],
    },
    permission: (args) => ({
      method: "PUT",
      pathname: `/api/resources/${String(args.resource ?? "")}/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) => {
      const resource = requireString(args, "resource");
      if (BLOCKED_GENERIC_RESOURCES.has(resource))
        throw new Error("This resource is not available");
      return runOp(ctx, resources.update, {
        resource,
        sourceId: requireString(args, "sourceId"),
        body: requireBody(args),
      });
    },
  },
  {
    name: "delete_resource",
    description:
      "Delete a record for a writable Freshbos resource type by sourceId. Requires delete permissions.",
    readOnly: false,
    destructive: true,
    inputSchema: {
      type: "object",
      properties: {
        resource: { type: "string", enum: [...ALLOWED_RESOURCES], description: "Resource name" },
        sourceId: { type: "string", description: "Record sourceId" },
      },
      required: ["resource", "sourceId"],
    },
    permission: (args) => ({
      method: "DELETE",
      pathname: `/api/resources/${String(args.resource ?? "")}/${String(args.sourceId ?? "")}`,
    }),
    execute: (ctx, args) => {
      const resource = requireString(args, "resource");
      if (BLOCKED_GENERIC_RESOURCES.has(resource))
        throw new Error("This resource is not available");
      return runOp(ctx, resources.remove, { resource, sourceId: requireString(args, "sourceId") });
    },
  },
];

const TOOLS_BY_NAME = new Map<string, ToolDef>(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------------------
// MCP Resources
// ---------------------------------------------------------------------------

type McpResourceDef = {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  permission?: { method: HttpMethod; pathname: string };
  read: (ctx: OpContext) => unknown | Promise<unknown>;
};

const MCP_RESOURCES: McpResourceDef[] = [
  {
    uri: "freshbos://business",
    name: "Business Profile",
    description: "Current Freshbos business profile, currency, address, and tax configuration.",
    mimeType: "application/json",
    permission: { method: "GET", pathname: "/api/business-profile" },
    read: (ctx) => runOp(ctx, business.getProfile),
  },
  {
    uri: "freshbos://dashboard",
    name: "Dashboard Summary",
    description:
      "High-level KPI summary (outstanding invoices, P&L by month, spending by category, unbilled time).",
    mimeType: "application/json",
    permission: { method: "GET", pathname: "/api/dashboard" },
    read: (ctx) => runOp(ctx, reporting.dashboard, {}),
  },
  {
    uri: "freshbos://schema/resources",
    name: "Freshbos Schema Catalog",
    description: "Supported Freshbos resource names and financial report types.",
    mimeType: "application/json",
    read: () => ({
      resources: ALLOWED_RESOURCES,
      reports: REPORT_TYPES,
    }),
  },
];

// ---------------------------------------------------------------------------
// Request dispatch
// ---------------------------------------------------------------------------

function toolDescriptor(tool: ToolDef) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.readOnly,
      destructiveHint: Boolean(tool.destructive),
      idempotentHint: tool.readOnly,
      openWorldHint: false,
    },
  };
}

function visibleTools(ctx: OpContext): ToolDef[] {
  const session = ctx.session!;
  const perms = session.member.permissions;
  return TOOLS.filter((tool) => {
    if (session.readOnly && !tool.readOnly) return false;
    if (tool.destructive && !perms.capabilities.canDeleteRecords) return false;
    if (tool.staticPermission) {
      return checkApiEndpointPermission(
        tool.staticPermission.method,
        tool.staticPermission.pathname,
        perms,
      ).allowed;
    }
    return true;
  });
}

function formatError(err: unknown, production: boolean): string {
  if (err instanceof ZodError) {
    const issue = err.issues[0];
    return issue
      ? issue.path.length
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message
      : "Invalid input";
  }
  const mapped = errorToResult(err, production);
  return mapped.error;
}

async function handleSingleMessage(ctx: OpContext, msg: unknown): Promise<JsonRpcResponse | null> {
  if (!isObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcErr(
      isObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null,
      ERR_INVALID_REQUEST,
      "Invalid JSON-RPC 2.0 request",
    );
  }

  const req = msg as JsonRpcRequest;
  const hasId = "id" in req && req.id !== undefined;
  const id: JsonRpcId = hasId ? (req.id as JsonRpcId) : null;
  const method = req.method as string;
  const params = isObject(req.params) ? req.params : {};

  // Notifications (no id) require no response.
  if (!hasId) {
    return null;
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return rpcOk(id, {
      protocolVersion,
      capabilities: {
        tools: {},
        resources: {},
      },
      serverInfo: SERVER_INFO,
      instructions:
        "Freshbos accounting & invoicing MCP server. Use get_business_profile or get_dashboard_summary for context, list_* / get_* / run_report to inspect data, and create_* / update_* / invoice_action to make changes.",
    });
  }

  if (method === "ping") {
    return rpcOk(id, {});
  }

  if (method === "tools/list") {
    return rpcOk(id, { tools: visibleTools(ctx).map(toolDescriptor) });
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const tool = TOOLS_BY_NAME.get(toolName);
    if (!tool) {
      return rpcErr(id, ERR_INVALID_PARAMS, `Unknown tool: ${toolName}`);
    }
    const args = isObject(params.arguments) ? params.arguments : {};
    const session = ctx.session!;

    if (session.readOnly && !tool.readOnly) {
      return rpcOk(id, {
        isError: true,
        content: [
          {
            type: "text",
            text: "Error: This API token is read-only and cannot run mutating tools.",
          },
        ],
      });
    }

    const { method: httpMethod, pathname } = tool.permission(args);
    const perm = checkApiEndpointPermission(httpMethod, pathname, session.member.permissions);
    if (!perm.allowed) {
      return rpcOk(id, {
        isError: true,
        content: [{ type: "text", text: `Error: ${perm.reason || "Access denied for your role"}` }],
      });
    }

    try {
      const result = await tool.execute(ctx, args);
      return rpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } catch (err) {
      return rpcOk(id, {
        isError: true,
        content: [{ type: "text", text: `Error: ${formatError(err, ctx.env.production)}` }],
      });
    }
  }

  if (method === "resources/list") {
    const perms = ctx.session!.member.permissions;
    const resourcesList = MCP_RESOURCES.filter(
      (r) =>
        !r.permission ||
        checkApiEndpointPermission(r.permission.method, r.permission.pathname, perms).allowed,
    ).map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType }));
    return rpcOk(id, { resources: resourcesList });
  }

  if (method === "resources/read") {
    const uri = typeof params.uri === "string" ? params.uri : "";
    const resource = MCP_RESOURCES.find((r) => r.uri === uri);
    if (!resource) {
      return rpcErr(id, ERR_INVALID_PARAMS, `Unknown resource URI: ${uri}`);
    }
    if (resource.permission) {
      const perm = checkApiEndpointPermission(
        resource.permission.method,
        resource.permission.pathname,
        ctx.session!.member.permissions,
      );
      if (!perm.allowed) {
        return rpcErr(id, ERR_INVALID_PARAMS, perm.reason || "Access denied for your role");
      }
    }
    try {
      const data = await resource.read(ctx);
      return rpcOk(id, {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: JSON.stringify(data, null, 2),
          },
        ],
      });
    } catch (err) {
      return rpcErr(id, ERR_INTERNAL, formatError(err, ctx.env.production));
    }
  }

  return rpcErr(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
}

export type McpHandleResult =
  | { kind: "accepted" }
  | { kind: "json"; body: JsonRpcResponse | JsonRpcResponse[] };

export async function handleMcpPayload(ctx: OpContext, payload: unknown): Promise<McpHandleResult> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { kind: "json", body: rpcErr(null, ERR_INVALID_REQUEST, "Empty JSON-RPC batch") };
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of payload) {
      const res = await handleSingleMessage(ctx, item);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) return { kind: "accepted" };
    return { kind: "json", body: responses };
  }

  const res = await handleSingleMessage(ctx, payload);
  if (res === null) return { kind: "accepted" };
  return { kind: "json", body: res };
}
