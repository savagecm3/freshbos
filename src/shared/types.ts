export type Money = {
  amount: string;
  code?: string | null;
};

export type FreshBooksBase =
  | "accounting"
  | "accountingBusiness"
  | "projects"
  | "timetracking"
  | "events"
  | "payments"
  | "comments"
  | "auth";

export type FreshBooksResource =
  | "users"
  | "clients"
  | "invoices"
  | "estimates"
  | "payments"
  | "paymentOptions"
  | "invoicePaymentOptions"
  | "expenses"
  | "expenseCategories"
  | "items"
  | "taxes"
  | "billPayments"
  | "projects"
  | "services"
  | "serviceRates"
  | "tasks"
  | "timeEntries"
  | "reports"
  | "webhookCallbacks"
  | "bills"
  | "billVendors"
  | "creditNotes"
  | "journalEntryAccounts"
  | "journalEntryDetails"
  | "otherIncomes"
  | "recurringProfiles"
  | "retainers"
  | "businessMemberships";

export type EndpointDefinition = {
  id: FreshBooksResource | string;
  label: string;
  base: FreshBooksBase;
  path: string;
  collectionKey?: string;
  singleKey?: string;
  scopes: string[];
  includes?: string[];
  filters?: string[];
  actions?: string[];
  supportsPagination: boolean;
  exportable: boolean;
  notes?: string;
};

export type SnapshotManifestEntry = {
  endpointId: string;
  label: string;
  path: string;
  exportedAt: string;
  pages: number;
  total: number;
  records: number;
  files: string[];
  checksum: string;
  status: "ok" | "skipped" | "failed";
  error?: string;
};

export type SnapshotManifest = {
  id: string;
  createdAt: string;
  accountId?: string;
  businessId?: string;
  entries: SnapshotManifestEntry[];
};

export type ValidationCheck = {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  details: string;
};
