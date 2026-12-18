import {
  blob,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const sourceExports = sqliteTable("source_exports", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull(),
  accountId: text("account_id"),
  businessId: text("business_id"),
  manifestJson: text("manifest_json", { mode: "json" }).notNull(),
});

export const sourceRecords = sqliteTable(
  "source_records",
  {
    id: text("id").primaryKey(),
    exportId: text("export_id")
      .notNull()
      .references(() => sourceExports.id, { onDelete: "cascade" }),
    endpointId: text("endpoint_id").notNull(),
    sourceId: text("source_id").notNull(),
    sourceNumber: text("source_number"),
    displayName: text("display_name"),
    status: text("status"),
    currencyCode: text("currency_code"),
    amount: text("amount"),
    updatedAt: text("updated_at"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
    importedAt: text("imported_at").notNull(),
  },
  (table) => ({
    sourceUnique: uniqueIndex("source_records_endpoint_source_unique").on(
      table.endpointId,
      table.sourceId,
    ),
    endpointIdx: index("source_records_endpoint_idx").on(table.endpointId),
    exportIdx: index("source_records_export_idx").on(table.exportId),
  }),
);

export const businesses = sqliteTable("businesses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  businessUuid: text("business_uuid"),
  accountId: text("account_id"),
  accountingSystemId: text("accounting_systemid"),
  name: text("name"),
  defaultCurrencyCode: text("default_currency_code"),
  timezone: text("timezone"),
  country: text("country"),
  addressStreet: text("address_street"),
  addressCity: text("address_city"),
  addressProvince: text("address_province"),
  addressPostalCode: text("address_postal_code"),
  addressCountry: text("address_country"),
  phoneNumber: text("phone_number"),
  businessType: text("business_type"),
  dateFormat: text("date_format"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const businessSettings = sqliteTable("business_settings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  businessSourceId: text("business_source_id").unique(),
  companyName: text("company_name"),
  ownerName: text("owner_name"),
  email: text("email"),
  phone: text("phone"),
  street: text("street"),
  street2: text("street2"),
  city: text("city"),
  province: text("province"),
  postalCode: text("postal_code"),
  country: text("country"),
  fiscalYearEnd: text("fiscal_year_end"),
  baseCurrency: text("base_currency"),
  taxName: text("tax_name"),
  taxNumber: text("tax_number"),
  defaultTaxRate: text("default_tax_rate"),
  themeTemplate: text("theme_template"),
  themePrimaryColor: text("theme_primary_color"),
  themeFontName: text("theme_font_name"),
  logoFileSourceId: text("logo_file_source_id"),
  defaultTerms: text("default_terms"),
  defaultNotes: text("default_notes"),
  invoiceEmailSubject: text("invoice_email_subject"),
  invoiceEmailBody: text("invoice_email_body"),
  estimateEmailSubject: text("estimate_email_subject"),
  estimateEmailBody: text("estimate_email_body"),
  reminderEmailSubject: text("reminder_email_subject"),
  reminderEmailBody: text("reminder_email_body"),
  enableLateReminders: integer("enable_late_reminders", { mode: "boolean" }),
  enableLateFees: integer("enable_late_fees", { mode: "boolean" }),
  lateFeePercent: text("late_fee_percent"),
  lateFeeDays: integer("late_fee_days"),
  stripeEnabled: integer("stripe_enabled", { mode: "boolean" }),
  stripeAccountId: text("stripe_account_id"),
  paypalEnabled: integer("paypal_enabled", { mode: "boolean" }),
  achEnabled: integer("ach_enabled", { mode: "boolean" }),
  advancedAccountingEnabled: integer("advanced_accounting_enabled", { mode: "boolean" }),
  smtpHost: text("smtp_host"),
  smtpPort: integer("smtp_port"),
  smtpUser: text("smtp_user"),
  smtpFrom: text("smtp_from"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  businessSourceId: text("business_source_id"),
  accountId: text("account_id"),
  role: text("role"),
  name: text("name"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  identityUuid: text("identity_uuid"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  email: text("email"),
  language: text("language"),
  timezone: text("timezone"),
  setupComplete: integer("setup_complete", { mode: "boolean" }),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const memberships = sqliteTable("memberships", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userSourceId: text("user_source_id").notNull(),
  businessSourceId: text("business_source_id").notNull(),
  accountSourceId: text("account_source_id"),
  role: text("role"),
  active: integer("active", { mode: "boolean" }),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const permissions = sqliteTable("permissions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountId: text("account_id").notNull(),
  key: text("key").notNull(),
  valueJson: text("value_json", { mode: "json" }).notNull(),
});

export const clients = sqliteTable("clients", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  organization: text("organization"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  email: text("email"),
  phone: text("phone"),
  pStreet: text("p_street"),
  pStreet2: text("p_street2"),
  pCity: text("p_city"),
  pProvince: text("p_province"),
  pCode: text("p_code"),
  pCountry: text("p_country"),
  sStreet: text("s_street"),
  sStreet2: text("s_street2"),
  sCity: text("s_city"),
  sProvince: text("s_province"),
  sCode: text("s_code"),
  sCountry: text("s_country"),
  busPhone: text("bus_phone"),
  mobPhone: text("mob_phone"),
  homePhone: text("home_phone"),
  fax: text("fax"),
  vatName: text("vat_name"),
  vatNumber: text("vat_number"),
  note: text("note"),
  language: text("language"),
  allowLateFees: integer("allow_late_fees", { mode: "boolean" }),
  allowLateNotifications: integer("allow_late_notifications", { mode: "boolean" }),
  outstandingBalanceJson: text("outstanding_balance_json", { mode: "json" }),
  overdueBalanceJson: text("overdue_balance_json", { mode: "json" }),
  creditBalanceJson: text("credit_balance_json", { mode: "json" }),
  draftBalanceJson: text("draft_balance_json", { mode: "json" }),
  grandTotalBalanceJson: text("grand_total_balance_json", { mode: "json" }),
  lateFeeJson: text("late_fee_json", { mode: "json" }),
  lateRemindersJson: text("late_reminders_json", { mode: "json" }),
  lastActivity: text("last_activity"),
  signupDate: text("signup_date"),
  currencyCode: text("currency_code"),
  visibilityState: integer("visibility_state"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const clientContacts = sqliteTable(
  "client_contacts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    clientSourceId: text("client_source_id").notNull(),
    sourceId: text("source_id"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    email: text("email"),
    phone: text("phone"),
    mobilePhone: text("mobile_phone"),
    isPrimary: integer("is_primary", { mode: "boolean" }),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    clientContactUnique: uniqueIndex("client_contacts_client_source_unique").on(
      table.clientSourceId,
      table.sourceId,
    ),
  }),
);

export const sentEmails = sqliteTable("sent_emails", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").unique(),
  clientSourceId: text("client_source_id"),
  entityType: text("entity_type"),
  entitySourceId: text("entity_source_id"),
  toEmail: text("to_email"),
  ccEmail: text("cc_email"),
  subject: text("subject"),
  body: text("body"),
  status: text("status"),
  sentAt: text("sent_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const invoices = sqliteTable("invoices", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  clientSourceId: text("client_source_id"),
  invoiceNumber: text("invoice_number"),
  status: text("status"),
  displayStatus: text("display_status"),
  v3Status: text("v3_status"),
  paymentStatus: text("payment_status"),
  description: text("description"),
  notes: text("notes"),
  terms: text("terms"),
  poNumber: text("po_number"),
  discountValue: text("discount_value"),
  discountTotal: text("discount_total"),
  depositAmount: text("deposit_amount"),
  depositPercentage: text("deposit_percentage"),
  depositStatus: text("deposit_status"),
  currencyCode: text("currency_code"),
  amount: text("amount"),
  paidAmount: text("paid_amount"),
  netPaidAmount: text("net_paid_amount"),
  outstanding: text("outstanding"),
  createDate: text("create_date"),
  dueDate: text("due_date"),
  datePaid: text("date_paid"),
  estimateSourceId: text("estimate_source_id"),
  sentId: text("sent_id"),
  parentId: text("parent_id"),
  autobillStatus: text("autobill_status"),
  street: text("street"),
  street2: text("street2"),
  city: text("city"),
  province: text("province"),
  code: text("code"),
  country: text("country"),
  organization: text("organization"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  vatName: text("vat_name"),
  vatNumber: text("vat_number"),
  presentationJson: text("presentation_json", { mode: "json" }),
  lateFeeJson: text("late_fee_json", { mode: "json" }),
  lateRemindersJson: text("late_reminders_json", { mode: "json" }),
  contactsJson: text("contacts_json", { mode: "json" }),
  updatedAt: text("updated_at"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const invoiceLines = sqliteTable(
  "invoice_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    invoiceSourceId: text("invoice_source_id").notNull(),
    sourceId: text("source_id"),
    position: integer("position"),
    lineType: text("line_type"),
    name: text("name"),
    description: text("description"),
    quantity: text("quantity"),
    unitCostAmount: text("unit_cost_amount"),
    unitCostCurrencyCode: text("unit_cost_currency_code"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    taxName1: text("tax_name_1"),
    taxRate1: text("tax_rate_1"),
    taxAmount1: text("tax_amount_1"),
    taxName2: text("tax_name_2"),
    taxRate2: text("tax_rate_2"),
    taxAmount2: text("tax_amount_2"),
    compoundedTax: integer("compounded_tax", { mode: "boolean" }),
    modernTimeEntriesJson: text("modern_time_entries_json", { mode: "json" }),
    expenseSourceId: text("expense_source_id"),
    itemSourceId: text("item_source_id"),
    taskSourceId: text("task_source_id"),
    updatedAt: text("updated_at"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    invoiceIdx: index("invoice_lines_invoice_idx").on(table.invoiceSourceId),
  }),
);

export const invoicePaymentOptions = sqliteTable(
  "invoice_payment_options",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    invoiceSourceId: text("invoice_source_id").notNull(),
    gateway: text("gateway"),
    gatewayName: text("gateway_name"),
    enabled: integer("enabled", { mode: "boolean" }),
    hasCreditCard: integer("has_credit_card", { mode: "boolean" }),
    hasAchTransfer: integer("has_ach_transfer", { mode: "boolean" }),
    hasPaypalSmartCheckout: integer("has_paypal_smart_checkout", { mode: "boolean" }),
    hasBacsDebit: integer("has_bacs_debit", { mode: "boolean" }),
    hasSepaDebit: integer("has_sepa_debit", { mode: "boolean" }),
    acssDebit: integer("acss_debit", { mode: "boolean" }),
    stripeAccountId: text("stripe_account_id"),
    entityId: text("entity_id"),
    entityType: text("entity_type"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    invoiceIdx: index("invoice_payment_options_invoice_idx").on(table.invoiceSourceId),
  }),
);

export const estimates = sqliteTable(
  "estimates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    clientSourceId: text("client_source_id"),
    estimateNumber: text("estimate_number"),
    status: text("status"),
    uiStatus: text("ui_status"),
    displayStatus: text("display_status"),
    v3Status: text("v3_status"),
    description: text("description"),
    notes: text("notes"),
    terms: text("terms"),
    poNumber: text("po_number"),
    discountValue: text("discount_value"),
    discountTotal: text("discount_total"),
    accepted: integer("accepted", { mode: "boolean" }),
    invoiced: integer("invoiced", { mode: "boolean" }),
    invoiceIdsJson: text("invoice_ids_json", { mode: "json" }),
    isProposal: integer("is_proposal", { mode: "boolean" }),
    proposalSectionsJson: text("proposal_sections_json", { mode: "json" }),
    currencyCode: text("currency_code"),
    amount: text("amount"),
    createDate: text("create_date"),
    street: text("street"),
    street2: text("street2"),
    city: text("city"),
    province: text("province"),
    code: text("code"),
    country: text("country"),
    organization: text("organization"),
    firstName: text("first_name"),
    lastName: text("last_name"),
    vatName: text("vat_name"),
    vatNumber: text("vat_number"),
    presentationJson: text("presentation_json", { mode: "json" }),
    contactsJson: text("contacts_json", { mode: "json" }),
    auditLogsJson: text("audit_logs_json", { mode: "json" }),
    updatedAt: text("updated_at"),
    visibilityState: integer("visibility_state"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
    /** The project the estimate was converted to or assigned to (migration 19). */
    projectSourceId: text("project_source_id"),
  },
  (table) => ({ projectIdx: index("estimates_project_idx").on(table.projectSourceId) }),
);

export const estimateLines = sqliteTable(
  "estimate_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    estimateSourceId: text("estimate_source_id").notNull(),
    sourceId: text("source_id"),
    position: integer("position"),
    lineType: text("line_type"),
    name: text("name"),
    description: text("description"),
    quantity: text("quantity"),
    unitCostAmount: text("unit_cost_amount"),
    unitCostCurrencyCode: text("unit_cost_currency_code"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    taxName1: text("tax_name_1"),
    taxRate1: text("tax_rate_1"),
    taxAmount1: text("tax_amount_1"),
    taxName2: text("tax_name_2"),
    taxRate2: text("tax_rate_2"),
    taxAmount2: text("tax_amount_2"),
    compoundedTax: integer("compounded_tax", { mode: "boolean" }),
    itemSourceId: text("item_source_id"),
    taskSourceId: text("task_source_id"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    estimateIdx: index("estimate_lines_estimate_idx").on(table.estimateSourceId),
  }),
);

export const payments = sqliteTable("payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  invoiceSourceId: text("invoice_source_id"),
  clientSourceId: text("client_source_id"),
  type: text("type"),
  gateway: text("gateway"),
  note: text("note"),
  creditNoteSourceId: text("credit_note_source_id"),
  fromCredit: integer("from_credit", { mode: "boolean" }),
  orderId: text("order_id"),
  transactionId: text("transaction_id"),
  bulkPaymentId: text("bulk_payment_id"),
  overpaymentId: text("overpayment_id"),
  sendClientNotification: integer("send_client_notification", { mode: "boolean" }),
  orderJson: text("order_json", { mode: "json" }),
  currencyCode: text("currency_code"),
  amount: text("amount"),
  date: text("date"),
  updatedAt: text("updated_at"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const onlinePaymentOrders = sqliteTable("online_payment_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  paymentSourceId: text("payment_source_id"),
  invoiceSourceId: text("invoice_source_id"),
  clientSourceId: text("client_source_id"),
  gateway: text("gateway"),
  chargeId: text("charge_id"),
  transactionDate: text("transaction_date"),
  status: text("status"),
  amount: text("amount"),
  feeAmount: text("fee_amount"),
  netAmount: text("net_amount"),
  currencyCode: text("currency_code"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const checkoutLinks = sqliteTable("checkout_links", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  name: text("name"),
  description: text("description"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  taxSourceId: text("tax_source_id"),
  active: integer("active", { mode: "boolean" }),
  urlSlug: text("url_slug"),
  paymentsCount: integer("payments_count"),
  totalCollected: text("total_collected"),
  createdAt: text("created_at"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const otherIncomes = sqliteTable("other_incomes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  categoryName: text("category_name"),
  paymentType: text("payment_type"),
  sourceName: text("source_name"),
  date: text("date"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  note: text("note"),
  taxesJson: text("taxes_json", { mode: "json" }),
  visibilityState: integer("visibility_state"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const expenseCategories = sqliteTable("expense_categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  category: text("category"),
  parentSourceId: text("parent_source_id"),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  isCogs: integer("is_cogs", { mode: "boolean" }),
  isEditable: integer("is_editable", { mode: "boolean" }),
  transactionPosted: integer("transaction_posted", { mode: "boolean" }),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
  /** Expense account this category posts to; null uses the default Expenses (or COGS) account. */
  accountSourceId: text("account_source_id"),
});

export const expenses = sqliteTable(
  "expenses",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    accountingSystemId: text("accounting_systemid"),
    accountSourceId: text("account_source_id"),
    accountName: text("account_name"),
    clientSourceId: text("client_source_id"),
    projectSourceId: text("project_source_id"),
    categorySourceId: text("category_source_id"),
    invoiceSourceId: text("invoice_source_id"),
    staffSourceId: text("staff_source_id"),
    profileSourceId: text("profile_source_id"),
    transactionSourceId: text("transaction_source_id"),
    externalInvoiceSourceId: text("external_invoice_source_id"),
    externalSystemId: text("external_system_id"),
    externalAccountSourceId: text("external_account_source_id"),
    converseProjectSourceId: text("converse_project_source_id"),
    modernProjectSourceId: text("modern_project_source_id"),
    backgroundJobSourceId: text("background_job_source_id"),
    vendor: text("vendor"),
    notes: text("notes"),
    currencyCode: text("currency_code"),
    amount: text("amount"),
    date: text("date"),
    bankName: text("bank_name"),
    status: integer("status"),
    markupPercent: text("markup_percent"),
    compoundedTax: integer("compounded_tax", { mode: "boolean" }),
    fromBulkImport: integer("from_bulk_import", { mode: "boolean" }),
    billable: integer("billable", { mode: "boolean" }),
    billMatchesJson: text("bill_matches_json", { mode: "json" }),
    potentialBillPayment: integer("potential_bill_payment", { mode: "boolean" }),
    version: integer("version"),
    hasReceipt: integer("has_receipt", { mode: "boolean" }),
    includeReceipt: integer("include_receipt", { mode: "boolean" }),
    isCogs: integer("is_cogs", { mode: "boolean" }),
    isDuplicate: integer("is_duplicate", { mode: "boolean" }),
    updatedAt: text("updated_at"),
    visibilityState: integer("visibility_state"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  // profile_source_id: the recurring expense (FreshBooks expense profile) that created it.
  (table) => ({ profileIdx: index("expenses_profile_idx").on(table.profileSourceId) }),
);

export const expenseTaxes = sqliteTable(
  "expense_taxes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    expenseSourceId: text("expense_source_id").notNull(),
    slot: integer("slot").notNull(),
    taxName: text("tax_name"),
    taxPercent: text("tax_percent"),
    taxAmount: text("tax_amount"),
    currencyCode: text("currency_code"),
  },
  (table) => ({
    expenseIdx: index("expense_taxes_expense_idx").on(table.expenseSourceId, table.slot),
  }),
);

export const files = sqliteTable("files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").unique(),
  originalFilename: text("original_filename"),
  localPath: text("local_path"),
  mediaType: text("media_type"),
  byteLength: integer("byte_length"),
  sha256: text("sha256"),
  storageStatus: text("storage_status").notNull(),
  sourceJwt: text("source_jwt"),
  sourceBucket: text("source_bucket"),
  sourceKey: text("source_key"),
  sourceFilename: text("source_filename"),
  downloadedAt: text("downloaded_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const expenseAttachments = sqliteTable("expense_attachments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  expenseSourceId: text("expense_source_id").notNull(),
  fileSourceId: text("file_source_id"),
  mediaType: text("media_type"),
  jwt: text("jwt"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const fileLinks = sqliteTable(
  "file_links",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    fileSourceId: text("file_source_id").notNull(),
    entityType: text("entity_type").notNull(),
    entitySourceId: text("entity_source_id").notNull(),
    relation: text("relation").notNull(),
  },
  (table) => ({
    entityIdx: index("file_links_entity_idx").on(table.entityType, table.entitySourceId),
    fileIdx: index("file_links_file_idx").on(table.fileSourceId),
  }),
);

export const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  name: text("name"),
  description: text("description"),
  sku: text("sku"),
  inventory: text("inventory"),
  quantity: text("quantity"),
  unitCostAmount: text("unit_cost_amount"),
  unitCostCurrencyCode: text("unit_cost_currency_code"),
  tax1SourceId: text("tax_1_source_id"),
  tax2SourceId: text("tax_2_source_id"),
  updatedAt: text("updated_at"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const taxes = sqliteTable("taxes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  accountingSystemId: text("accounting_systemid"),
  name: text("name"),
  number: text("number"),
  amount: text("amount"),
  compound: integer("compound", { mode: "boolean" }),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
  /** Liability account this tax posts to; null uses the default Sales Taxes Payable account. */
  accountSourceId: text("account_source_id"),
  /** Tax paid on expenses is claimed back (true) or part of the cost (false); null follows the business setting. */
  recoverable: integer("recoverable", { mode: "boolean" }),
});

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  businessSourceId: text("business_source_id"),
  clientSourceId: text("client_source_id"),
  title: text("title"),
  description: text("description"),
  projectType: text("project_type"),
  billingMethod: text("billing_method"),
  fixedPriceAmount: text("fixed_price_amount"),
  rateAmount: text("rate_amount"),
  flatRate: text("flat_rate"),
  budget: text("budget"),
  dueDate: text("due_date"),
  internal: integer("internal", { mode: "boolean" }),
  projectManagerId: text("project_manager_id"),
  billedAmount: text("billed_amount"),
  billedStatus: text("billed_status"),
  retainerId: text("retainer_id"),
  groupId: text("group_id"),
  complete: integer("complete", { mode: "boolean" }),
  active: integer("active", { mode: "boolean" }),
  loggedDuration: integer("logged_duration"),
  servicesJson: text("services_json", { mode: "json" }),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
  /** The client was invited to the project: its discussion and files show in their client account (migration 19). */
  clientAccess: integer("client_access", { mode: "boolean" }),
});

export const projectServices = sqliteTable(
  "project_services",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectSourceId: text("project_source_id").notNull(),
    serviceSourceId: text("service_source_id").notNull(),
    name: text("name"),
    billable: integer("billable", { mode: "boolean" }),
    visState: integer("vis_state"),
    rawJson: text("raw_json", { mode: "json" }),
  },
  (table) => ({
    projectIdx: index("project_services_project_idx").on(table.projectSourceId),
  }),
);

export const services = sqliteTable("services", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  businessSourceId: text("business_source_id"),
  name: text("name"),
  billable: integer("billable", { mode: "boolean" }),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const serviceRates = sqliteTable(
  "service_rates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serviceSourceId: text("service_source_id").notNull(),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    serviceIdx: index("service_rates_service_idx").on(table.serviceSourceId),
  }),
);

export const tasks = sqliteTable("tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  name: text("name"),
  description: text("description"),
  billable: integer("billable", { mode: "boolean" }),
  rateAmount: text("rate_amount"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const timeEntries = sqliteTable("time_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  businessSourceId: text("business_source_id"),
  identitySourceId: text("identity_source_id"),
  clientSourceId: text("client_source_id"),
  projectSourceId: text("project_source_id"),
  serviceSourceId: text("service_source_id"),
  taskSourceId: text("task_source_id"),
  invoiceSourceId: text("invoice_source_id"),
  startedAt: text("started_at"),
  localStartedAt: text("local_started_at"),
  createdAt: text("created_at"),
  duration: integer("duration"),
  note: text("note"),
  billable: integer("billable", { mode: "boolean" }),
  billed: integer("billed", { mode: "boolean" }),
  isLogged: integer("is_logged", { mode: "boolean" }),
  activeTimer: integer("active_timer", { mode: "boolean" }),
  pendingClient: text("pending_client"),
  pendingProject: text("pending_project"),
  pendingTask: text("pending_task"),
  retainerId: text("retainer_id"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const billVendors = sqliteTable("bill_vendors", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  name: text("name"),
  email: text("email"),
  phone: text("phone"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const bills = sqliteTable("bills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  vendorSourceId: text("vendor_source_id"),
  billNumber: text("bill_number"),
  issueDate: text("issue_date"),
  dueDate: text("due_date"),
  amount: text("amount"),
  paidAmount: text("paid_amount"),
  outstandingAmount: text("outstanding_amount"),
  currencyCode: text("currency_code"),
  status: text("status"),
  notes: text("notes"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const billLines = sqliteTable("bill_lines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  billSourceId: text("bill_source_id").notNull(),
  sourceId: text("source_id"),
  description: text("description"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const billPayments = sqliteTable("bill_payments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  billSourceId: text("bill_source_id"),
  vendorSourceId: text("vendor_source_id"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  date: text("date"),
  type: text("type"),
  note: text("note"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const creditNotes = sqliteTable("credit_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  clientSourceId: text("client_source_id"),
  creditNumber: text("credit_number"),
  creditType: text("credit_type"),
  description: text("description"),
  notes: text("notes"),
  terms: text("terms"),
  amount: text("amount"),
  paidAmount: text("paid_amount"),
  remainingAmount: text("remaining_amount"),
  currencyCode: text("currency_code"),
  date: text("date"),
  status: text("status"),
  displayStatus: text("display_status"),
  v3Status: text("v3_status"),
  lastOrderStatus: text("last_order_status"),
  extArchive: integer("ext_archive"),
  linesJson: text("lines_json", { mode: "json" }),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const creditNoteLines = sqliteTable(
  "credit_note_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    creditNoteSourceId: text("credit_note_source_id").notNull(),
    sourceId: text("source_id"),
    name: text("name"),
    description: text("description"),
    quantity: text("quantity"),
    unitCostAmount: text("unit_cost_amount"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    taxName1: text("tax_name_1"),
    taxAmount1: text("tax_amount_1"),
    taxName2: text("tax_name_2"),
    taxAmount2: text("tax_amount_2"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    creditNoteIdx: index("credit_note_lines_credit_note_idx").on(table.creditNoteSourceId),
  }),
);

export const journalEntryAccounts = sqliteTable("journal_entry_accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  accountNumber: text("account_number"),
  name: text("name"),
  accountName: text("account_name"),
  accountType: text("account_type"),
  balance: text("balance"),
  currencyCode: text("currency_code"),
  custom: integer("custom", { mode: "boolean" }),
  createdAt: text("created_at"),
  subAccountsJson: text("sub_accounts_json", { mode: "json" }),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const journalEntrySubAccounts = sqliteTable("journal_entry_sub_accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  parentAccountSourceId: text("parent_account_source_id"),
  subAccountNumber: text("sub_account_number"),
  name: text("name"),
  accountType: text("account_type"),
  balance: text("balance"),
  currencyCode: text("currency_code"),
  custom: integer("custom", { mode: "boolean" }),
  transactionPosted: integer("transaction_posted", { mode: "boolean" }),
  createdAt: text("created_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const journalEntryDetails = sqliteTable("journal_entry_details", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  detailId: text("detail_id"),
  entryId: text("entry_id"),
  accountSourceId: text("account_source_id"),
  accountName: text("account_name"),
  accountNumber: text("account_number"),
  accountType: text("account_type"),
  subAccountSourceId: text("sub_account_source_id"),
  subAccountName: text("sub_account_name"),
  subAccountNumber: text("sub_account_number"),
  userEnteredDate: text("user_entered_date"),
  name: text("name"),
  description: text("description"),
  detailType: text("detail_type"),
  debitAmount: text("debit_amount"),
  creditAmount: text("credit_amount"),
  balance: text("balance"),
  currencyCode: text("currency_code"),
  clientSourceId: text("client_source_id"),
  invoiceSourceId: text("invoice_source_id"),
  paymentSourceId: text("payment_source_id"),
  expenseSourceId: text("expense_source_id"),
  creditNoteSourceId: text("credit_note_source_id"),
  entryJson: text("entry_json", { mode: "json" }),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const manualJournalEntries = sqliteTable("manual_journal_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  name: text("name"),
  description: text("description"),
  userEnteredDate: text("user_entered_date"),
  currencyCode: text("currency_code"),
  totalDebit: text("total_debit"),
  totalCredit: text("total_credit"),
  linesJson: text("lines_json", { mode: "json" }),
  createdAt: text("created_at"),
  visibilityState: integer("visibility_state"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const reportRuns = sqliteTable("report_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  reportType: text("report_type").notNull(),
  startedAt: text("started_at"),
  filtersJson: text("filters_json", { mode: "json" }).notNull(),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const reportRows = sqliteTable(
  "report_rows",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    reportRunSourceId: text("report_run_source_id").notNull(),
    rowPath: text("row_path"),
    label: text("label"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    runIdx: index("report_rows_run_idx").on(table.reportRunSourceId),
  }),
);

export const recurringProfiles = sqliteTable("recurring_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  clientSourceId: text("client_source_id"),
  profileNumber: text("profile_number"),
  status: text("status"),
  createDate: text("create_date"),
  nextDate: text("next_date"),
  frequency: text("frequency"),
  occurrences: integer("occurrences"),
  totalOccurrences: integer("total_occurrences"),
  sendEmail: integer("send_email", { mode: "boolean" }),
  includePdf: integer("include_pdf", { mode: "boolean" }),
  autoBill: integer("auto_bill", { mode: "boolean" }),
  description: text("description"),
  notes: text("notes"),
  terms: text("terms"),
  poNumber: text("po_number"),
  discountValue: text("discount_value"),
  discountTotal: text("discount_total"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  presentationJson: text("presentation_json", { mode: "json" }),
  linesJson: text("lines_json", { mode: "json" }),
  visibilityState: integer("visibility_state"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const retainers = sqliteTable("retainers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  clientSourceId: text("client_source_id"),
  title: text("title"),
  status: text("status"),
  frequency: text("frequency"),
  startDate: text("start_date"),
  nextIssueDate: text("next_issue_date"),
  hoursBudget: text("hours_budget"),
  rateAmount: text("rate_amount"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  description: text("description"),
  notes: text("notes"),
  terms: text("terms"),
  visibilityState: integer("visibility_state"),
  updatedAt: text("updated_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const bankConnections = sqliteTable("bank_connections", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  institutionName: text("institution_name"),
  accountName: text("account_name"),
  accountMask: text("account_mask"),
  accountType: text("account_type"),
  currencyCode: text("currency_code"),
  balance: text("balance"),
  status: text("status"),
  lastSyncedAt: text("last_synced_at"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

/**
 * Credentials for live bank connections (Plaid access token, SimpleFIN access
 * URL). Kept out of bank_connections.raw_json so they are never returned by the
 * API or copied into exports. `payload` is AES-GCM encrypted with
 * SETTINGS_ENCRYPTION_KEY (or the older FRESHBOS_ENCRYPTION_KEY) when `encryption` is "aes-256-gcm".
 */
export const bankConnectionCredentials = sqliteTable("bank_connection_credentials", {
  connectionSourceId: text("connection_source_id").primaryKey(),
  provider: text("provider").notNull(),
  encryption: text("encryption").notNull(),
  payload: text("payload").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * The in-app FreshBooks import (src/server/freshbooks). One row: the user's own FreshBooks app and
 * its OAuth tokens. `client_secret`, `access_token` and `refresh_token` are sealed with
 * SETTINGS_ENCRYPTION_KEY (secret-box) and are never returned by the API.
 */
export const freshbooksConnections = sqliteTable("freshbooks_connections", {
  id: integer("id").primaryKey(),
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  tokenExpiresAt: integer("token_expires_at"),
  scope: text("scope"),
  identityId: text("identity_id"),
  businessesJson: text("businesses_json").notNull().default("[]"),
  selectedBusinessId: text("selected_business_id"),
  connectedBy: text("connected_by"),
  connectedAt: text("connected_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Single-use OAuth `state` values (stored hashed), bound to the session that started the connection. */
export const freshbooksOauthStates = sqliteTable("freshbooks_oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  userSourceId: text("user_source_id").notNull(),
  sessionHash: text("session_hash").notNull(),
  expiresAt: integer("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
});

/** In-app import runs: a resumable state machine advanced one bounded step per Durable Object alarm. */
export const freshbooksImportJobs = sqliteTable(
  "freshbooks_import_jobs",
  {
    id: text("id").primaryKey(),
    status: text("status").notNull(),
    mode: text("mode").notNull(),
    businessId: text("business_id").notNull(),
    businessName: text("business_name"),
    accountId: text("account_id"),
    businessUuid: text("business_uuid"),
    identityJson: text("identity_json"),
    stepIndex: integer("step_index").notNull().default(0),
    page: integer("page").notNull().default(1),
    cursor: text("cursor"),
    attempts: integer("attempts").notNull().default(0),
    nextRunAt: integer("next_run_at"),
    progressJson: text("progress_json").notNull(),
    errorsJson: text("errors_json").notNull().default("[]"),
    lastError: text("last_error"),
    startedBy: text("started_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    finishedAt: text("finished_at"),
  },
  (table) => ({
    createdIdx: index("freshbooks_import_jobs_created_idx").on(table.createdAt),
  }),
);

/** AI categorization results, one per expense a decision model looked at (src/server/ai). */
export const aiCategorySuggestions = sqliteTable(
  "ai_category_suggestions",
  {
    expenseSourceId: text("expense_source_id").primaryKey(),
    categorySourceId: text("category_source_id"),
    probability: real("probability").notNull().default(0),
    provider: text("provider").notNull(),
    model: text("model"),
    /** applied | suggested | accepted | rejected | none | failed */
    status: text("status").notNull(),
    error: text("error"),
    createdAt: text("created_at").notNull(),
    decidedAt: text("decided_at"),
  },
  (table) => ({
    statusIdx: index("ai_category_suggestions_status_idx").on(table.status),
  }),
);

/** One row per recurring template and issue date (src/server/recurring): never issue twice. */
export const recurringRuns = sqliteTable(
  "recurring_runs",
  {
    profileSourceId: text("profile_source_id").notNull(),
    issueDate: text("issue_date").notNull(),
    invoiceSourceId: text("invoice_source_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.profileSourceId, table.issueDate] }) }),
);

/** Uploaded files kept in the database when there's no R2 bucket (src/server/storage/sqlite-file-storage.ts). */
export const fileBlobs = sqliteTable(
  "file_blobs",
  {
    key: text("key").notNull(),
    chunk: integer("chunk").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
    contentType: text("content_type"),
    size: integer("size").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.key, table.chunk] }) }),
);

/** A client's saved card for auto-bill (src/server/payments/saved-cards.ts). The card itself stays in Stripe. */
export const clientPaymentMethods = sqliteTable(
  "client_payment_methods",
  {
    clientSourceId: text("client_source_id").primaryKey(),
    provider: text("provider").notNull(),
    customerId: text("customer_id").notNull(),
    paymentMethodId: text("payment_method_id").notNull(),
    brand: text("brand"),
    last4: text("last4"),
    expMonth: integer("exp_month"),
    expYear: integer("exp_year"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    /** Stripe's payment method type: "card", "us_bank_account" (ACH), "acss_debit" (PAD) or "sepa_debit". */
    methodType: text("method_type").notNull().default("card"),
    /** The bank's name, for a bank account. */
    bankName: text("bank_name"),
    /** The Stripe mandate a bank account is debited under. */
    mandateId: text("mandate_id"),
  },
  (table) => ({
    paymentMethodIdx: index("client_payment_methods_pm_idx").on(table.paymentMethodId),
  }),
);

/**
 * Retries of failed automatic charges (src/server/payments/autobill-retries.ts): one row per invoice
 * and attempt, claimed ("running") before it charges, so an attempt never charges twice.
 */
export const autobillRetries = sqliteTable(
  "autobill_retries",
  {
    invoiceSourceId: text("invoice_source_id").notNull(),
    /** The charge attempt this row makes: 2 for the first retry. */
    attempt: integer("attempt").notNull(),
    dueAt: text("due_at").notNull(),
    /** "scheduled", "running", "done", "skipped" or "canceled". */
    status: text("status").notNull(),
    /** "schedule" (the automatic retry) or "manual" (Retry payment). */
    trigger: text("trigger").notNull(),
    paymentIntentId: text("payment_intent_id"),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.invoiceSourceId, table.attempt] }),
    dueIdx: index("autobill_retries_due_idx").on(table.status, table.dueAt),
  }),
);

/**
 * Late-payment reminders and late fees (src/server/reminders): one row per invoice, kind, step and
 * due date, claimed before anything is sent or charged, so nothing happens twice.
 */
export const invoiceAutomationRuns = sqliteTable(
  "invoice_automation_runs",
  {
    invoiceSourceId: text("invoice_source_id").notNull(),
    /** "reminder" or "late_fee". */
    kind: text("kind").notNull(),
    /** Reminder position (1-3), or the late fee's occurrence (1, 2, ... when it repeats). */
    step: integer("step").notNull(),
    /** The invoice's due date when the step ran: moving the due date starts a new schedule. */
    dueDate: text("due_date").notNull(),
    scheduledFor: text("scheduled_for").notNull(),
    /** "sent", "applied", "skipped" or "failed". */
    status: text("status").notNull(),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.invoiceSourceId, table.kind, table.step, table.dueDate],
    }),
  }),
);

/** Outbox of notification emails (src/server/notifications/notification-emails.ts). */
export const notificationEmails = sqliteTable(
  "notification_emails",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    kind: text("kind").notNull(),
    recipient: text("recipient").notNull(),
    toEmail: text("to_email").notNull(),
    clientSourceId: text("client_source_id"),
    entityType: text("entity_type"),
    entitySourceId: text("entity_source_id"),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
    lastError: text("last_error"),
    sentEmailSourceId: text("sent_email_source_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    statusIdx: index("notification_emails_status_idx").on(table.status, table.nextAttemptAt),
  }),
);

/**
 * Outbound webhooks (Settings → Webhooks, src/server/webhooks). Migration 22. `events` is a JSON
 * list of event names ("invoice.create"); `secret` signs each delivery and is sealed with
 * SETTINGS_ENCRYPTION_KEY when it's set.
 */
export const webhookSubscriptions = sqliteTable("webhook_subscriptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  url: text("url").notNull(),
  description: text("description"),
  events: text("events").notNull(),
  secret: text("secret").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdByUserSourceId: text("created_by_user_source_id").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * The webhook outbox and delivery log: one row per delivery of an event to a webhook, queued with
 * the event (same transaction) and sent by the Durable Object alarm. `payload` is the exact JSON
 * body. A redelivery is a new row with the same `event_id`.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    webhookSourceId: text("webhook_source_id").notNull(),
    eventId: text("event_id").notNull(),
    eventName: text("event_name").notNull(),
    objectId: text("object_id"),
    payload: text("payload").notNull(),
    /** pending | sending | succeeded | failed */
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
    lastAttemptAt: text("last_attempt_at"),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    lastError: text("last_error"),
    durationMs: integer("duration_ms"),
    redeliveryOf: text("redelivery_of"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    statusIdx: index("webhook_deliveries_status_idx").on(table.status, table.nextAttemptAt),
    webhookIdx: index("webhook_deliveries_webhook_idx").on(table.webhookSourceId, table.id),
  }),
);

/** Web Push VAPID key pair (one row, id 1). The private key is sealed when SETTINGS_ENCRYPTION_KEY is set. */
export const webPushKeys = sqliteTable("web_push_keys", {
  id: integer("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  createdAt: text("created_at").notNull(),
});

/** A signed-in user's Web Push subscription: one per browser or installed app (Your account → Push notifications). */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userSourceId: text("user_source_id").notNull(),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    deviceLabel: text("device_label"),
    appOrigin: text("app_origin"),
    createdAt: text("created_at").notNull(),
    lastSuccessAt: text("last_success_at"),
    lastError: text("last_error"),
  },
  (table) => ({
    userIdx: index("push_subscriptions_user_idx").on(table.userSourceId),
  }),
);

/** Outbox of push notifications (src/server/notifications/push.ts), sent by the Durable Object alarm. */
export const notificationPushes = sqliteTable(
  "notification_pushes",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    kind: text("kind").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    url: text("url"),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    statusIdx: index("notification_pushes_status_idx").on(table.status, table.nextAttemptAt),
  }),
);

/** Recurring expense templates (src/server/recurring/recurring-expenses.ts), FreshBooks' expense profiles. */
export const recurringExpenses = sqliteTable(
  "recurring_expenses",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    /** active | paused | completed */
    status: text("status").notNull().default("active"),
    /** FreshBooks frequency code: "w", "m", "y", or a custom "2w", "3m", "10d", ... */
    frequency: text("frequency").notNull(),
    startDate: text("start_date"),
    nextDate: text("next_date"),
    endDate: text("end_date"),
    anchorDay: integer("anchor_day"),
    occurrences: integer("occurrences").notNull().default(0),
    /** 0 = until stopped. */
    totalOccurrences: integer("total_occurrences").notNull().default(0),
    /** The member who set it up: each expense is theirs, and employees only see their own. */
    staffSourceId: text("staff_source_id"),
    vendor: text("vendor"),
    categorySourceId: text("category_source_id"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    /** The expense body (ExpenseWriteSchema) each run creates. */
    templateJson: text("template_json", { mode: "json" }).notNull(),
    imported: integer("imported", { mode: "boolean" }).notNull().default(false),
    /** Why the last run couldn't create the expense (the template is then paused). */
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    rawJson: text("raw_json", { mode: "json" }),
  },
  (table) => ({ staffIdx: index("recurring_expenses_staff_idx").on(table.staffSourceId) }),
);

/** One row per recurring expense and date, written before the expense is created. */
export const recurringExpenseRuns = sqliteTable(
  "recurring_expense_runs",
  {
    profileSourceId: text("profile_source_id").notNull(),
    issueDate: text("issue_date").notNull(),
    expenseSourceId: text("expense_source_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.profileSourceId, table.issueDate] }) }),
);

/**
 * How a bank transaction is accounted for, other than an expense (those stay in
 * bank_transactions.matched_expense_source_id): matched to a payment, other income or bill payment
 * (`match_source_id`), or marked as a transfer, owner's equity or a loan (no record).
 */
export const bankTransactionMatches = sqliteTable(
  "bank_transaction_matches",
  {
    bankTransactionSourceId: text("bank_transaction_source_id").primaryKey(),
    matchType: text("match_type").notNull(),
    matchSourceId: text("match_source_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    recordIdx: index("bank_transaction_matches_record_idx").on(
      table.matchType,
      table.matchSourceId,
    ),
  }),
);

/**
 * One statement period of one bank account (src/server/services/reconciliation-service.ts).
 * Balances are minor units. `status` is "in_progress" or "completed"; a completed one locks its items.
 */
export const bankReconciliations = sqliteTable(
  "bank_reconciliations",
  {
    sourceId: text("source_id").primaryKey(),
    bankConnectionSourceId: text("bank_connection_source_id").notNull(),
    statementStartDate: text("statement_start_date"),
    statementEndDate: text("statement_end_date").notNull(),
    openingBalanceMinor: integer("opening_balance_minor").notNull(),
    endingBalanceMinor: integer("ending_balance_minor").notNull(),
    currencyCode: text("currency_code").notNull(),
    status: text("status").notNull(),
    createdAt: text("created_at").notNull(),
    createdBy: text("created_by"),
    completedAt: text("completed_at"),
    completedBy: text("completed_by"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    connectionIdx: index("bank_reconciliations_connection_idx").on(
      table.bankConnectionSourceId,
      table.status,
    ),
  }),
);

/** The bank transactions ticked off as cleared in a reconciliation (amount snapshot in minor units). */
export const bankReconciliationItems = sqliteTable(
  "bank_reconciliation_items",
  {
    reconciliationSourceId: text("reconciliation_source_id").notNull(),
    bankTransactionSourceId: text("bank_transaction_source_id").notNull(),
    amountMinor: integer("amount_minor").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.reconciliationSourceId, table.bankTransactionSourceId] }),
    txIdx: uniqueIndex("bank_reconciliation_items_tx_idx").on(table.bankTransactionSourceId),
  }),
);

/**
 * Sales tax payments (remittances) to a tax agency, and refunds from it (a negative amount). Each one
 * posts Dr Sales Taxes Payable / Cr Cash in the ledger (src/server/repositories/ledger.ts).
 */
export const taxPayments = sqliteTable(
  "tax_payments",
  {
    sourceId: text("source_id").primaryKey(),
    taxName: text("tax_name").notNull(),
    date: text("date").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currencyCode: text("currency_code").notNull(),
    periodStart: text("period_start"),
    periodEnd: text("period_end"),
    reference: text("reference"),
    notes: text("notes"),
    createdAt: text("created_at").notNull(),
    createdBy: text("created_by"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    dateIdx: index("tax_payments_date_idx").on(table.date),
  }),
);

export const schemaMigrations = sqliteTable("schema_migrations", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  appliedAt: text("applied_at").notNull(),
});

export const bankTransactions = sqliteTable("bank_transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull().unique(),
  bankConnectionSourceId: text("bank_connection_source_id"),
  date: text("date"),
  description: text("description"),
  merchant: text("merchant"),
  amount: text("amount"),
  currencyCode: text("currency_code"),
  status: text("status"),
  matchedExpenseSourceId: text("matched_expense_source_id"),
  rawJson: text("raw_json", { mode: "json" }).notNull(),
});

export const genericResources = sqliteTable(
  "generic_resources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    endpointId: text("endpoint_id").notNull(),
    sourceId: text("source_id").notNull(),
    title: text("title"),
    status: text("status"),
    amount: text("amount"),
    currencyCode: text("currency_code"),
    updatedAt: text("updated_at"),
    visibilityState: integer("visibility_state"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    genericUnique: uniqueIndex("generic_resources_endpoint_source_unique").on(
      table.endpointId,
      table.sourceId,
    ),
    genericEndpointIdx: index("generic_resources_endpoint_idx").on(table.endpointId),
  }),
);

export const businessResources = sqliteTable(
  "business_resources",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    endpointId: text("endpoint_id").notNull(),
    sourceId: text("source_id").notNull(),
    sourceNumber: text("source_number"),
    title: text("title"),
    clientSourceId: text("client_source_id"),
    projectSourceId: text("project_source_id"),
    invoiceSourceId: text("invoice_source_id"),
    parentSourceId: text("parent_source_id"),
    status: text("status"),
    type: text("type"),
    currencyCode: text("currency_code"),
    amount: text("amount"),
    balance: text("balance"),
    startDate: text("start_date"),
    endDate: text("end_date"),
    issueDate: text("issue_date"),
    dueDate: text("due_date"),
    updatedAt: text("updated_at"),
    visibilityState: integer("visibility_state"),
    rawJson: text("raw_json", { mode: "json" }).notNull(),
  },
  (table) => ({
    businessUnique: uniqueIndex("business_resources_endpoint_source_unique").on(
      table.endpointId,
      table.sourceId,
    ),
    businessEndpointIdx: index("business_resources_endpoint_idx").on(table.endpointId),
    businessClientIdx: index("business_resources_client_idx").on(table.clientSourceId),
    businessProjectIdx: index("business_resources_project_idx").on(table.projectSourceId),
    businessInvoiceIdx: index("business_resources_invoice_idx").on(table.invoiceSourceId),
  }),
);

export const appEvents = sqliteTable("app_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").notNull(),
  source: text("source").notNull(),
  payloadJson: text("payload_json", { mode: "json" }).notNull(),
  receivedAt: text("received_at").notNull(),
});

/** One row per retainer period (src/server/recurring/retainers.ts), with the terms it started with. */
export const retainerPeriods = sqliteTable(
  "retainer_periods",
  {
    retainerSourceId: text("retainer_source_id").notNull(),
    periodStart: text("period_start").notNull(),
    /** The next period's start: the period covers periodStart up to the day before. */
    periodEnd: text("period_end").notNull(),
    fee: text("fee"),
    hoursBudget: text("hours_budget"),
    excessRate: text("excess_rate"),
    currencyCode: text("currency_code"),
    invoiceSourceId: text("invoice_source_id"),
    excessInvoiceSourceId: text("excess_invoice_source_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ pk: primaryKey({ columns: [table.retainerSourceId, table.periodStart] }) }),
);

/** Comment threads on invoices and estimates (src/server/ops/document-comments.ts). */
export const documentComments = sqliteTable(
  "document_comments",
  {
    sourceId: text("source_id").primaryKey(),
    /** "invoice", "estimate" or "project" (a project discussion). */
    entityType: text("entity_type").notNull(),
    entitySourceId: text("entity_source_id").notNull(),
    clientSourceId: text("client_source_id"),
    /** "client" (share page or client portal) or "staff" (a team member in the app). */
    authorType: text("author_type").notNull(),
    authorName: text("author_name").notNull(),
    authorEmail: text("author_email"),
    userSourceId: text("user_source_id"),
    /** Plain text, never HTML. */
    body: text("body").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({
    entityIdx: index("document_comments_entity_idx").on(
      table.entityType,
      table.entitySourceId,
      table.createdAt,
    ),
  }),
);

/**
 * A client's own team in the client portal (src/server/ops/client-portal-team.ts): people the client
 * invited, each signing in with their own email, scoped to that one client. Migration 21.
 */
export const clientPortalMembers = sqliteTable(
  "client_portal_members",
  {
    sourceId: text("source_id").primaryKey(),
    clientSourceId: text("client_source_id").notNull(),
    /** Lowercased. */
    email: text("email").notNull(),
    name: text("name"),
    /** Who invited them: the client's email address, or "staff". */
    invitedBy: text("invited_by"),
    createdAt: text("created_at").notNull(),
    lastSignInAt: text("last_sign_in_at"),
  },
  (table) => ({
    clientEmailIdx: uniqueIndex("client_portal_members_client_email_idx").on(
      table.clientSourceId,
      table.email,
    ),
    emailIdx: index("client_portal_members_email_idx").on(table.email),
  }),
);

// ---------------------------------------------------------------------------
// Better Auth (src/server/auth/better-auth.ts): identity, sessions, the OAuth 2.1 provider for the
// MCP endpoint and two-factor sign-in. Migration 17. Lists are JSON text, dates epoch milliseconds.
// ---------------------------------------------------------------------------

const ms = (name: string) => integer(name, { mode: "timestamp_ms" });
const flag = (name: string) => integer(name, { mode: "boolean" });

export const baUser = sqliteTable("auth_user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: flag("email_verified").notNull().default(false),
  image: text("image"),
  twoFactorEnabled: flag("two_factor_enabled").default(false),
  createdAt: ms("created_at").notNull(),
  updatedAt: ms("updated_at").notNull(),
});

export const baSession = sqliteTable(
  "auth_session",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => baUser.id, { onDelete: "cascade" }),
    expiresAt: ms("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
  },
  (t) => [index("auth_session_user_idx").on(t.userId)],
);

export const baAccount = sqliteTable(
  "auth_account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => baUser.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: ms("access_token_expires_at"),
    refreshTokenExpiresAt: ms("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
  },
  (t) => [index("auth_account_user_idx").on(t.userId)],
);

export const baVerification = sqliteTable(
  "auth_verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: ms("expires_at").notNull(),
    createdAt: ms("created_at").notNull(),
    updatedAt: ms("updated_at").notNull(),
  },
  (t) => [index("auth_verification_identifier_idx").on(t.identifier)],
);

export const baJwks = sqliteTable("auth_jwks", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  alg: text("alg"),
  crv: text("crv"),
  createdAt: ms("created_at").notNull(),
  expiresAt: ms("expires_at"),
});

export const baTwoFactor = sqliteTable(
  "auth_two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => baUser.id, { onDelete: "cascade" }),
    verified: flag("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: ms("locked_until"),
  },
  (t) => [
    index("auth_two_factor_user_idx").on(t.userId),
    index("auth_two_factor_secret_idx").on(t.secret),
  ],
);

export const baOauthClient = sqliteTable(
  "oauth_client",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull().unique(),
    clientSecret: text("client_secret"),
    clientDiscoveryId: text("client_discovery_id"),
    disabled: flag("disabled").default(false),
    skipConsent: flag("skip_consent"),
    enableEndSession: flag("enable_end_session"),
    subjectType: text("subject_type"),
    scopes: text("scopes"),
    clientCredentialsScopes: text("client_credentials_scopes"),
    userId: text("user_id").references(() => baUser.id),
    createdAt: ms("created_at"),
    updatedAt: ms("updated_at"),
    name: text("name"),
    uri: text("uri"),
    icon: text("icon"),
    contacts: text("contacts"),
    tos: text("tos"),
    policy: text("policy"),
    softwareId: text("software_id"),
    softwareVersion: text("software_version"),
    softwareStatement: text("software_statement"),
    redirectUris: text("redirect_uris").notNull(),
    postLogoutRedirectUris: text("post_logout_redirect_uris"),
    backchannelLogoutUri: text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: flag("backchannel_logout_session_required"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    applicationType: text("application_type"),
    jwks: text("jwks"),
    jwksUri: text("jwks_uri"),
    grantTypes: text("grant_types"),
    responseTypes: text("response_types"),
    requirePKCE: flag("require_pkce"),
    dpopBoundAccessTokens: flag("dpop_bound_access_tokens").default(false),
    referenceId: text("reference_id"),
    metadata: text("metadata"),
  },
  (t) => [index("oauth_client_user_idx").on(t.userId)],
);

export const baOauthResource = sqliteTable("oauth_resource", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),
  name: text("name").notNull(),
  accessTokenTtl: integer("access_token_ttl"),
  refreshTokenTtl: integer("refresh_token_ttl"),
  signingAlgorithm: text("signing_algorithm"),
  signingKeyId: text("signing_key_id"),
  allowedScopes: text("allowed_scopes"),
  customClaims: text("custom_claims"),
  dpopBoundAccessTokensRequired: flag("dpop_bound_access_tokens_required").default(false),
  disabled: flag("disabled").default(false),
  createdAt: ms("created_at"),
  updatedAt: ms("updated_at"),
  policyVersion: integer("policy_version").default(1),
  metadata: text("metadata"),
});

export const baOauthClientResource = sqliteTable(
  "oauth_client_resource",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => baOauthClient.clientId, { onDelete: "cascade" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => baOauthResource.identifier, { onDelete: "cascade" }),
    metadata: text("metadata"),
    createdAt: ms("created_at"),
  },
  (t) => [
    index("oauth_client_resource_client_idx").on(t.clientId),
    index("oauth_client_resource_resource_idx").on(t.resourceId),
  ],
);

export const baOauthRefreshToken = sqliteTable(
  "oauth_refresh_token",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => baOauthClient.clientId),
    sessionId: text("session_id").references(() => baSession.id, { onDelete: "set null" }),
    userId: text("user_id")
      .notNull()
      .references(() => baUser.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    expiresAt: ms("expires_at"),
    createdAt: ms("created_at"),
    revoked: ms("revoked"),
    rotatedAt: ms("rotated_at"),
    rotationReplayResponse: text("rotation_replay_response"),
    rotationReplayExpiresAt: ms("rotation_replay_expires_at"),
    authTime: ms("auth_time"),
    confirmation: text("confirmation"),
    scopes: text("scopes").notNull(),
  },
  (t) => [
    index("oauth_refresh_token_client_idx").on(t.clientId),
    index("oauth_refresh_token_session_idx").on(t.sessionId),
    index("oauth_refresh_token_user_idx").on(t.userId),
    index("oauth_refresh_token_code_idx").on(t.authorizationCodeId),
  ],
);

export const baOauthAccessToken = sqliteTable(
  "oauth_access_token",
  {
    id: text("id").primaryKey(),
    token: text("token").unique(),
    clientId: text("client_id")
      .notNull()
      .references(() => baOauthClient.clientId),
    sessionId: text("session_id").references(() => baSession.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => baUser.id),
    referenceId: text("reference_id"),
    authorizationCodeId: text("authorization_code_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    refreshId: text("refresh_id").references(() => baOauthRefreshToken.id),
    expiresAt: ms("expires_at"),
    createdAt: ms("created_at"),
    revoked: ms("revoked"),
    confirmation: text("confirmation"),
    scopes: text("scopes").notNull(),
  },
  (t) => [
    index("oauth_access_token_client_idx").on(t.clientId),
    index("oauth_access_token_session_idx").on(t.sessionId),
    index("oauth_access_token_user_idx").on(t.userId),
    index("oauth_access_token_code_idx").on(t.authorizationCodeId),
    index("oauth_access_token_refresh_idx").on(t.refreshId),
  ],
);

export const baOauthConsent = sqliteTable(
  "oauth_consent",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => baOauthClient.clientId),
    userId: text("user_id").references(() => baUser.id),
    referenceId: text("reference_id"),
    resources: text("resources"),
    requestedUserInfoClaims: text("requested_user_info_claims"),
    scopes: text("scopes").notNull(),
    createdAt: ms("created_at"),
    updatedAt: ms("updated_at"),
  },
  (t) => [
    index("oauth_consent_client_idx").on(t.clientId),
    index("oauth_consent_user_idx").on(t.userId),
  ],
);

export const baOauthClientAssertion = sqliteTable("oauth_client_assertion", {
  id: text("id").primaryKey(),
  expiresAt: ms("expires_at").notNull(),
});

/**
 * Stock an invoice has taken from each tracked item (src/server/repositories/inventory.ts): written
 * when the invoice is sent, cleared when it's deleted or back in draft.
 */
export const invoiceInventory = sqliteTable(
  "invoice_inventory",
  {
    invoiceSourceId: text("invoice_source_id").notNull(),
    itemSourceId: text("item_source_id").notNull(),
    quantity: text("quantity").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.invoiceSourceId, table.itemSourceId] }),
    itemIdx: index("invoice_inventory_item_idx").on(table.itemSourceId),
  }),
);

/**
 * A business trip (Expenses → Mileage). Migration 24. `rate_id` is the rate table it was valued at
 * (CA, CA-territories, UK, US or custom), `rate` the first rate used and `rate_breakdown` how the
 * amount was worked out. `expense_source_id` is the expense the trip created.
 */
export const mileageTrips = sqliteTable(
  "mileage_trips",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    date: text("date").notNull(),
    distance: text("distance").notNull(),
    unit: text("unit").notNull(),
    rateId: text("rate_id").notNull(),
    rate: text("rate").notNull(),
    rateBreakdown: text("rate_breakdown"),
    amount: text("amount").notNull(),
    currencyCode: text("currency_code").notNull(),
    purpose: text("purpose"),
    startLocation: text("start_location"),
    endLocation: text("end_location"),
    vehicle: text("vehicle"),
    clientSourceId: text("client_source_id"),
    projectSourceId: text("project_source_id"),
    categorySourceId: text("category_source_id"),
    billable: integer("billable").notNull().default(0),
    expenseSourceId: text("expense_source_id"),
    staffSourceId: text("staff_source_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => ({
    dateIdx: index("mileage_trips_date_idx").on(table.date),
    staffIdx: index("mileage_trips_staff_idx").on(table.staffSourceId, table.date),
  }),
);

/** Emailed receipts waiting for review (migration 31). Not expenses: they never touch the books. */
export const expenseDrafts = sqliteTable(
  "expense_drafts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sourceId: text("source_id").notNull().unique(),
    staffSourceId: text("staff_source_id").notNull(),
    fileSourceId: text("file_source_id"),
    fieldsJson: text("fields_json", { mode: "json" }).notNull(),
    reviewJson: text("review_json", { mode: "json" }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => ({ staffIdx: index("expense_drafts_staff_idx").on(table.staffSourceId) }),
);

/**
 * The posting settings of each locked range of dates (migration 32, #170). See
 * src/server/repositories/period-closes.ts.
 */
export const periodCloses = sqliteTable("period_closes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  throughDate: text("through_date").notNull(),
  settingsJson: text("settings_json", { mode: "json" }).notNull(),
  createdAt: text("created_at").notNull(),
});
