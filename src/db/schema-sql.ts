/**
 * Baseline Freshbos SQLite schema (migration 1).
 *
 * This is the single hand-written DDL for the database. It is applied by the
 * versioned migrator in `./migrations.ts` on both Node (better-sqlite3) and the
 * Cloudflare Durable Object, and `schema.ts` (the Drizzle schema used for
 * queries) is checked against it by `migrations.test.ts`.
 *
 * Do not edit existing statements to change a live schema: add a new entry to
 * `MIGRATIONS` instead, so existing databases are upgraded too.
 */
export const BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS source_exports (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  account_id TEXT,
  business_id TEXT,
  manifest_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_records (
  id TEXT PRIMARY KEY,
  export_id TEXT NOT NULL REFERENCES source_exports(id) ON DELETE CASCADE,
  endpoint_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_number TEXT,
  display_name TEXT,
  status TEXT,
  currency_code TEXT,
  amount TEXT,
  updated_at TEXT,
  raw_json TEXT NOT NULL,
  imported_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS source_records_endpoint_source_unique ON source_records(endpoint_id, source_id);
CREATE INDEX IF NOT EXISTS source_records_endpoint_idx ON source_records(endpoint_id);
CREATE INDEX IF NOT EXISTS source_records_export_idx ON source_records(export_id);

CREATE TABLE IF NOT EXISTS businesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  business_uuid TEXT,
  account_id TEXT,
  accounting_systemid TEXT,
  name TEXT,
  default_currency_code TEXT,
  timezone TEXT,
  country TEXT,
  address_street TEXT,
  address_city TEXT,
  address_province TEXT,
  address_postal_code TEXT,
  address_country TEXT,
  phone_number TEXT,
  business_type TEXT,
  date_format TEXT,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS business_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_source_id TEXT UNIQUE,
  company_name TEXT,
  owner_name TEXT,
  email TEXT,
  phone TEXT,
  street TEXT,
  street2 TEXT,
  city TEXT,
  province TEXT,
  postal_code TEXT,
  country TEXT,
  fiscal_year_end TEXT,
  base_currency TEXT,
  tax_name TEXT,
  tax_number TEXT,
  default_tax_rate TEXT,
  theme_template TEXT,
  theme_primary_color TEXT,
  theme_font_name TEXT,
  logo_file_source_id TEXT,
  default_terms TEXT,
  default_notes TEXT,
  invoice_email_subject TEXT,
  invoice_email_body TEXT,
  estimate_email_subject TEXT,
  estimate_email_body TEXT,
  reminder_email_subject TEXT,
  reminder_email_body TEXT,
  enable_late_reminders INTEGER,
  enable_late_fees INTEGER,
  late_fee_percent TEXT,
  late_fee_days INTEGER,
  stripe_enabled INTEGER,
  stripe_account_id TEXT,
  paypal_enabled INTEGER,
  ach_enabled INTEGER,
  advanced_accounting_enabled INTEGER,
  smtp_host TEXT,
  smtp_port INTEGER,
  smtp_user TEXT,
  smtp_from TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  business_source_id TEXT,
  account_id TEXT,
  role TEXT,
  name TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  identity_uuid TEXT,
  first_name TEXT,
  last_name TEXT,
  email TEXT,
  language TEXT,
  timezone TEXT,
  setup_complete INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_source_id TEXT NOT NULL,
  business_source_id TEXT NOT NULL,
  account_source_id TEXT,
  role TEXT,
  active INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  organization TEXT,
  first_name TEXT,
  last_name TEXT,
  email TEXT,
  phone TEXT,
  p_street TEXT,
  p_street2 TEXT,
  p_city TEXT,
  p_province TEXT,
  p_code TEXT,
  p_country TEXT,
  s_street TEXT,
  s_street2 TEXT,
  s_city TEXT,
  s_province TEXT,
  s_code TEXT,
  s_country TEXT,
  bus_phone TEXT,
  mob_phone TEXT,
  home_phone TEXT,
  fax TEXT,
  vat_name TEXT,
  vat_number TEXT,
  note TEXT,
  language TEXT,
  allow_late_fees INTEGER,
  allow_late_notifications INTEGER,
  outstanding_balance_json TEXT,
  overdue_balance_json TEXT,
  credit_balance_json TEXT,
  draft_balance_json TEXT,
  grand_total_balance_json TEXT,
  late_fee_json TEXT,
  late_reminders_json TEXT,
  last_activity TEXT,
  signup_date TEXT,
  currency_code TEXT,
  visibility_state INTEGER,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS client_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_source_id TEXT NOT NULL,
  source_id TEXT,
  first_name TEXT,
  last_name TEXT,
  email TEXT,
  phone TEXT,
  mobile_phone TEXT,
  is_primary INTEGER,
  raw_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS client_contacts_client_source_unique ON client_contacts(client_source_id, source_id);

CREATE TABLE IF NOT EXISTS sent_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT UNIQUE,
  client_source_id TEXT,
  entity_type TEXT,
  entity_source_id TEXT,
  to_email TEXT,
  cc_email TEXT,
  subject TEXT,
  body TEXT,
  status TEXT,
  sent_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  client_source_id TEXT,
  invoice_number TEXT,
  status TEXT,
  display_status TEXT,
  v3_status TEXT,
  payment_status TEXT,
  description TEXT,
  notes TEXT,
  terms TEXT,
  po_number TEXT,
  discount_value TEXT,
  discount_total TEXT,
  deposit_amount TEXT,
  deposit_percentage TEXT,
  deposit_status TEXT,
  currency_code TEXT,
  amount TEXT,
  paid_amount TEXT,
  net_paid_amount TEXT,
  outstanding TEXT,
  create_date TEXT,
  due_date TEXT,
  date_paid TEXT,
  estimate_source_id TEXT,
  sent_id TEXT,
  parent_id TEXT,
  autobill_status TEXT,
  street TEXT,
  street2 TEXT,
  city TEXT,
  province TEXT,
  code TEXT,
  country TEXT,
  organization TEXT,
  first_name TEXT,
  last_name TEXT,
  vat_name TEXT,
  vat_number TEXT,
  presentation_json TEXT,
  late_fee_json TEXT,
  late_reminders_json TEXT,
  contacts_json TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoice_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_source_id TEXT NOT NULL,
  source_id TEXT,
  position INTEGER,
  line_type TEXT,
  name TEXT,
  description TEXT,
  quantity TEXT,
  unit_cost_amount TEXT,
  unit_cost_currency_code TEXT,
  amount TEXT,
  currency_code TEXT,
  tax_name_1 TEXT,
  tax_rate_1 TEXT,
  tax_amount_1 TEXT,
  tax_name_2 TEXT,
  tax_rate_2 TEXT,
  tax_amount_2 TEXT,
  compounded_tax INTEGER,
  modern_time_entries_json TEXT,
  expense_source_id TEXT,
  item_source_id TEXT,
  task_source_id TEXT,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoice_payment_options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_source_id TEXT NOT NULL,
  gateway TEXT,
  gateway_name TEXT,
  enabled INTEGER,
  has_credit_card INTEGER,
  has_ach_transfer INTEGER,
  has_paypal_smart_checkout INTEGER,
  has_bacs_debit INTEGER,
  has_sepa_debit INTEGER,
  acss_debit INTEGER,
  stripe_account_id TEXT,
  entity_id TEXT,
  entity_type TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS estimates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  client_source_id TEXT,
  estimate_number TEXT,
  status TEXT,
  ui_status TEXT,
  display_status TEXT,
  v3_status TEXT,
  description TEXT,
  notes TEXT,
  terms TEXT,
  po_number TEXT,
  discount_value TEXT,
  discount_total TEXT,
  accepted INTEGER,
  invoiced INTEGER,
  invoice_ids_json TEXT,
  is_proposal INTEGER,
  proposal_sections_json TEXT,
  currency_code TEXT,
  amount TEXT,
  create_date TEXT,
  street TEXT,
  street2 TEXT,
  city TEXT,
  province TEXT,
  code TEXT,
  country TEXT,
  organization TEXT,
  first_name TEXT,
  last_name TEXT,
  vat_name TEXT,
  vat_number TEXT,
  presentation_json TEXT,
  contacts_json TEXT,
  audit_logs_json TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS estimate_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  estimate_source_id TEXT NOT NULL,
  source_id TEXT,
  position INTEGER,
  line_type TEXT,
  name TEXT,
  description TEXT,
  quantity TEXT,
  unit_cost_amount TEXT,
  unit_cost_currency_code TEXT,
  amount TEXT,
  currency_code TEXT,
  tax_name_1 TEXT,
  tax_rate_1 TEXT,
  tax_amount_1 TEXT,
  tax_name_2 TEXT,
  tax_rate_2 TEXT,
  tax_amount_2 TEXT,
  compounded_tax INTEGER,
  item_source_id TEXT,
  task_source_id TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  invoice_source_id TEXT,
  client_source_id TEXT,
  type TEXT,
  gateway TEXT,
  note TEXT,
  credit_note_source_id TEXT,
  from_credit INTEGER,
  order_id TEXT,
  transaction_id TEXT,
  bulk_payment_id TEXT,
  overpayment_id TEXT,
  send_client_notification INTEGER,
  order_json TEXT,
  currency_code TEXT,
  amount TEXT,
  date TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS online_payment_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  payment_source_id TEXT,
  invoice_source_id TEXT,
  client_source_id TEXT,
  gateway TEXT,
  charge_id TEXT,
  transaction_date TEXT,
  status TEXT,
  amount TEXT,
  fee_amount TEXT,
  net_amount TEXT,
  currency_code TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  name TEXT,
  description TEXT,
  amount TEXT,
  currency_code TEXT,
  tax_source_id TEXT,
  active INTEGER,
  url_slug TEXT,
  payments_count INTEGER,
  total_collected TEXT,
  created_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS other_incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  category_name TEXT,
  payment_type TEXT,
  source_name TEXT,
  date TEXT,
  amount TEXT,
  currency_code TEXT,
  note TEXT,
  taxes_json TEXT,
  visibility_state INTEGER,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  accounting_systemid TEXT,
  account_source_id TEXT,
  account_name TEXT,
  client_source_id TEXT,
  project_source_id TEXT,
  category_source_id TEXT,
  invoice_source_id TEXT,
  staff_source_id TEXT,
  profile_source_id TEXT,
  transaction_source_id TEXT,
  external_invoice_source_id TEXT,
  external_system_id TEXT,
  external_account_source_id TEXT,
  converse_project_source_id TEXT,
  modern_project_source_id TEXT,
  background_job_source_id TEXT,
  vendor TEXT,
  notes TEXT,
  currency_code TEXT,
  amount TEXT,
  date TEXT,
  bank_name TEXT,
  status INTEGER,
  markup_percent TEXT,
  compounded_tax INTEGER,
  from_bulk_import INTEGER,
  billable INTEGER,
  bill_matches_json TEXT,
  potential_bill_payment INTEGER,
  version INTEGER,
  has_receipt INTEGER,
  include_receipt INTEGER,
  is_cogs INTEGER,
  is_duplicate INTEGER,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expense_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  category TEXT,
  parent_source_id TEXT,
  created_at TEXT,
  updated_at TEXT,
  is_cogs INTEGER,
  is_editable INTEGER,
  transaction_posted INTEGER,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expense_taxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  expense_source_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  tax_name TEXT,
  tax_percent TEXT,
  tax_amount TEXT,
  currency_code TEXT
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT UNIQUE,
  original_filename TEXT,
  local_path TEXT,
  media_type TEXT,
  byte_length INTEGER,
  sha256 TEXT,
  storage_status TEXT NOT NULL,
  source_jwt TEXT,
  source_bucket TEXT,
  source_key TEXT,
  source_filename TEXT,
  downloaded_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS expense_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  expense_source_id TEXT NOT NULL,
  file_source_id TEXT,
  media_type TEXT,
  jwt TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS file_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_source_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_source_id TEXT NOT NULL,
  relation TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  name TEXT,
  description TEXT,
  sku TEXT,
  inventory TEXT,
  quantity TEXT,
  unit_cost_amount TEXT,
  unit_cost_currency_code TEXT,
  tax_1_source_id TEXT,
  tax_2_source_id TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS taxes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  accounting_systemid TEXT,
  name TEXT,
  number TEXT,
  amount TEXT,
  compound INTEGER,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  business_source_id TEXT,
  client_source_id TEXT,
  title TEXT,
  description TEXT,
  project_type TEXT,
  billing_method TEXT,
  fixed_price_amount TEXT,
  rate_amount TEXT,
  flat_rate TEXT,
  budget TEXT,
  due_date TEXT,
  internal INTEGER,
  project_manager_id TEXT,
  billed_amount TEXT,
  billed_status TEXT,
  retainer_id TEXT,
  group_id TEXT,
  complete INTEGER,
  active INTEGER,
  logged_duration INTEGER,
  services_json TEXT,
  created_at TEXT,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_source_id TEXT NOT NULL,
  service_source_id TEXT NOT NULL,
  name TEXT,
  billable INTEGER,
  vis_state INTEGER,
  raw_json TEXT
);

CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  business_source_id TEXT,
  name TEXT,
  billable INTEGER,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS service_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_source_id TEXT NOT NULL,
  amount TEXT,
  currency_code TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  name TEXT,
  description TEXT,
  billable INTEGER,
  rate_amount TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS time_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  business_source_id TEXT,
  identity_source_id TEXT,
  client_source_id TEXT,
  project_source_id TEXT,
  service_source_id TEXT,
  task_source_id TEXT,
  invoice_source_id TEXT,
  started_at TEXT,
  local_started_at TEXT,
  created_at TEXT,
  duration INTEGER,
  note TEXT,
  billable INTEGER,
  billed INTEGER,
  is_logged INTEGER,
  active_timer INTEGER,
  pending_client TEXT,
  pending_project TEXT,
  pending_task TEXT,
  retainer_id TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bill_vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  name TEXT,
  email TEXT,
  phone TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  vendor_source_id TEXT,
  bill_number TEXT,
  issue_date TEXT,
  due_date TEXT,
  amount TEXT,
  paid_amount TEXT,
  outstanding_amount TEXT,
  currency_code TEXT,
  status TEXT,
  notes TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bill_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bill_source_id TEXT NOT NULL,
  source_id TEXT,
  description TEXT,
  amount TEXT,
  currency_code TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bill_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  bill_source_id TEXT,
  vendor_source_id TEXT,
  amount TEXT,
  currency_code TEXT,
  date TEXT,
  type TEXT,
  note TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  client_source_id TEXT,
  credit_number TEXT,
  credit_type TEXT,
  description TEXT,
  notes TEXT,
  terms TEXT,
  amount TEXT,
  paid_amount TEXT,
  remaining_amount TEXT,
  currency_code TEXT,
  date TEXT,
  status TEXT,
  display_status TEXT,
  v3_status TEXT,
  last_order_status TEXT,
  ext_archive INTEGER,
  lines_json TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_note_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credit_note_source_id TEXT NOT NULL,
  source_id TEXT,
  name TEXT,
  description TEXT,
  quantity TEXT,
  unit_cost_amount TEXT,
  amount TEXT,
  currency_code TEXT,
  tax_name_1 TEXT,
  tax_amount_1 TEXT,
  tax_name_2 TEXT,
  tax_amount_2 TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_entry_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  account_number TEXT,
  name TEXT,
  account_name TEXT,
  account_type TEXT,
  balance TEXT,
  currency_code TEXT,
  custom INTEGER,
  created_at TEXT,
  sub_accounts_json TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_entry_sub_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  parent_account_source_id TEXT,
  sub_account_number TEXT,
  name TEXT,
  account_type TEXT,
  balance TEXT,
  currency_code TEXT,
  custom INTEGER,
  transaction_posted INTEGER,
  created_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_entry_details (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  detail_id TEXT,
  entry_id TEXT,
  account_source_id TEXT,
  account_name TEXT,
  account_number TEXT,
  account_type TEXT,
  sub_account_source_id TEXT,
  sub_account_name TEXT,
  sub_account_number TEXT,
  user_entered_date TEXT,
  name TEXT,
  description TEXT,
  detail_type TEXT,
  debit_amount TEXT,
  credit_amount TEXT,
  balance TEXT,
  currency_code TEXT,
  client_source_id TEXT,
  invoice_source_id TEXT,
  payment_source_id TEXT,
  expense_source_id TEXT,
  credit_note_source_id TEXT,
  entry_json TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS manual_journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  name TEXT,
  description TEXT,
  user_entered_date TEXT,
  currency_code TEXT,
  total_debit TEXT,
  total_credit TEXT,
  lines_json TEXT,
  created_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  report_type TEXT NOT NULL,
  started_at TEXT,
  filters_json TEXT NOT NULL,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_run_source_id TEXT NOT NULL,
  row_path TEXT,
  label TEXT,
  amount TEXT,
  currency_code TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recurring_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  client_source_id TEXT,
  profile_number TEXT,
  status TEXT,
  create_date TEXT,
  next_date TEXT,
  frequency TEXT,
  occurrences INTEGER,
  total_occurrences INTEGER,
  send_email INTEGER,
  include_pdf INTEGER,
  auto_bill INTEGER,
  description TEXT,
  notes TEXT,
  terms TEXT,
  po_number TEXT,
  discount_value TEXT,
  discount_total TEXT,
  amount TEXT,
  currency_code TEXT,
  presentation_json TEXT,
  lines_json TEXT,
  visibility_state INTEGER,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retainers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  client_source_id TEXT,
  title TEXT,
  status TEXT,
  frequency TEXT,
  start_date TEXT,
  next_issue_date TEXT,
  hours_budget TEXT,
  rate_amount TEXT,
  amount TEXT,
  currency_code TEXT,
  description TEXT,
  notes TEXT,
  terms TEXT,
  visibility_state INTEGER,
  updated_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  institution_name TEXT,
  account_name TEXT,
  account_mask TEXT,
  account_type TEXT,
  currency_code TEXT,
  balance TEXT,
  status TEXT,
  last_synced_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL UNIQUE,
  bank_connection_source_id TEXT,
  date TEXT,
  description TEXT,
  merchant TEXT,
  amount TEXT,
  currency_code TEXT,
  status TEXT,
  matched_expense_source_id TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS generic_resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT,
  status TEXT,
  amount TEXT,
  currency_code TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS generic_resources_endpoint_source_unique ON generic_resources(endpoint_id, source_id);
CREATE INDEX IF NOT EXISTS generic_resources_endpoint_idx ON generic_resources(endpoint_id);

CREATE TABLE IF NOT EXISTS business_resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_number TEXT,
  title TEXT,
  client_source_id TEXT,
  project_source_id TEXT,
  invoice_source_id TEXT,
  parent_source_id TEXT,
  status TEXT,
  type TEXT,
  currency_code TEXT,
  amount TEXT,
  balance TEXT,
  start_date TEXT,
  end_date TEXT,
  issue_date TEXT,
  due_date TEXT,
  updated_at TEXT,
  visibility_state INTEGER,
  raw_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS business_resources_endpoint_source_unique ON business_resources(endpoint_id, source_id);
CREATE INDEX IF NOT EXISTS business_resources_endpoint_idx ON business_resources(endpoint_id);
CREATE INDEX IF NOT EXISTS business_resources_client_idx ON business_resources(client_source_id);
CREATE INDEX IF NOT EXISTS business_resources_project_idx ON business_resources(project_source_id);
CREATE INDEX IF NOT EXISTS business_resources_invoice_idx ON business_resources(invoice_source_id);

CREATE TABLE IF NOT EXISTS app_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL
);
`;
