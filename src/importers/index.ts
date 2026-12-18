import { importExpense, importExpenseCategory, importExpenseProfile } from "./expenses";
import { booleanToInteger, isRecord, money, numberOrNull, sourceId, stringOrNull } from "./context";
import type { ImportContext, JsonRecord } from "./context";
import { normalizeDocumentLanguage } from "../shared/document-i18n";
import { spreadDiscountMinor } from "../shared/document-math";
import { IMPORT_ADJUSTMENT_KEY } from "../shared/late-payments";
import {
  currencyDecimals,
  formatMinor,
  lineTaxesMinor,
  parseMinor,
  percentOfMinor,
  subtractMoney,
} from "../shared/money";
import {
  isOverpaymentCreditType,
  OVERPAYMENT_CREDIT_TYPE,
  OVERPAYMENT_INVOICE_KEY,
} from "../shared/credits";

type ImportedLineTax = { baseMinor: number; t1: number; t2: number };

/**
 * Reconciles the line taxes worked out from the rates with the invoice's own total (FreshBooks gives
 * the rates and the gross, not the tax dollars), in minor units. #174:
 *
 *  - the lines and their per-line taxes add up to the total: nothing to do;
 *  - an unambiguous invoice (every line taxed by the same single tax at the same rate) whose total
 *    is the lines plus the tax worked out on their combined base (GST rounded once on the invoice,
 *    which CRA allows like per-line rounding): the source's net, gross and tax are all kept, and
 *    that tax is spread over the lines in proportion to their bases (largest remainder);
 *  - otherwise (mixed rates, two taxes, untaxed lines, or a difference no rounding explains) the
 *    taxes stay as the rates give them and the difference is returned, so the importer records it
 *    as its own line rather than hiding it in sales or tax.
 */
function reconcileImportedTaxes(
  lines: JsonRecord[],
  taxes: ImportedLineTax[],
  grossMinor: number | null,
): { taxes: ImportedLineTax[]; differenceMinor: number } {
  if (grossMinor === null || taxes.length === 0) return { taxes, differenceMinor: 0 };
  const netMinor = taxes.reduce((s, t) => s + t.baseMinor, 0);
  const taxMinor = taxes.reduce((s, t) => s + t.t1 + t.t2, 0);
  const differenceMinor = grossMinor - netMinor - taxMinor;
  if (differenceMinor === 0) return { taxes, differenceMinor: 0 };

  const rate = (v: unknown) => Number(stringOrNull(v) ?? 0) || 0;
  const name = (v: unknown) => (stringOrNull(v) ?? "").trim().toLowerCase();
  const rate1 = rate(lines[0].taxAmount1);
  const singleRate =
    rate1 > 0 &&
    name(lines[0].taxName1) !== "" &&
    lines.every(
      (l) =>
        rate(l.taxAmount1) === rate1 &&
        name(l.taxName1) === name(lines[0].taxName1) &&
        rate(l.taxAmount2) === 0,
    ) &&
    taxes.every((t) => t.baseMinor > 0);
  const sourceTaxMinor = grossMinor - netMinor;
  if (singleRate && sourceTaxMinor > 0 && sourceTaxMinor === percentOfMinor(netMinor, rate1)) {
    const shares = spreadDiscountMinor(
      taxes.map((t) => t.baseMinor),
      sourceTaxMinor,
    );
    return {
      taxes: taxes.map((t, i) => ({ ...t, t1: shares[i], t2: 0 })),
      differenceMinor: 0,
    };
  }
  return { taxes, differenceMinor };
}

/**
 * Line tax amounts in exact minor units. FreshBooks line items only carry the tax
 * *rates* (confusingly named taxAmount1/taxAmount2), so the amounts are derived
 * from the line amount, rounding once per tax and compounding on the rounded
 * first tax exactly like FreshBooks does.
 */
function importedLineTaxes(line: JsonRecord, decimals: number, discountMinor = 0): ImportedLineTax {
  const baseMinor = parseMinor(money(line.amount).amount, decimals) - discountMinor;
  const { tax1, tax2 } = lineTaxesMinor(
    baseMinor,
    stringOrNull(line.taxAmount1),
    stringOrNull(line.taxAmount2),
    Boolean(line.compounded_tax),
  );
  return { baseMinor, t1: tax1, t2: tax2 };
}

/**
 * Each line's share of a document's invoice-level discount, in minor units. FreshBooks charges tax
 * on the discounted amounts (a $100 line with a 10% discount and 5% tax carries $4.50 of tax), so
 * the line taxes are worked out on line amount − share. The discount is FreshBooks' own
 * discount_total when given, else discount_value percent of the subtotal; it is spread like
 * Freshbos spreads its own discounts (src/shared/document-math.ts).
 */
function importedLineDiscounts(raw: JsonRecord, lines: unknown[]): number[] {
  const decimals = currencyDecimals(money(raw.amount).code);
  const lineMinor = lines.map((line) =>
    isRecord(line) ? parseMinor(money(line.amount).amount, decimals) : 0,
  );
  const subtotalMinor = lineMinor.reduce((a, b) => a + Math.max(0, b), 0);
  const totalMinor = Math.abs(parseMinor(money(raw.discount_total).amount, decimals));
  const percent = Number(stringOrNull(raw.discount_value) ?? 0);
  const discountMinor = Math.min(
    subtotalMinor,
    totalMinor > 0
      ? totalMinor
      : Number.isFinite(percent) && percent > 0
        ? Math.round((subtotalMinor * percent) / 100)
        : 0,
  );
  return spreadDiscountMinor(
    lineMinor.map((m) => Math.max(0, m)),
    discountMinor,
  );
}

/** Exact `max(0, a - b)` as a fixed-decimal string. */
function remainingMoney(a: string, b: string, currencyCode: string | null): string {
  const decimals = currencyDecimals(currencyCode);
  return formatMinor(Math.max(0, parseMinor(a, decimals) - parseMinor(b, decimals)), decimals);
}

export function importDomainRecord(ctx: ImportContext, endpointId: string, raw: JsonRecord) {
  switch (endpointId) {
    case "users":
      return importUser(ctx, raw);
    case "businessMemberships":
      return importBusinessMembership(ctx, raw, ctx.identity.userSourceId);
    case "clients":
      return importClient(ctx, raw);
    case "invoices":
      return importInvoice(ctx, raw);
    case "invoiceProfiles":
      return importRecurringProfile(ctx, raw);
    case "invoicePaymentOptions":
      return importInvoicePaymentOptions(ctx, raw);
    case "estimates":
      return importEstimate(ctx, raw);
    case "payments":
      return importPayment(ctx, raw);
    case "expenses":
      return importExpense(ctx, raw);
    case "expenseCategories":
      return importExpenseCategory(ctx, raw);
    case "expenseProfiles":
      return importExpenseProfile(ctx, raw);
    case "items":
      return importItem(ctx, raw);
    case "taxes":
      return importTax(ctx, raw);
    case "projects":
      return importProject(ctx, raw);
    case "services":
      return importService(ctx, raw);
    case "serviceRates":
      return importServiceRate(ctx, raw);
    case "tasks":
      return importTask(ctx, raw);
    case "timeEntries":
      return importTimeEntry(ctx, raw);
    case "creditNotes":
      return importCreditNote(ctx, raw);
    // The FreshBooks endpoint is "otherIncomes"; older snapshots used "otherIncome".
    case "otherIncomes":
    case "otherIncome":
      return importOtherIncome(ctx, raw);
    case "billVendors":
      return importBillVendor(ctx, raw);
    case "bills":
      return importBill(ctx, raw);
    case "billPayments":
      return importBillPayment(ctx, raw);
    case "journalEntryAccounts":
      return importJournalEntryAccount(ctx, raw);
    case "journalEntryDetails":
      return importJournalEntryDetail(ctx, raw);
    default:
      if (endpointId.startsWith("report:")) return importReportRun(ctx, endpointId, raw);
      return undefined;
  }
}

export function normalizeInvoiceStatus(raw: JsonRecord): string {
  const v3 = stringOrNull(raw.v3_status)?.toLowerCase();
  const disp = stringOrNull(raw.display_status)?.toLowerCase();
  const pay = stringOrNull(raw.payment_status)?.toLowerCase();
  const numStatus = numberOrNull(raw.status);

  if (
    v3 &&
    [
      "draft",
      "sent",
      "viewed",
      "partial",
      "paid",
      "overdue",
      "declined",
      "auto-paid",
      "retry",
      "failed",
      "disputed",
    ].includes(v3)
  ) {
    return v3 === "auto-paid" ? "paid" : v3;
  }
  if (pay === "paid") return "paid";
  if (pay === "partial") return "partial";
  if (disp === "overdue") return "overdue";
  if (disp === "draft" || numStatus === 1) return "draft";
  if (disp === "viewed" || numStatus === 3) return "viewed";
  if (disp === "sent" || numStatus === 2) return "sent";
  if (numStatus === 4) return "paid";
  return v3 ?? disp ?? pay ?? "draft";
}

export function normalizeEstimateStatus(raw: JsonRecord): string {
  const ui = stringOrNull(raw.ui_status)?.toLowerCase();
  const disp = stringOrNull(raw.display_status)?.toLowerCase();
  const numStatus = numberOrNull(raw.status);

  if (raw.invoiced) return "invoiced";
  if (raw.accepted || numStatus === 4) return "accepted";
  if (ui && ["draft", "sent", "viewed", "accepted", "invoiced", "declined"].includes(ui)) {
    return ui;
  }
  if (disp && ["draft", "sent", "viewed", "accepted", "invoiced", "declined"].includes(disp)) {
    return disp;
  }
  if (numStatus === 3) return "viewed";
  if (numStatus === 2) return "sent";
  if (numStatus === 1) return "draft";
  return ui ?? disp ?? "draft";
}

function importUser(ctx: ImportContext, raw: JsonRecord) {
  const u = isRecord(raw.response) ? raw.response : raw;
  const userSourceId = stringOrNull(u.identity_id ?? u.id ?? raw.id) ?? ctx.identity.userSourceId;
  const profile = isRecord(u.profile) ? u.profile : {};

  // raw_json is merged (json_patch), never replaced: local-only keys that other
  // parts of the app keep on the user row must survive a re-import.
  ctx.sqlite
    .prepare(
      `INSERT INTO users (
        source_id, identity_uuid, first_name, last_name, email, language, timezone,
        setup_complete, raw_json
      ) VALUES (
        @sourceId, @identityUuid, @firstName, @lastName, @email, @language, @timezone,
        @setupComplete, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        identity_uuid = excluded.identity_uuid,
        first_name = COALESCE(users.first_name, excluded.first_name),
        last_name = COALESCE(users.last_name, excluded.last_name),
        email = COALESCE(users.email, excluded.email),
        language = COALESCE(users.language, excluded.language),
        timezone = COALESCE(users.timezone, excluded.timezone),
        setup_complete = excluded.setup_complete,
        raw_json = json_patch(COALESCE(users.raw_json, '{}'), excluded.raw_json)`,
    )
    .run({
      sourceId: userSourceId,
      identityUuid: stringOrNull(u.identity_uuid),
      firstName: stringOrNull(u.first_name ?? u.fname ?? profile.first_name),
      lastName: stringOrNull(u.last_name ?? u.lname ?? profile.last_name),
      email: stringOrNull(u.email),
      language: stringOrNull(u.language),
      timezone: stringOrNull(u.timezone ?? profile.timezone),
      setupComplete: booleanToInteger(u.setup_complete ?? profile.setup_complete),
      rawJson: JSON.stringify(stripCredentialKeys(raw)),
    });

  if (isRecord(u.permissions)) {
    const upsertPerm = ctx.sqlite.prepare(
      `INSERT INTO permissions (account_id, key, value_json)
       SELECT @accountId, @key, @valueJson
       WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE account_id = @accountId AND key = @key)`,
    );
    const updatePerm = ctx.sqlite.prepare(
      "UPDATE permissions SET value_json = @valueJson WHERE account_id = @accountId AND key = @key",
    );
    for (const [accountKey, permGroup] of Object.entries(u.permissions)) {
      if (!isRecord(permGroup)) continue;
      for (const [permKey, permValue] of Object.entries(permGroup)) {
        const params = {
          accountId: accountKey,
          key: permKey,
          valueJson: JSON.stringify(permValue),
        };
        updatePerm.run(params);
        upsertPerm.run(params);
      }
    }
  }

  const memberships = (Array.isArray(u.business_memberships) ? u.business_memberships : []).filter(
    isRecord,
  );
  // Map each FreshBooks accounting account id to the business it belongs to, so
  // roles[] entries are stored against their real business.
  const businessByAccountId = new Map<string, { id: string | null; name: string | null }>();
  for (const bm of memberships) {
    const biz = isRecord(bm.business) ? bm.business : bm;
    const acct = stringOrNull(biz.account_id);
    if (acct)
      businessByAccountId.set(acct, { id: stringOrNull(biz.id), name: stringOrNull(biz.name) });
  }

  if (Array.isArray(u.roles)) {
    const upsertAccount = ctx.sqlite.prepare(
      `INSERT INTO accounts (source_id, business_source_id, account_id, role, name, raw_json)
       VALUES (@sourceId, @businessSourceId, @accountId, @role, @name, @rawJson)
       ON CONFLICT(source_id) DO UPDATE SET
         business_source_id = COALESCE(excluded.business_source_id, accounts.business_source_id),
         account_id = COALESCE(excluded.account_id, accounts.account_id),
         role = COALESCE(excluded.role, accounts.role),
         name = COALESCE(excluded.name, accounts.name),
         raw_json = excluded.raw_json`,
    );
    for (const roleEntry of u.roles) {
      if (!isRecord(roleEntry)) continue;
      const acctSourceId = stringOrNull(roleEntry.accountid ?? roleEntry.systemid ?? roleEntry.id);
      if (!acctSourceId) continue;
      const owningBusiness = businessByAccountId.get(
        stringOrNull(roleEntry.accountid) ?? acctSourceId,
      );
      upsertAccount.run({
        sourceId: acctSourceId,
        businessSourceId: owningBusiness?.id ?? null,
        accountId: stringOrNull(roleEntry.accountid),
        role: stringOrNull(roleEntry.role),
        name: owningBusiness?.name ?? null,
        rawJson: JSON.stringify(roleEntry),
      });
    }
  }

  for (const bm of memberships) {
    importBusinessMembership(ctx, bm, userSourceId);
  }
}

/** Never copy anything that looks like a credential into the database. */
function stripCredentialKeys(value: JsonRecord): JsonRecord {
  const out: JsonRecord = {};
  for (const [key, child] of Object.entries(value)) {
    if (/password|secret|token|salt/i.test(key)) continue;
    out[key] = isRecord(child) ? stripCredentialKeys(child) : child;
  }
  return out;
}

function importBusinessMembership(
  ctx: ImportContext,
  raw: JsonRecord,
  userSourceId = ctx.identity.userSourceId,
) {
  const biz = isRecord(raw.business) ? raw.business : {};
  const addr = isRecord(biz.address) ? biz.address : {};
  const phoneObj = isRecord(biz.phone_number) ? biz.phone_number : {};
  const businessSourceId = stringOrNull(biz.id);
  if (!businessSourceId) return;
  const isImportedBusiness = businessSourceId === ctx.identity.businessSourceId;
  const accountSourceId =
    stringOrNull(biz.account_id) ?? (isImportedBusiness ? ctx.identity.accountSourceId : null);

  ctx.sqlite
    .prepare(
      `INSERT INTO businesses (
        source_id, business_uuid, account_id, accounting_systemid, name,
        default_currency_code, timezone, country, address_street, address_city,
        address_province, address_postal_code, address_country, phone_number,
        business_type, date_format, updated_at, raw_json
      ) VALUES (
        @sourceId, @businessUuid, @accountId, @accountingSystemId, @name,
        @defaultCurrencyCode, @timezone, @country, @addressStreet, @addressCity,
        @addressProvince, @addressPostalCode, @addressCountry, @phoneNumber,
        @businessType, @dateFormat, @updatedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        business_uuid = excluded.business_uuid,
        account_id = excluded.account_id,
        accounting_systemid = excluded.accounting_systemid,
        name = excluded.name,
        default_currency_code = COALESCE(excluded.default_currency_code, businesses.default_currency_code),
        timezone = COALESCE(excluded.timezone, businesses.timezone),
        country = COALESCE(excluded.country, businesses.country),
        address_street = excluded.address_street,
        address_city = excluded.address_city,
        address_province = excluded.address_province,
        address_postal_code = excluded.address_postal_code,
        address_country = excluded.address_country,
        phone_number = excluded.phone_number,
        business_type = excluded.business_type,
        date_format = excluded.date_format,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: businessSourceId,
      businessUuid: stringOrNull(biz.business_uuid),
      accountId: accountSourceId,
      accountingSystemId: accountSourceId,
      name: stringOrNull(biz.name),
      defaultCurrencyCode:
        stringOrNull(biz.base_currency_code ?? biz.currency_code) ??
        (isImportedBusiness ? ctx.identity.baseCurrency : null),
      timezone: stringOrNull(biz.timezone) ?? (isImportedBusiness ? ctx.identity.timezone : null),
      country: stringOrNull(addr.country),
      addressStreet: stringOrNull(addr.street),
      addressCity: stringOrNull(addr.city),
      addressProvince: stringOrNull(addr.province),
      addressPostalCode: stringOrNull(addr.postal_code),
      addressCountry: stringOrNull(addr.country),
      phoneNumber: stringOrNull(
        phoneObj.phone_number ?? (isRecord(biz.phone_number) ? null : biz.phone_number),
      ),
      businessType: stringOrNull(biz.business_type),
      dateFormat: stringOrNull(biz.date_format),
      updatedAt: ctx.importedAt,
      rawJson: JSON.stringify(biz),
    });

  if (accountSourceId) {
    ctx.sqlite
      .prepare(
        `INSERT INTO accounts (source_id, business_source_id, account_id, role, name, raw_json)
         VALUES (@sourceId, @businessSourceId, @accountId, @role, @name, @rawJson)
         ON CONFLICT(source_id) DO UPDATE SET
           business_source_id = excluded.business_source_id,
           account_id = excluded.account_id,
           role = excluded.role,
           name = excluded.name,
           raw_json = excluded.raw_json`,
      )
      .run({
        sourceId: accountSourceId,
        businessSourceId,
        accountId: accountSourceId,
        role: stringOrNull(raw.role),
        name: stringOrNull(biz.name),
        rawJson: JSON.stringify(biz),
      });
  }

  // FreshBooks "business_clients" are client-portal accounts, not accounts this
  // user owns. They are namespaced so they can never collide with real account ids.
  if (Array.isArray(biz.business_clients)) {
    const upsertClientAccount = ctx.sqlite.prepare(
      `INSERT INTO accounts (source_id, business_source_id, account_id, role, name, raw_json)
       VALUES (@sourceId, @businessSourceId, @accountId, @role, @name, @rawJson)
       ON CONFLICT(source_id) DO UPDATE SET
         business_source_id = excluded.business_source_id,
         account_id = excluded.account_id,
         name = excluded.name,
         raw_json = excluded.raw_json`,
    );
    for (const bc of biz.business_clients) {
      if (!isRecord(bc)) continue;
      const clientAccountSourceId = stringOrNull(bc.account_id ?? bc.id);
      if (!clientAccountSourceId) continue;
      upsertClientAccount.run({
        sourceId: `business-client:${businessSourceId}:${clientAccountSourceId}`,
        businessSourceId: stringOrNull(bc.business_id) ?? businessSourceId,
        accountId: stringOrNull(bc.account_id),
        role: "client",
        name: stringOrNull(bc.account_business_name),
        rawJson: JSON.stringify(bc),
      });
    }
  }

  const existing = ctx.sqlite
    .prepare(
      "SELECT id FROM memberships WHERE user_source_id = ? AND business_source_id = ? LIMIT 1",
    )
    .get(userSourceId, businessSourceId) as { id: number } | undefined;
  const params = [
    accountSourceId,
    stringOrNull(raw.role),
    booleanToInteger(raw.active ?? true),
    JSON.stringify(raw),
  ] as const;
  if (existing) {
    ctx.sqlite
      .prepare(
        "UPDATE memberships SET account_source_id = ?, role = ?, active = ?, raw_json = ? WHERE id = ?",
      )
      .run(...params, existing.id);
  } else {
    ctx.sqlite
      .prepare(
        `INSERT INTO memberships (
          user_source_id, business_source_id, account_source_id, role, active, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(userSourceId, businessSourceId, ...params);
  }
}

function importClient(ctx: ImportContext, raw: JsonRecord) {
  const clientSourceId = sourceId(raw);

  ctx.sqlite
    .prepare(
      `INSERT INTO clients (
        source_id, organization, first_name, last_name, email, phone,
        p_street, p_street2, p_city, p_province, p_code, p_country,
        s_street, s_street2, s_city, s_province, s_code, s_country,
        bus_phone, mob_phone, home_phone, fax, vat_name, vat_number,
        note, language, allow_late_fees, allow_late_notifications,
        outstanding_balance_json, overdue_balance_json, credit_balance_json,
        draft_balance_json, grand_total_balance_json, late_fee_json,
        late_reminders_json, last_activity, signup_date, currency_code,
        visibility_state, updated_at, raw_json
      ) VALUES (
        @sourceId, @organization, @firstName, @lastName, @email, @phone,
        @pStreet, @pStreet2, @pCity, @pProvince, @pCode, @pCountry,
        @sStreet, @sStreet2, @sCity, @sProvince, @sCode, @sCountry,
        @busPhone, @mobPhone, @homePhone, @fax, @vatName, @vatNumber,
        @note, @language, @allowLateFees, @allowLateNotifications,
        @outstandingBalanceJson, @overdueBalanceJson, @creditBalanceJson,
        @draftBalanceJson, @grandTotalBalanceJson, @lateFeeJson,
        @lateRemindersJson, @lastActivity, @signupDate, @currencyCode,
        @visibilityState, @updatedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        organization = excluded.organization,
        first_name = excluded.first_name,
        last_name = excluded.last_name,
        email = excluded.email,
        phone = excluded.phone,
        p_street = excluded.p_street,
        p_street2 = excluded.p_street2,
        p_city = excluded.p_city,
        p_province = excluded.p_province,
        p_code = excluded.p_code,
        p_country = excluded.p_country,
        s_street = excluded.s_street,
        s_street2 = excluded.s_street2,
        s_city = excluded.s_city,
        s_province = excluded.s_province,
        s_code = excluded.s_code,
        s_country = excluded.s_country,
        bus_phone = excluded.bus_phone,
        mob_phone = excluded.mob_phone,
        home_phone = excluded.home_phone,
        fax = excluded.fax,
        vat_name = excluded.vat_name,
        vat_number = excluded.vat_number,
        note = excluded.note,
        language = excluded.language,
        allow_late_fees = excluded.allow_late_fees,
        allow_late_notifications = excluded.allow_late_notifications,
        outstanding_balance_json = excluded.outstanding_balance_json,
        overdue_balance_json = excluded.overdue_balance_json,
        credit_balance_json = excluded.credit_balance_json,
        draft_balance_json = excluded.draft_balance_json,
        grand_total_balance_json = excluded.grand_total_balance_json,
        late_fee_json = excluded.late_fee_json,
        late_reminders_json = excluded.late_reminders_json,
        last_activity = excluded.last_activity,
        signup_date = excluded.signup_date,
        currency_code = excluded.currency_code,
        visibility_state = excluded.visibility_state,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: clientSourceId,
      organization: stringOrNull(raw.organization),
      firstName: stringOrNull(raw.fname),
      lastName: stringOrNull(raw.lname),
      email: stringOrNull(raw.email),
      phone: stringOrNull(raw.bus_phone ?? raw.mob_phone ?? raw.home_phone),
      pStreet: stringOrNull(raw.p_street),
      pStreet2: stringOrNull(raw.p_street2),
      pCity: stringOrNull(raw.p_city),
      pProvince: stringOrNull(raw.p_province),
      pCode: stringOrNull(raw.p_code),
      pCountry: stringOrNull(raw.p_country),
      sStreet: stringOrNull(raw.s_street),
      sStreet2: stringOrNull(raw.s_street2),
      sCity: stringOrNull(raw.s_city),
      sProvince: stringOrNull(raw.s_province),
      sCode: stringOrNull(raw.s_code),
      sCountry: stringOrNull(raw.s_country),
      busPhone: stringOrNull(raw.bus_phone),
      mobPhone: stringOrNull(raw.mob_phone),
      homePhone: stringOrNull(raw.home_phone),
      fax: stringOrNull(raw.fax),
      vatName: stringOrNull(raw.vat_name),
      vatNumber: stringOrNull(raw.vat_number),
      note: stringOrNull(raw.note),
      // FreshBooks sends a language code ("fr", "es-419", "pt-BR"...): keep it as a document language.
      language: normalizeDocumentLanguage(raw.language) ?? stringOrNull(raw.language),
      allowLateFees: booleanToInteger(raw.allow_late_fees),
      allowLateNotifications: booleanToInteger(raw.allow_late_notifications),
      outstandingBalanceJson: JSON.stringify(raw.outstanding_balance ?? []),
      overdueBalanceJson: JSON.stringify(raw.overdue_balance ?? []),
      creditBalanceJson: JSON.stringify(raw.credit_balance ?? []),
      draftBalanceJson: JSON.stringify(raw.draft_balance ?? []),
      grandTotalBalanceJson: JSON.stringify(raw.grand_total_balance ?? []),
      lateFeeJson: JSON.stringify(raw.late_fee ?? null),
      lateRemindersJson: JSON.stringify(raw.late_reminders ?? []),
      lastActivity: stringOrNull(raw.last_activity),
      signupDate: stringOrNull(raw.signup_date),
      currencyCode: stringOrNull(raw.currency_code),
      visibilityState: numberOrNull(raw.vis_state),
      updatedAt: stringOrNull(raw.updated),
      rawJson: JSON.stringify(raw),
    });

  if (raw.fname || raw.lname || raw.email || raw.bus_phone || raw.mob_phone || raw.home_phone) {
    upsertClientContact(ctx, clientSourceId, "primary", {
      contactid: -1,
      fname: raw.fname,
      lname: raw.lname,
      email: raw.email,
      phone: raw.bus_phone ?? raw.home_phone,
      mobile_phone: raw.mob_phone,
      is_primary: 1,
    });
  }
}

function upsertClientContact(
  ctx: ImportContext,
  clientSourceId: string,
  contactSourceId: string,
  rawContact: JsonRecord,
) {
  ctx.sqlite
    .prepare(
      `INSERT INTO client_contacts (
        client_source_id, source_id, first_name, last_name, email, phone, mobile_phone, is_primary, raw_json
      ) VALUES (
        @clientSourceId, @sourceId, @firstName, @lastName, @email, @phone, @mobilePhone, @isPrimary, @rawJson
      )
      ON CONFLICT(client_source_id, source_id) DO UPDATE SET
        first_name = COALESCE(excluded.first_name, client_contacts.first_name),
        last_name = COALESCE(excluded.last_name, client_contacts.last_name),
        email = COALESCE(excluded.email, client_contacts.email),
        phone = COALESCE(excluded.phone, client_contacts.phone),
        mobile_phone = COALESCE(excluded.mobile_phone, client_contacts.mobile_phone),
        is_primary = MAX(excluded.is_primary, client_contacts.is_primary),
        raw_json = excluded.raw_json`,
    )
    .run({
      clientSourceId,
      sourceId: contactSourceId,
      firstName: stringOrNull(rawContact.fname ?? rawContact.first_name),
      lastName: stringOrNull(rawContact.lname ?? rawContact.last_name),
      email: stringOrNull(rawContact.email),
      phone: stringOrNull(rawContact.phone ?? rawContact.bus_phone),
      mobilePhone: stringOrNull(rawContact.mobile_phone ?? rawContact.mob_phone),
      isPrimary: contactSourceId === "primary" ? 1 : (booleanToInteger(rawContact.is_primary) ?? 0),
      rawJson: JSON.stringify(rawContact),
    });
}

function importInvoice(ctx: ImportContext, raw: JsonRecord) {
  const invoiceSourceId = sourceId(raw);
  const amount = money(raw.amount);
  const paid = money(raw.paid);
  const outstanding = money(raw.outstanding);
  const discountTotal = money(raw.discount_total);
  const depositAmount = money(raw.deposit_amount);
  const netPaidAmount = money(raw.net_paid_amount);
  const normalizedStatus = normalizeInvoiceStatus(raw);
  const clientSourceId = stringOrNull(raw.customerid ?? raw.clientid);

  ctx.sqlite
    .prepare(
      `INSERT INTO invoices (
        source_id, client_source_id, invoice_number, status, display_status, v3_status,
        payment_status, description, notes, terms, po_number, discount_value,
        discount_total, deposit_amount, deposit_percentage, deposit_status,
        currency_code, amount, paid_amount, net_paid_amount, outstanding,
        create_date, due_date, date_paid, estimate_source_id, sent_id, parent_id,
        autobill_status, street, street2, city, province, code, country,
        organization, first_name, last_name, vat_name, vat_number,
        presentation_json, late_fee_json, late_reminders_json, contacts_json,
        updated_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @clientSourceId, @invoiceNumber, @status, @displayStatus, @v3Status,
        @paymentStatus, @description, @notes, @terms, @poNumber, @discountValue,
        @discountTotal, @depositAmount, @depositPercentage, @depositStatus,
        @currencyCode, @amount, @paidAmount, @netPaidAmount, @outstanding,
        @createDate, @dueDate, @datePaid, @estimateSourceId, @sentId, @parentId,
        @autobillStatus, @street, @street2, @city, @province, @code, @country,
        @organization, @firstName, @lastName, @vatName, @vatNumber,
        @presentationJson, @lateFeeJson, @lateRemindersJson, @contactsJson,
        @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        client_source_id = excluded.client_source_id,
        invoice_number = excluded.invoice_number,
        status = excluded.status,
        display_status = excluded.display_status,
        v3_status = excluded.v3_status,
        payment_status = excluded.payment_status,
        description = excluded.description,
        notes = excluded.notes,
        terms = excluded.terms,
        po_number = excluded.po_number,
        discount_value = excluded.discount_value,
        discount_total = excluded.discount_total,
        deposit_amount = excluded.deposit_amount,
        deposit_percentage = excluded.deposit_percentage,
        deposit_status = excluded.deposit_status,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        paid_amount = excluded.paid_amount,
        net_paid_amount = excluded.net_paid_amount,
        outstanding = excluded.outstanding,
        create_date = excluded.create_date,
        due_date = excluded.due_date,
        date_paid = excluded.date_paid,
        estimate_source_id = excluded.estimate_source_id,
        sent_id = excluded.sent_id,
        parent_id = excluded.parent_id,
        autobill_status = excluded.autobill_status,
        street = excluded.street,
        street2 = excluded.street2,
        city = excluded.city,
        province = excluded.province,
        code = excluded.code,
        country = excluded.country,
        organization = excluded.organization,
        first_name = excluded.first_name,
        last_name = excluded.last_name,
        vat_name = excluded.vat_name,
        vat_number = excluded.vat_number,
        presentation_json = excluded.presentation_json,
        late_fee_json = excluded.late_fee_json,
        late_reminders_json = excluded.late_reminders_json,
        contacts_json = excluded.contacts_json,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: invoiceSourceId,
      clientSourceId,
      invoiceNumber: stringOrNull(raw.invoice_number ?? raw.number),
      status: normalizedStatus,
      displayStatus: stringOrNull(raw.display_status),
      v3Status: stringOrNull(raw.v3_status) ?? normalizedStatus,
      paymentStatus: stringOrNull(raw.payment_status),
      description: stringOrNull(raw.description),
      notes: stringOrNull(raw.notes),
      terms: stringOrNull(raw.terms),
      poNumber: stringOrNull(raw.po_number),
      discountValue: stringOrNull(raw.discount_value),
      discountTotal: discountTotal.amount,
      depositAmount: depositAmount.amount,
      depositPercentage: stringOrNull(raw.deposit_percentage),
      depositStatus: stringOrNull(raw.deposit_status),
      currencyCode: amount.code ?? stringOrNull(raw.currency_code),
      amount: amount.amount,
      paidAmount: paid.amount,
      netPaidAmount: netPaidAmount.amount,
      outstanding: outstanding.amount,
      createDate: stringOrNull(raw.create_date ?? raw.date),
      dueDate: stringOrNull(raw.due_date),
      datePaid: stringOrNull(raw.date_paid),
      estimateSourceId:
        raw.estimateid && Number(raw.estimateid) !== 0 ? String(raw.estimateid) : null,
      sentId: stringOrNull(raw.sentid),
      parentId: raw.parent && Number(raw.parent) !== 0 ? String(raw.parent) : null,
      autobillStatus: stringOrNull(raw.autobill_status),
      street: stringOrNull(raw.street),
      street2: stringOrNull(raw.street2),
      city: stringOrNull(raw.city),
      province: stringOrNull(raw.province),
      code: stringOrNull(raw.code),
      country: stringOrNull(raw.country),
      organization: stringOrNull(raw.organization),
      firstName: stringOrNull(raw.fname),
      lastName: stringOrNull(raw.lname),
      vatName: stringOrNull(raw.vat_name),
      vatNumber: stringOrNull(raw.vat_number),
      presentationJson: JSON.stringify(raw.presentation ?? null),
      lateFeeJson: JSON.stringify(raw.late_fee ?? null),
      lateRemindersJson: JSON.stringify(raw.late_reminders ?? []),
      contactsJson: JSON.stringify(raw.contacts ?? []),
      updatedAt: stringOrNull(raw.updated),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite.prepare("DELETE FROM invoice_lines WHERE invoice_source_id = ?").run(invoiceSourceId);
  const insertLine = ctx.sqlite.prepare(
    `INSERT INTO invoice_lines (
      invoice_source_id, source_id, position, line_type, name, description,
      quantity, unit_cost_amount, unit_cost_currency_code, amount, currency_code,
      tax_name_1, tax_rate_1, tax_amount_1, tax_name_2, tax_rate_2, tax_amount_2,
      compounded_tax, modern_time_entries_json, expense_source_id, item_source_id,
      task_source_id, updated_at, raw_json
    ) VALUES (
      @invoiceSourceId, @sourceId, @position, @lineType, @name, @description,
      @quantity, @unitCostAmount, @unitCostCurrencyCode, @amount, @currencyCode,
      @taxName1, @taxRate1, @taxAmount1, @taxName2, @taxRate2, @taxAmount2,
      @compoundedTax, @modernTimeEntriesJson, @expenseSourceId, @itemSourceId,
      @taskSourceId, @updatedAt, @rawJson
    )`,
  );

  const lines = (Array.isArray(raw.lines) ? raw.lines : []).filter(isRecord);
  const lineDiscounts = importedLineDiscounts(raw, lines);
  const decimals = currencyDecimals(amount.code);
  const reconciled = reconcileImportedTaxes(
    lines,
    lines.map((line, i) =>
      importedLineTaxes(line, currencyDecimals(money(line.amount).code), lineDiscounts[i]),
    ),
    amount.amount === null ? null : parseMinor(amount.amount, decimals),
  );
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineAmount = money(line.amount);
    const unitCost = money(line.unit_cost);
    const taxRate1 = stringOrNull(line.taxAmount1);
    const taxRate2 = stringOrNull(line.taxAmount2);
    const lineDecimals = currencyDecimals(lineAmount.code);
    const t1 = formatMinor(reconciled.taxes[i].t1, lineDecimals);
    const t2 = formatMinor(reconciled.taxes[i].t2, lineDecimals);

    insertLine.run({
      invoiceSourceId,
      sourceId: stringOrNull(line.lineid),
      position: numberOrNull(line.lineid) ?? i + 1,
      lineType: stringOrNull(line.type),
      name: stringOrNull(line.name),
      description: stringOrNull(line.description),
      quantity: stringOrNull(line.qty),
      unitCostAmount: unitCost.amount,
      unitCostCurrencyCode: unitCost.code ?? lineAmount.code ?? amount.code,
      amount: lineAmount.amount,
      currencyCode: lineAmount.code ?? unitCost.code ?? amount.code,
      taxName1: stringOrNull(line.taxName1),
      taxRate1,
      taxAmount1: t1,
      taxName2: stringOrNull(line.taxName2),
      taxRate2,
      taxAmount2: t2,
      compoundedTax: booleanToInteger(line.compounded_tax),
      modernTimeEntriesJson: JSON.stringify(line.modern_time_entries ?? []),
      expenseSourceId:
        line.expenseid && Number(line.expenseid) !== 0 ? String(line.expenseid) : null,
      itemSourceId: null,
      taskSourceId: line.taskno && Number(line.taskno) !== 0 ? String(line.taskno) : null,
      updatedAt: stringOrNull(line.updated),
      rawJson: JSON.stringify(line),
    });

    if (Array.isArray(line.modern_time_entries)) {
      for (const teId of line.modern_time_entries) {
        const teSourceId = isRecord(teId) ? stringOrNull(teId.id) : stringOrNull(teId);
        if (teSourceId) {
          ctx.sqlite
            .prepare("UPDATE time_entries SET invoice_source_id = ? WHERE source_id = ?")
            .run(invoiceSourceId, teSourceId);
        }
      }
    }
  }

  // A total the lines and their taxes don't explain (#174) is recorded as its own untaxed line, not
  // hidden in sales or tax: the receivable stays the source total, the tax stays what the rates
  // charge, and the line shows on the invoice and in the reports for the owner to review.
  if (reconciled.differenceMinor !== 0) {
    const diff = formatMinor(reconciled.differenceMinor, decimals);
    const taxSlots = reconciled.taxes.reduce(
      (n, t, i) =>
        n + (Number(lines[i].taxAmount1 ?? 0) ? 1 : 0) + (Number(lines[i].taxAmount2 ?? 0) ? 1 : 0),
      0,
    );
    const name =
      Math.abs(reconciled.differenceMinor) <= Math.max(1, taxSlots)
        ? "Rounding difference"
        : "Import difference";
    const description =
      "Added by the import: the source total differs from its lines and taxes by this amount.";
    insertLine.run({
      invoiceSourceId,
      sourceId: null,
      position: lines.length + 1,
      lineType: "0",
      name,
      description,
      quantity: "1",
      unitCostAmount: diff,
      unitCostCurrencyCode: amount.code,
      amount: diff,
      currencyCode: amount.code,
      taxName1: null,
      taxRate1: null,
      taxAmount1: formatMinor(0, decimals),
      taxName2: null,
      taxRate2: null,
      taxAmount2: formatMinor(0, decimals),
      compoundedTax: 0,
      modernTimeEntriesJson: "[]",
      expenseSourceId: null,
      itemSourceId: null,
      taskSourceId: null,
      updatedAt: stringOrNull(raw.updated),
      rawJson: JSON.stringify({
        [IMPORT_ADJUSTMENT_KEY]: true,
        name,
        description,
        qty: "1",
        amount: { amount: diff, code: amount.code },
      }),
    });
  }

  if (clientSourceId && Array.isArray(raw.contacts)) {
    for (const ct of raw.contacts) {
      if (!isRecord(ct)) continue;
      const contactSourceId =
        ct.contactid === -1 || ct.contactid === "-1"
          ? "primary"
          : String(ct.contactid ?? "primary");
      upsertClientContact(ctx, clientSourceId, contactSourceId, ct);
    }
  }
}

function importRecurringProfile(ctx: ImportContext, raw: JsonRecord) {
  const profileSourceId = sourceId(raw);
  const amount = money(raw.amount);
  const discountTotal = money(raw.discount_total);

  ctx.sqlite
    .prepare(
      `INSERT INTO recurring_profiles (
        source_id, client_source_id, profile_number, status, create_date, next_date,
        frequency, occurrences, total_occurrences, send_email, include_pdf, auto_bill,
        description, notes, terms, po_number, discount_value, discount_total,
        amount, currency_code, presentation_json, lines_json, visibility_state,
        updated_at, raw_json
      ) VALUES (
        @sourceId, @clientSourceId, @profileNumber, @status, @createDate, @nextDate,
        @frequency, @occurrences, @totalOccurrences, @sendEmail, @includePdf, @autoBill,
        @description, @notes, @terms, @poNumber, @discountValue, @discountTotal,
        @amount, @currencyCode, @presentationJson, @linesJson, @visibilityState,
        @updatedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        client_source_id = excluded.client_source_id,
        profile_number = excluded.profile_number,
        -- A re-import never changes the status the owner set in Freshbos (e.g. Active after pausing in FreshBooks).
        status = recurring_profiles.status,
        create_date = excluded.create_date,
        -- Once the owner runs the template in Freshbos, Freshbos owns its schedule.
        next_date = CASE WHEN lower(coalesce(recurring_profiles.status, '')) = 'active' THEN recurring_profiles.next_date ELSE excluded.next_date END,
        frequency = excluded.frequency,
        occurrences = excluded.occurrences,
        total_occurrences = excluded.total_occurrences,
        send_email = excluded.send_email,
        include_pdf = excluded.include_pdf,
        auto_bill = excluded.auto_bill,
        description = excluded.description,
        notes = excluded.notes,
        terms = excluded.terms,
        po_number = excluded.po_number,
        discount_value = excluded.discount_value,
        discount_total = excluded.discount_total,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        presentation_json = excluded.presentation_json,
        lines_json = excluded.lines_json,
        visibility_state = excluded.visibility_state,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: profileSourceId,
      clientSourceId: stringOrNull(raw.customerid ?? raw.clientid),
      profileNumber: stringOrNull(raw.profileid ?? raw.id),
      // Running FreshBooks templates import Paused: Freshbos issues (and emails) invoices on its own
      // schedule, so a template only starts here when the owner turns it on, after stopping it in
      // FreshBooks. Otherwise both apps would bill the client.
      status: booleanToInteger(raw.disable) === 1 ? "disabled" : "paused",
      createDate: stringOrNull(raw.create_date),
      // Never fall back to create_date: an old profile would look overdue and could be billed at
      // once. FreshBooks only returns next_issue_date for running profiles, and only when the list
      // request asks for it (include[]=next_issue_date); paused profiles import blank.
      nextDate: stringOrNull(raw.next_issue_date ?? raw.next_generation_date),
      frequency: stringOrNull(raw.frequency),
      occurrences: numberOrNull(raw.occurrences_to_date),
      totalOccurrences: numberOrNull(raw.number_of_invoices),
      sendEmail: booleanToInteger(raw.send_email),
      includePdf: booleanToInteger(raw.include_pdf ?? true),
      autoBill: booleanToInteger(raw.auto_bill),
      description: stringOrNull(raw.description),
      notes: stringOrNull(raw.notes),
      terms: stringOrNull(raw.terms),
      poNumber: stringOrNull(raw.po_number),
      discountValue: stringOrNull(raw.discount_value),
      discountTotal: discountTotal.amount,
      amount: amount.amount,
      currencyCode: amount.code ?? stringOrNull(raw.currency_code),
      presentationJson: JSON.stringify(raw.presentation ?? null),
      linesJson: JSON.stringify(raw.lines ?? []),
      visibilityState: numberOrNull(raw.vis_state),
      updatedAt: stringOrNull(raw.updated),
      rawJson: JSON.stringify(raw),
    });
}

function importInvoicePaymentOptions(ctx: ImportContext, raw: JsonRecord) {
  const resp = isRecord(raw.response) ? raw.response : raw;
  const po = isRecord(resp.payment_options) ? resp.payment_options : resp;
  const gatewayInfo = isRecord(po.gateway_info) ? po.gateway_info : {};
  const parentSourceId = stringOrNull(raw.parentSourceId ?? po.entity_id);
  if (!parentSourceId) return;

  const gatewayName = stringOrNull(po.gateway_name ?? gatewayInfo.gateway_name ?? raw.gateway);
  const enabled =
    gatewayName ||
    po.has_credit_card ||
    po.has_ach_transfer ||
    po.has_paypal_smart_checkout ||
    po.has_bacs_debit ||
    po.has_sepa_debit ||
    po.has_acss_debit
      ? 1
      : 0;

  ctx.sqlite
    .prepare("DELETE FROM invoice_payment_options WHERE invoice_source_id = ?")
    .run(parentSourceId);
  ctx.sqlite
    .prepare(
      `INSERT INTO invoice_payment_options (
        invoice_source_id, gateway, gateway_name, enabled, has_credit_card,
        has_ach_transfer, has_paypal_smart_checkout, has_bacs_debit, has_sepa_debit,
        acss_debit, stripe_account_id, entity_id, entity_type, raw_json
      ) VALUES (
        @invoiceSourceId, @gateway, @gatewayName, @enabled, @hasCreditCard,
        @hasAchTransfer, @hasPaypalSmartCheckout, @hasBacsDebit, @hasSepaDebit,
        @acssDebit, @stripeAccountId, @entityId, @entityType, @rawJson
      )`,
    )
    .run({
      invoiceSourceId: parentSourceId,
      gateway: gatewayName,
      gatewayName,
      enabled,
      hasCreditCard: booleanToInteger(po.has_credit_card),
      hasAchTransfer: booleanToInteger(po.has_ach_transfer),
      hasPaypalSmartCheckout: booleanToInteger(po.has_paypal_smart_checkout),
      hasBacsDebit: booleanToInteger(po.has_bacs_debit),
      hasSepaDebit: booleanToInteger(po.has_sepa_debit),
      acssDebit: booleanToInteger(po.has_acss_debit),
      stripeAccountId: stringOrNull(gatewayInfo.account_id),
      entityId: stringOrNull(po.entity_id ?? parentSourceId),
      entityType: stringOrNull(po.entity_type ?? "invoice"),
      rawJson: JSON.stringify(raw),
    });
}

function importEstimate(ctx: ImportContext, raw: JsonRecord) {
  const estimateSourceId = sourceId(raw);
  const amount = money(raw.amount);
  const discountTotal = money(raw.discount_total);
  const normalizedStatus = normalizeEstimateStatus(raw);
  const clientSourceId = stringOrNull(raw.customerid ?? raw.clientid);

  ctx.sqlite
    .prepare(
      `INSERT INTO estimates (
        source_id, client_source_id, estimate_number, status, ui_status,
        display_status, v3_status, description, notes, terms, po_number,
        discount_value, discount_total, accepted, invoiced, invoice_ids_json,
        is_proposal, proposal_sections_json, currency_code, amount, create_date,
        street, street2, city, province, code, country, organization,
        first_name, last_name, vat_name, vat_number, presentation_json,
        contacts_json, audit_logs_json, updated_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @clientSourceId, @estimateNumber, @status, @uiStatus,
        @displayStatus, @v3Status, @description, @notes, @terms, @poNumber,
        @discountValue, @discountTotal, @accepted, @invoiced, @invoiceIdsJson,
        @isProposal, @proposalSectionsJson, @currencyCode, @amount, @createDate,
        @street, @street2, @city, @province, @code, @country, @organization,
        @firstName, @lastName, @vatName, @vatNumber, @presentationJson,
        @contactsJson, @auditLogsJson, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        client_source_id = excluded.client_source_id,
        estimate_number = excluded.estimate_number,
        status = excluded.status,
        ui_status = excluded.ui_status,
        display_status = excluded.display_status,
        v3_status = excluded.v3_status,
        description = excluded.description,
        notes = excluded.notes,
        terms = excluded.terms,
        po_number = excluded.po_number,
        discount_value = excluded.discount_value,
        discount_total = excluded.discount_total,
        accepted = excluded.accepted,
        invoiced = excluded.invoiced,
        invoice_ids_json = excluded.invoice_ids_json,
        is_proposal = excluded.is_proposal,
        proposal_sections_json = excluded.proposal_sections_json,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        create_date = excluded.create_date,
        street = excluded.street,
        street2 = excluded.street2,
        city = excluded.city,
        province = excluded.province,
        code = excluded.code,
        country = excluded.country,
        organization = excluded.organization,
        first_name = excluded.first_name,
        last_name = excluded.last_name,
        vat_name = excluded.vat_name,
        vat_number = excluded.vat_number,
        presentation_json = excluded.presentation_json,
        contacts_json = excluded.contacts_json,
        audit_logs_json = excluded.audit_logs_json,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: estimateSourceId,
      clientSourceId,
      estimateNumber: stringOrNull(raw.estimate_number),
      status: normalizedStatus,
      uiStatus: stringOrNull(raw.ui_status) ?? normalizedStatus,
      displayStatus: stringOrNull(raw.display_status),
      v3Status: normalizedStatus,
      description: stringOrNull(raw.description),
      notes: stringOrNull(raw.notes),
      terms: stringOrNull(raw.terms),
      poNumber: stringOrNull(raw.po_number),
      discountValue: stringOrNull(raw.discount_value),
      discountTotal: discountTotal.amount,
      accepted: booleanToInteger(raw.accepted),
      invoiced: booleanToInteger(raw.invoiced),
      invoiceIdsJson: JSON.stringify(raw.invoices ?? []),
      isProposal: booleanToInteger(raw.rich_proposal),
      proposalSectionsJson: JSON.stringify(null),
      currencyCode: amount.code ?? stringOrNull(raw.currency_code),
      amount: amount.amount,
      createDate: stringOrNull(raw.create_date),
      street: stringOrNull(raw.street),
      street2: stringOrNull(raw.street2),
      city: stringOrNull(raw.city),
      province: stringOrNull(raw.province),
      code: stringOrNull(raw.code),
      country: stringOrNull(raw.country),
      organization: stringOrNull(raw.organization),
      firstName: stringOrNull(raw.fname),
      lastName: stringOrNull(raw.lname),
      vatName: stringOrNull(raw.vat_name),
      vatNumber: stringOrNull(raw.vat_number),
      presentationJson: JSON.stringify(raw.presentation ?? null),
      contactsJson: JSON.stringify(raw.contacts ?? []),
      auditLogsJson: JSON.stringify(raw.audit_logs ?? []),
      updatedAt: stringOrNull(raw.updated),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite
    .prepare("DELETE FROM estimate_lines WHERE estimate_source_id = ?")
    .run(estimateSourceId);
  const insertLine = ctx.sqlite.prepare(
    `INSERT INTO estimate_lines (
      estimate_source_id, source_id, position, line_type, name, description,
      quantity, unit_cost_amount, unit_cost_currency_code, amount, currency_code,
      tax_name_1, tax_rate_1, tax_amount_1, tax_name_2, tax_rate_2, tax_amount_2,
      compounded_tax, item_source_id, task_source_id, raw_json
    ) VALUES (
      @estimateSourceId, @sourceId, @position, @lineType, @name, @description,
      @quantity, @unitCostAmount, @unitCostCurrencyCode, @amount, @currencyCode,
      @taxName1, @taxRate1, @taxAmount1, @taxName2, @taxRate2, @taxAmount2,
      @compoundedTax, @itemSourceId, @taskSourceId, @rawJson
    )`,
  );

  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  const lineDiscounts = importedLineDiscounts(raw, lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isRecord(line)) continue;
    const lineAmount = money(line.amount);
    const unitCost = money(line.unit_cost);
    const taxRate1 = stringOrNull(line.taxAmount1);
    const taxRate2 = stringOrNull(line.taxAmount2);
    const tax = importedLineTaxes(line, currencyDecimals(lineAmount.code), lineDiscounts[i]);
    const t1 = formatMinor(tax.t1, currencyDecimals(lineAmount.code));
    const t2 = formatMinor(tax.t2, currencyDecimals(lineAmount.code));

    insertLine.run({
      estimateSourceId,
      sourceId: stringOrNull(line.lineid ?? i + 1),
      position: numberOrNull(line.lineid) ?? i + 1,
      lineType: stringOrNull(line.type),
      name: stringOrNull(line.name),
      description: stringOrNull(line.description),
      quantity: stringOrNull(line.qty),
      unitCostAmount: unitCost.amount,
      unitCostCurrencyCode: unitCost.code ?? lineAmount.code ?? amount.code,
      amount: lineAmount.amount,
      currencyCode: lineAmount.code ?? unitCost.code ?? amount.code,
      taxName1: stringOrNull(line.taxName1),
      taxRate1,
      taxAmount1: t1,
      taxName2: stringOrNull(line.taxName2),
      taxRate2,
      taxAmount2: t2,
      compoundedTax: booleanToInteger(line.compounded_tax),
      itemSourceId: null,
      taskSourceId: line.taskid && Number(line.taskid) !== 0 ? String(line.taskid) : null,
      rawJson: JSON.stringify(line),
    });
  }

  if (clientSourceId && Array.isArray(raw.contacts)) {
    for (const ct of raw.contacts) {
      if (!isRecord(ct)) continue;
      const contactSourceId =
        ct.contactid === -1 || ct.contactid === "-1"
          ? "primary"
          : String(ct.contactid ?? "primary");
      upsertClientContact(ctx, clientSourceId, contactSourceId, ct);
    }
  }
}

function importPayment(ctx: ImportContext, raw: JsonRecord) {
  const paymentSourceId = sourceId(raw);
  const amount = money(raw.amount);

  ctx.sqlite
    .prepare(
      `INSERT INTO payments (
        source_id, invoice_source_id, client_source_id, type, gateway, note,
        credit_note_source_id, from_credit, order_id, transaction_id,
        bulk_payment_id, overpayment_id, send_client_notification, order_json,
        currency_code, amount, date, updated_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @invoiceSourceId, @clientSourceId, @type, @gateway, @note,
        @creditNoteSourceId, @fromCredit, @orderId, @transactionId,
        @bulkPaymentId, @overpaymentId, @sendClientNotification, @orderJson,
        @currencyCode, @amount, @date, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        invoice_source_id = excluded.invoice_source_id,
        client_source_id = excluded.client_source_id,
        type = excluded.type,
        gateway = excluded.gateway,
        note = excluded.note,
        credit_note_source_id = excluded.credit_note_source_id,
        from_credit = excluded.from_credit,
        order_id = excluded.order_id,
        transaction_id = excluded.transaction_id,
        bulk_payment_id = excluded.bulk_payment_id,
        overpayment_id = excluded.overpayment_id,
        send_client_notification = excluded.send_client_notification,
        order_json = excluded.order_json,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        date = excluded.date,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: paymentSourceId,
      invoiceSourceId: stringOrNull(raw.invoiceid),
      clientSourceId: stringOrNull(raw.clientid ?? raw.customerid),
      type: stringOrNull(raw.type),
      gateway: stringOrNull(raw.gateway),
      note: stringOrNull(raw.note),
      creditNoteSourceId: stringOrNull(raw.creditid),
      fromCredit: booleanToInteger(raw.from_credit),
      orderId: stringOrNull(raw.orderid),
      transactionId: stringOrNull(raw.transactionid),
      bulkPaymentId: stringOrNull(raw.bulk_paymentid),
      overpaymentId: stringOrNull(raw.overpaymentid),
      sendClientNotification: booleanToInteger(raw.send_client_notification),
      orderJson: JSON.stringify(raw.order ?? null),
      currencyCode: amount.code,
      amount: amount.amount,
      date: stringOrNull(raw.date),
      updatedAt: stringOrNull(raw.updated),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  // A payment that overpaid its invoice names the Overpayment credit FreshBooks made from it.
  const overpaymentId = stringOrNull(raw.overpaymentid);
  const paidInvoice = stringOrNull(raw.invoiceid);
  if (overpaymentId && paidInvoice) linkOverpaymentCredit(ctx, overpaymentId, paidInvoice);

  if (isRecord(raw.order) || raw.gateway) {
    const orderObj = isRecord(raw.order) ? raw.order : {};
    const orderSourceId = String(
      orderObj.orderid ?? orderObj.id ?? raw.orderid ?? `pay-order-${paymentSourceId}`,
    );
    const orderMoney = money(orderObj.amount ?? raw.amount);
    const feeMoney = money(orderObj.total_fee ?? orderObj.fee);
    const netAmount =
      orderMoney.amount && feeMoney.amount
        ? subtractMoney(
            orderMoney.amount,
            feeMoney.amount,
            currencyDecimals(orderMoney.code ?? ctx.identity.baseCurrency),
          )
        : orderMoney.amount;

    ctx.sqlite
      .prepare(
        `INSERT INTO online_payment_orders (
          source_id, payment_source_id, invoice_source_id, client_source_id,
          gateway, charge_id, transaction_date, status, amount,
          fee_amount, net_amount, currency_code, raw_json
        ) VALUES (
          @sourceId, @paymentSourceId, @invoiceSourceId, @clientSourceId,
          @gateway, @chargeId, @transactionDate, @status, @amount,
          @feeAmount, @netAmount, @currencyCode, @rawJson
        )
        ON CONFLICT(source_id) DO UPDATE SET
          payment_source_id = excluded.payment_source_id,
          invoice_source_id = excluded.invoice_source_id,
          client_source_id = excluded.client_source_id,
          gateway = excluded.gateway,
          charge_id = excluded.charge_id,
          transaction_date = excluded.transaction_date,
          status = excluded.status,
          amount = excluded.amount,
          fee_amount = excluded.fee_amount,
          net_amount = excluded.net_amount,
          currency_code = excluded.currency_code,
          raw_json = excluded.raw_json`,
      )
      .run({
        sourceId: orderSourceId,
        paymentSourceId,
        invoiceSourceId: stringOrNull(raw.invoiceid),
        clientSourceId: stringOrNull(raw.clientid ?? raw.customerid),
        gateway: stringOrNull(raw.gateway ?? orderObj.gateway_name),
        chargeId: stringOrNull(
          orderObj.order_number ?? orderObj.transactionid ?? raw.transactionid,
        ),
        transactionDate: stringOrNull(raw.date),
        status: stringOrNull(orderObj.status),
        amount: orderMoney.amount ?? "0.00",
        feeAmount: feeMoney.amount,
        netAmount,
        currencyCode: orderMoney.code ?? ctx.identity.baseCurrency,
        rawJson: JSON.stringify({
          paymentId: paymentSourceId,
          order: raw.order,
          gateway: raw.gateway,
        }),
      });
  }
}

function importItem(ctx: ImportContext, raw: JsonRecord) {
  const unitCost = money(raw.unit_cost);
  ctx.sqlite
    .prepare(
      `INSERT INTO items (
        source_id, name, description, sku, inventory, quantity,
        unit_cost_amount, unit_cost_currency_code, tax_1_source_id, tax_2_source_id,
        updated_at, visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        sku = excluded.sku,
        inventory = excluded.inventory,
        quantity = excluded.quantity,
        unit_cost_amount = excluded.unit_cost_amount,
        unit_cost_currency_code = excluded.unit_cost_currency_code,
        tax_1_source_id = excluded.tax_1_source_id,
        tax_2_source_id = excluded.tax_2_source_id,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.name),
      stringOrNull(raw.description),
      stringOrNull(raw.sku),
      stringOrNull(raw.inventory),
      stringOrNull(raw.qty),
      unitCost.amount,
      unitCost.code,
      stringOrNull(raw.tax1),
      stringOrNull(raw.tax2),
      stringOrNull(raw.updated),
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importTax(ctx: ImportContext, raw: JsonRecord) {
  ctx.sqlite
    .prepare(
      `INSERT INTO taxes (
        source_id, accounting_systemid, name, number, amount, compound, updated_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        accounting_systemid = excluded.accounting_systemid,
        name = excluded.name,
        number = excluded.number,
        amount = excluded.amount,
        compound = excluded.compound,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.accounting_systemid),
      stringOrNull(raw.name),
      stringOrNull(raw.number),
      stringOrNull(raw.amount),
      booleanToInteger(raw.compound),
      stringOrNull(raw.updated),
      JSON.stringify(raw),
    );
}

function importProject(ctx: ImportContext, raw: JsonRecord) {
  const projectSourceId = sourceId(raw);
  const fixedPrice = money(raw.fixed_price);
  const rate = money(raw.rate);

  ctx.sqlite
    .prepare(
      `INSERT INTO projects (
        source_id, business_source_id, client_source_id, title, description, project_type,
        billing_method, fixed_price_amount, rate_amount, budget, due_date, complete,
        active, internal, project_manager_id, flat_rate, billed_amount, billed_status,
        retainer_id, group_id, logged_duration, created_at, updated_at, services_json, raw_json
      ) VALUES (
        @sourceId, @businessSourceId, @clientSourceId, @title, @description, @projectType,
        @billingMethod, @fixedPriceAmount, @rateAmount, @budget, @dueDate, @complete,
        @active, @internal, @projectManagerId, @flatRate, @billedAmount, @billedStatus,
        @retainerId, @groupId, @loggedDuration, @createdAt, @updatedAt, @servicesJson, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        business_source_id = excluded.business_source_id,
        client_source_id = excluded.client_source_id,
        title = excluded.title,
        description = excluded.description,
        project_type = excluded.project_type,
        billing_method = excluded.billing_method,
        fixed_price_amount = excluded.fixed_price_amount,
        rate_amount = excluded.rate_amount,
        budget = excluded.budget,
        due_date = excluded.due_date,
        complete = excluded.complete,
        active = excluded.active,
        internal = excluded.internal,
        project_manager_id = excluded.project_manager_id,
        flat_rate = excluded.flat_rate,
        billed_amount = excluded.billed_amount,
        billed_status = excluded.billed_status,
        retainer_id = excluded.retainer_id,
        group_id = excluded.group_id,
        logged_duration = excluded.logged_duration,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        services_json = excluded.services_json,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: projectSourceId,
      businessSourceId: stringOrNull(raw.business_id) ?? ctx.identity.businessSourceId,
      clientSourceId: stringOrNull(raw.client_id ?? raw.clientid),
      title: stringOrNull(raw.title),
      description: stringOrNull(raw.description),
      projectType: stringOrNull(raw.project_type),
      billingMethod: stringOrNull(raw.billing_method),
      fixedPriceAmount: fixedPrice.amount,
      rateAmount: rate.amount,
      budget: stringOrNull(raw.budget),
      dueDate: stringOrNull(raw.due_date),
      complete: booleanToInteger(raw.complete),
      active: booleanToInteger(raw.active),
      internal: booleanToInteger(raw.internal),
      projectManagerId: stringOrNull(raw.project_manager_id),
      flatRate: stringOrNull(raw.flat_rate),
      billedAmount: money(raw.billed_amount).amount,
      billedStatus: stringOrNull(raw.billed_status),
      retainerId: stringOrNull(raw.retainer_id),
      groupId: isRecord(raw.group) ? stringOrNull(raw.group.id) : stringOrNull(raw.group_id),
      loggedDuration: numberOrNull(raw.logged_duration),
      createdAt: stringOrNull(raw.created_at),
      updatedAt: stringOrNull(raw.updated_at ?? raw.updated),
      servicesJson: JSON.stringify(raw.services ?? []),
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite
    .prepare("DELETE FROM project_services WHERE project_source_id = ?")
    .run(projectSourceId);
  if (Array.isArray(raw.services)) {
    const insertSvc = ctx.sqlite.prepare(
      `INSERT INTO project_services (
        project_source_id, service_source_id, name, billable, vis_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const svc of raw.services) {
      if (!isRecord(svc)) continue;
      insertSvc.run(
        projectSourceId,
        String(svc.id),
        stringOrNull(svc.name),
        booleanToInteger(svc.billable),
        numberOrNull(svc.vis_state),
        JSON.stringify(svc),
      );
    }
  }
}

function importService(ctx: ImportContext, raw: JsonRecord) {
  ctx.sqlite
    .prepare(
      `INSERT INTO services (
        source_id, business_source_id, name, billable, visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        business_source_id = excluded.business_source_id,
        name = excluded.name,
        billable = excluded.billable,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.business_id),
      stringOrNull(raw.name),
      booleanToInteger(raw.billable),
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importServiceRate(ctx: ImportContext, raw: JsonRecord) {
  const resp = isRecord(raw.response) ? raw.response : raw;
  const sr = isRecord(resp.service_rate) ? resp.service_rate : resp;
  const serviceSourceId = stringOrNull(raw.parentSourceId ?? sr.service_id) ?? sourceId(raw);
  const rate = money(sr.rate ?? sr.amount);

  ctx.sqlite.prepare("DELETE FROM service_rates WHERE service_source_id = ?").run(serviceSourceId);
  ctx.sqlite
    .prepare(
      `INSERT INTO service_rates (service_source_id, amount, currency_code, raw_json)
       VALUES (?, ?, ?, ?)`,
    )
    .run(serviceSourceId, rate.amount, rate.code ?? ctx.identity.baseCurrency, JSON.stringify(raw));
}

function importTask(ctx: ImportContext, raw: JsonRecord) {
  const rate = money(raw.rate);
  ctx.sqlite
    .prepare(
      `INSERT INTO tasks (
        source_id, name, description, billable, rate_amount, visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        billable = excluded.billable,
        rate_amount = excluded.rate_amount,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.name || raw.tname),
      stringOrNull(raw.description || raw.tdesc),
      booleanToInteger(raw.billable),
      rate.amount,
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importTimeEntry(ctx: ImportContext, raw: JsonRecord) {
  ctx.sqlite
    .prepare(
      `INSERT INTO time_entries (
        source_id, business_source_id, identity_source_id, client_source_id,
        project_source_id, service_source_id, task_source_id, invoice_source_id,
        started_at, local_started_at, created_at, duration, note, billable,
        billed, is_logged, active_timer, pending_client, pending_project,
        pending_task, retainer_id, raw_json
      ) VALUES (
        @sourceId, @businessSourceId, @identitySourceId, @clientSourceId,
        @projectSourceId, @serviceSourceId, @taskSourceId, @invoiceSourceId,
        @startedAt, @localStartedAt, @createdAt, @duration, @note, @billable,
        @billed, @isLogged, @activeTimer, @pendingClient, @pendingProject,
        @pendingTask, @retainerId, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        business_source_id = excluded.business_source_id,
        identity_source_id = excluded.identity_source_id,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        service_source_id = excluded.service_source_id,
        task_source_id = excluded.task_source_id,
        invoice_source_id = COALESCE(excluded.invoice_source_id, time_entries.invoice_source_id),
        started_at = excluded.started_at,
        local_started_at = excluded.local_started_at,
        created_at = excluded.created_at,
        duration = excluded.duration,
        note = excluded.note,
        billable = excluded.billable,
        billed = excluded.billed,
        is_logged = excluded.is_logged,
        active_timer = excluded.active_timer,
        pending_client = excluded.pending_client,
        pending_project = excluded.pending_project,
        pending_task = excluded.pending_task,
        retainer_id = excluded.retainer_id,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: sourceId(raw),
      businessSourceId: stringOrNull(raw.business_id) ?? ctx.identity.businessSourceId,
      identitySourceId: stringOrNull(raw.identity_id),
      clientSourceId: stringOrNull(raw.client_id),
      projectSourceId: stringOrNull(raw.project_id),
      serviceSourceId: stringOrNull(raw.service_id),
      taskSourceId: stringOrNull(raw.task_id),
      invoiceSourceId: stringOrNull(raw.invoice_id),
      startedAt: stringOrNull(raw.started_at),
      localStartedAt: stringOrNull(raw.local_started_at),
      createdAt: stringOrNull(raw.created_at),
      duration: numberOrNull(raw.duration),
      note: stringOrNull(raw.note),
      billable: booleanToInteger(raw.billable),
      billed: booleanToInteger(raw.billed),
      isLogged: booleanToInteger(raw.is_logged),
      activeTimer: booleanToInteger(raw.active_timer ?? raw.active),
      pendingClient: stringOrNull(raw.pending_client),
      pendingProject: stringOrNull(raw.pending_project),
      pendingTask: stringOrNull(raw.pending_task),
      retainerId: stringOrNull(raw.retainer_id),
      rawJson: JSON.stringify(raw),
    });
}

/**
 * Links an imported Overpayment credit to the invoice it came from (the same model Freshbos uses
 * for its own overpayments). Payments and credits import in any order, so both sides call this.
 * Imported credits are marked `overpayment_source: "freshbooks"`: they keep FreshBooks' figures.
 */
function linkOverpaymentCredit(
  ctx: ImportContext,
  creditSourceId: string,
  invoiceSourceId: string,
) {
  ctx.sqlite
    .prepare(
      `UPDATE credit_notes
         SET raw_json = json_set(raw_json, '$.${OVERPAYMENT_INVOICE_KEY}', ?, '$.overpayment_source', 'freshbooks')
       WHERE source_id = ? AND lower(coalesce(credit_type, '')) = '${OVERPAYMENT_CREDIT_TYPE}'`,
    )
    .run(invoiceSourceId, creditSourceId);
}

function importCreditNote(ctx: ImportContext, raw: JsonRecord) {
  const creditSourceId = sourceId(raw);
  const isOverpayment = isOverpaymentCreditType(raw.credit_type);
  if (isOverpayment) {
    // FreshBooks spells the type "Overpayment"; store the one spelling the app looks for.
    raw = { ...raw, overpayment_source: "freshbooks" };
  }
  const amount = money(raw.amount);
  const paid = money(raw.paid);
  const remainingAmount =
    amount.amount && paid.amount
      ? remainingMoney(amount.amount, paid.amount, amount.code ?? ctx.identity.baseCurrency)
      : "0.00";

  ctx.sqlite
    .prepare(
      `INSERT INTO credit_notes (
        source_id, client_source_id, credit_number, credit_type, description,
        notes, terms, amount, paid_amount, remaining_amount, currency_code,
        date, status, display_status, v3_status, last_order_status, ext_archive,
        lines_json, visibility_state, raw_json
      ) VALUES (
        @sourceId, @clientSourceId, @creditNumber, @creditType, @description,
        @notes, @terms, @amount, @paidAmount, @remainingAmount, @currencyCode,
        @date, @status, @displayStatus, @v3Status, @lastOrderStatus, @extArchive,
        @linesJson, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        client_source_id = excluded.client_source_id,
        credit_number = excluded.credit_number,
        credit_type = excluded.credit_type,
        description = excluded.description,
        notes = excluded.notes,
        terms = excluded.terms,
        amount = excluded.amount,
        paid_amount = excluded.paid_amount,
        remaining_amount = excluded.remaining_amount,
        currency_code = excluded.currency_code,
        date = excluded.date,
        status = excluded.status,
        display_status = excluded.display_status,
        v3_status = excluded.v3_status,
        last_order_status = excluded.last_order_status,
        ext_archive = excluded.ext_archive,
        lines_json = excluded.lines_json,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: creditSourceId,
      clientSourceId: stringOrNull(raw.clientid ?? raw.customerid),
      creditNumber: stringOrNull(raw.credit_number ?? raw.number),
      creditType: isOverpayment ? OVERPAYMENT_CREDIT_TYPE : stringOrNull(raw.credit_type),
      description: stringOrNull(raw.description),
      notes: stringOrNull(raw.notes ?? raw.terms),
      terms: stringOrNull(raw.terms),
      amount: amount.amount,
      paidAmount: paid.amount,
      remainingAmount,
      currencyCode: amount.code ?? stringOrNull(raw.currency_code),
      date: stringOrNull(raw.create_date ?? raw.date),
      status: stringOrNull(raw.display_status ?? raw.v3_status ?? raw.status),
      displayStatus: stringOrNull(raw.display_status),
      v3Status: stringOrNull(raw.v3_status ?? raw.display_status),
      lastOrderStatus: stringOrNull(raw.last_order_status),
      extArchive: numberOrNull(raw.ext_archive),
      linesJson: JSON.stringify(raw.lines ?? []),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  if (isOverpayment) {
    const from = ctx.sqlite
      .prepare(
        "SELECT invoice_source_id AS invoiceSourceId FROM payments WHERE overpayment_id = ? AND invoice_source_id IS NOT NULL ORDER BY id LIMIT 1",
      )
      .get(creditSourceId) as { invoiceSourceId: string } | undefined;
    if (from) linkOverpaymentCredit(ctx, creditSourceId, from.invoiceSourceId);
  }

  ctx.sqlite
    .prepare("DELETE FROM credit_note_lines WHERE credit_note_source_id = ?")
    .run(creditSourceId);
  const insertLine = ctx.sqlite.prepare(
    `INSERT INTO credit_note_lines (
      credit_note_source_id, source_id, name, description, quantity, unit_cost_amount,
      amount, currency_code, tax_name_1, tax_amount_1, tax_name_2, tax_amount_2, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  if (lines.length > 0) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!isRecord(line)) continue;
      const lineAmt = money(line.amount);
      const unitCost = money(line.unit_cost);
      insertLine.run(
        creditSourceId,
        stringOrNull(line.lineid ?? i + 1),
        stringOrNull(line.name ?? "Credit"),
        stringOrNull(line.description),
        stringOrNull(line.qty ?? "1"),
        unitCost.amount ?? lineAmt.amount,
        lineAmt.amount,
        lineAmt.code ?? amount.code,
        stringOrNull(line.taxName1),
        stringOrNull(line.taxAmount1),
        stringOrNull(line.taxName2),
        stringOrNull(line.taxAmount2),
        JSON.stringify(line),
      );
    }
  } else {
    insertLine.run(
      creditSourceId,
      "1",
      stringOrNull(raw.credit_type ?? "Credit"),
      stringOrNull(raw.description ?? raw.notes ?? raw.terms),
      "1",
      amount.amount,
      amount.amount,
      amount.code ?? stringOrNull(raw.currency_code),
      null,
      null,
      null,
      null,
      JSON.stringify(raw),
    );
  }
}

function importOtherIncome(ctx: ImportContext, raw: JsonRecord) {
  const incomeSourceId = sourceId(raw);
  const amount = money(raw.amount);

  ctx.sqlite
    .prepare(
      `INSERT INTO other_incomes (
        source_id, category_name, payment_type, source_name, date, amount,
        currency_code, note, taxes_json, visibility_state, updated_at, raw_json
      ) VALUES (
        @sourceId, @categoryName, @paymentType, @sourceName, @date, @amount,
        @currencyCode, @note, @taxesJson, @visibilityState, @updatedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        category_name = excluded.category_name,
        payment_type = excluded.payment_type,
        source_name = excluded.source_name,
        date = excluded.date,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        note = excluded.note,
        taxes_json = excluded.taxes_json,
        visibility_state = excluded.visibility_state,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: incomeSourceId,
      categoryName: stringOrNull(raw.category_name),
      paymentType: stringOrNull(raw.payment_type),
      sourceName: stringOrNull(raw.source),
      date: stringOrNull(raw.date) ?? ctx.importedAt.slice(0, 10),
      amount: amount.amount ?? "0.00",
      currencyCode: amount.code ?? ctx.identity.baseCurrency,
      note: stringOrNull(raw.note),
      taxesJson: JSON.stringify(raw.taxes ?? []),
      visibilityState: numberOrNull(raw.vis_state) ?? 0,
      updatedAt: stringOrNull(raw.updated) ?? ctx.importedAt,
      rawJson: JSON.stringify(raw),
    });
}

function importBillVendor(ctx: ImportContext, raw: JsonRecord) {
  ctx.sqlite
    .prepare(
      `INSERT INTO bill_vendors (
        source_id, name, email, phone, visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        name = excluded.name,
        email = excluded.email,
        phone = excluded.phone,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.vendor_name ?? raw.name ?? raw.organization),
      stringOrNull(raw.primary_contact_email ?? raw.email),
      stringOrNull(raw.phone),
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importBill(ctx: ImportContext, raw: JsonRecord) {
  // The total with tax (FreshBooks' `total_amount`; `amount` can be the subtotal before tax). The
  // tax lines stay in raw_json, where the ledger and the Sales Tax Summary read them (#160).
  const amount = money(raw.total_amount ?? raw.amount ?? raw.total);
  ctx.sqlite
    .prepare(
      `INSERT INTO bills (
        source_id, vendor_source_id, bill_number, issue_date, due_date, amount,
        paid_amount, outstanding_amount, currency_code, status, notes,
        visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        vendor_source_id = excluded.vendor_source_id,
        bill_number = excluded.bill_number,
        issue_date = excluded.issue_date,
        due_date = excluded.due_date,
        amount = excluded.amount,
        paid_amount = excluded.paid_amount,
        outstanding_amount = excluded.outstanding_amount,
        currency_code = excluded.currency_code,
        status = excluded.status,
        notes = excluded.notes,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.vendorid ?? raw.vendor_id),
      stringOrNull(raw.bill_number ?? raw.number),
      stringOrNull(raw.issue_date ?? raw.date),
      stringOrNull(raw.due_date),
      amount.amount,
      money(raw.paid ?? raw.paid_amount).amount,
      money(raw.outstanding ?? raw.outstanding_amount).amount,
      amount.code ?? stringOrNull(raw.currency_code),
      stringOrNull(raw.status),
      stringOrNull(raw.notes),
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importBillPayment(ctx: ImportContext, raw: JsonRecord) {
  const amount = money(raw.amount);
  ctx.sqlite
    .prepare(
      `INSERT INTO bill_payments (
        source_id, bill_source_id, vendor_source_id, amount, currency_code,
        date, type, note, visibility_state, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        bill_source_id = excluded.bill_source_id,
        vendor_source_id = excluded.vendor_source_id,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        date = excluded.date,
        type = excluded.type,
        note = excluded.note,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run(
      sourceId(raw),
      stringOrNull(raw.billid ?? raw.bill_id),
      stringOrNull(raw.vendorid ?? raw.vendor_id),
      amount.amount,
      amount.code ?? stringOrNull(raw.currency_code),
      stringOrNull(raw.date ?? raw.paid_date),
      stringOrNull(raw.type ?? raw.payment_type),
      stringOrNull(raw.note),
      numberOrNull(raw.vis_state),
      JSON.stringify(raw),
    );
}

function importJournalEntryAccount(ctx: ImportContext, raw: JsonRecord) {
  const accountSourceId = String(raw.accountid ?? raw.id ?? sourceId(raw));
  const balance = money(raw.balance);

  ctx.sqlite
    .prepare(
      `INSERT INTO journal_entry_accounts (
        source_id, account_number, name, account_name, account_type, balance,
        currency_code, custom, created_at, sub_accounts_json, raw_json
      ) VALUES (
        @sourceId, @accountNumber, @name, @accountName, @accountType, @balance,
        @currencyCode, @custom, @createdAt, @subAccountsJson, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        account_number = excluded.account_number,
        name = excluded.name,
        account_name = excluded.account_name,
        account_type = excluded.account_type,
        balance = excluded.balance,
        currency_code = excluded.currency_code,
        custom = excluded.custom,
        created_at = excluded.created_at,
        sub_accounts_json = excluded.sub_accounts_json,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: accountSourceId,
      accountNumber: stringOrNull(raw.account_number),
      name: stringOrNull(raw.account_name ?? raw.name),
      accountName: stringOrNull(raw.account_name ?? raw.name),
      accountType: stringOrNull(raw.account_type ?? raw.type),
      balance: balance.amount,
      currencyCode: balance.code ?? stringOrNull(raw.currency_code) ?? ctx.identity.baseCurrency,
      custom: booleanToInteger(raw.custom),
      createdAt: stringOrNull(raw.created_at),
      subAccountsJson: JSON.stringify(raw.sub_accounts ?? []),
      rawJson: JSON.stringify(raw),
    });

  mergeSeededDefaultAccount(ctx, accountSourceId, {
    accountNumber: stringOrNull(raw.account_number),
    name: stringOrNull(raw.account_name ?? raw.name),
  });

  if (Array.isArray(raw.sub_accounts)) {
    const upsertSub = ctx.sqlite.prepare(
      `INSERT INTO journal_entry_sub_accounts (
        source_id, parent_account_source_id, sub_account_number, name,
        account_type, balance, currency_code, custom, transaction_posted, created_at, raw_json
      ) VALUES (
        @sourceId, @parentAccountSourceId, @subAccountNumber, @name,
        @accountType, @balance, @currencyCode, @custom, @transactionPosted, @createdAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        parent_account_source_id = excluded.parent_account_source_id,
        sub_account_number = excluded.sub_account_number,
        name = excluded.name,
        account_type = excluded.account_type,
        balance = excluded.balance,
        currency_code = excluded.currency_code,
        custom = excluded.custom,
        transaction_posted = excluded.transaction_posted,
        created_at = excluded.created_at,
        raw_json = excluded.raw_json`,
    );

    for (const sub of raw.sub_accounts) {
      if (!isRecord(sub)) continue;
      const subBalance = money(sub.balance);
      upsertSub.run({
        sourceId: String(sub.sub_accountid ?? sub.id),
        parentAccountSourceId: accountSourceId,
        subAccountNumber: stringOrNull(sub.account_sub_number),
        name: stringOrNull(sub.account_sub_name ?? sub.name),
        accountType: stringOrNull(sub.account_type ?? raw.account_type),
        balance: subBalance.amount,
        currencyCode:
          subBalance.code ?? stringOrNull(sub.currency_code) ?? ctx.identity.baseCurrency,
        custom: booleanToInteger(sub.custom),
        transactionPosted: booleanToInteger(sub.transaction_posted),
        createdAt: stringOrNull(sub.created_at),
        rawJson: JSON.stringify(sub),
      });
    }
  }
}

/**
 * A fresh install seeds a default chart of accounts (source id `default-<number>`,
 * custom = false). When FreshBooks brings in the same account, fold the seeded row
 * into the imported one instead of keeping a duplicate: every reference to the
 * seeded account (ledger lines, sub-accounts, manual journal entry lines) is moved
 * to the imported account, then the seeded row is removed. Matches on account
 * number first, then on name (case-insensitive).
 */
function mergeSeededDefaultAccount(
  ctx: ImportContext,
  importedSourceId: string,
  match: { accountNumber: string | null; name: string | null },
) {
  if (importedSourceId.startsWith("default-")) return;
  const findSeeded = (where: string, value: string) =>
    ctx.sqlite
      .prepare(
        `SELECT source_id AS sourceId FROM journal_entry_accounts
         WHERE source_id LIKE 'default-%' AND COALESCE(custom, 0) = 0 AND ${where}
         ORDER BY id LIMIT 1`,
      )
      .get(value) as { sourceId: string } | undefined;

  const seeded =
    (match.accountNumber ? findSeeded("account_number = ?", match.accountNumber) : undefined) ??
    (match.name
      ? findSeeded("LOWER(TRIM(COALESCE(account_name, name))) = LOWER(TRIM(?))", match.name)
      : undefined);
  if (!seeded) return;

  const from = seeded.sourceId;
  const merge = ctx.sqlite.transaction(() => {
    ctx.sqlite
      .prepare("UPDATE journal_entry_details SET account_source_id = ? WHERE account_source_id = ?")
      .run(importedSourceId, from);
    ctx.sqlite
      .prepare(
        "UPDATE journal_entry_sub_accounts SET parent_account_source_id = ? WHERE parent_account_source_id = ?",
      )
      .run(importedSourceId, from);
    ctx.sqlite
      .prepare(
        "UPDATE manual_journal_entries SET lines_json = REPLACE(lines_json, ?, ?) WHERE lines_json LIKE ?",
      )
      .run(JSON.stringify(from), JSON.stringify(importedSourceId), `%${JSON.stringify(from)}%`);
    ctx.sqlite.prepare("DELETE FROM journal_entry_accounts WHERE source_id = ?").run(from);
  });
  merge();
}

function importJournalEntryDetail(ctx: ImportContext, raw: JsonRecord) {
  const detailSourceId = String(raw.detailid ?? raw.id ?? sourceId(raw));
  const acct = isRecord(raw.account) ? raw.account : {};
  const subAcct = isRecord(raw.sub_account) ? raw.sub_account : {};
  const entry = isRecord(raw.entry) ? raw.entry : {};
  const debit = money(raw.debit);
  const credit = money(raw.credit);
  const bal = money(raw.balance);

  ctx.sqlite
    .prepare(
      `INSERT INTO journal_entry_details (
        source_id, detail_id, entry_id, account_source_id, account_name,
        account_number, account_type, sub_account_source_id, sub_account_name,
        sub_account_number, user_entered_date, name, description, detail_type,
        debit_amount, credit_amount, balance, currency_code, client_source_id,
        invoice_source_id, payment_source_id, expense_source_id,
        credit_note_source_id, entry_json, raw_json
      ) VALUES (
        @sourceId, @detailId, @entryId, @accountSourceId, @accountName,
        @accountNumber, @accountType, @subAccountSourceId, @subAccountName,
        @subAccountNumber, @userEnteredDate, @name, @description, @detailType,
        @debitAmount, @creditAmount, @balance, @currencyCode, @clientSourceId,
        @invoiceSourceId, @paymentSourceId, @expenseSourceId,
        @creditNoteSourceId, @entryJson, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        detail_id = excluded.detail_id,
        entry_id = excluded.entry_id,
        account_source_id = excluded.account_source_id,
        account_name = excluded.account_name,
        account_number = excluded.account_number,
        account_type = excluded.account_type,
        sub_account_source_id = excluded.sub_account_source_id,
        sub_account_name = excluded.sub_account_name,
        sub_account_number = excluded.sub_account_number,
        user_entered_date = excluded.user_entered_date,
        name = excluded.name,
        description = excluded.description,
        detail_type = excluded.detail_type,
        debit_amount = excluded.debit_amount,
        credit_amount = excluded.credit_amount,
        balance = excluded.balance,
        currency_code = excluded.currency_code,
        client_source_id = excluded.client_source_id,
        invoice_source_id = excluded.invoice_source_id,
        payment_source_id = excluded.payment_source_id,
        expense_source_id = excluded.expense_source_id,
        credit_note_source_id = excluded.credit_note_source_id,
        entry_json = excluded.entry_json,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: detailSourceId,
      detailId: stringOrNull(raw.detailid ?? raw.id),
      entryId: stringOrNull(entry.entryid ?? raw.entryid),
      accountSourceId: stringOrNull(acct.accountid ?? acct.id ?? raw.accountid),
      accountName: stringOrNull(acct.account_name ?? raw.account_name),
      accountNumber: stringOrNull(acct.account_number ?? raw.account_number),
      accountType: stringOrNull(acct.account_type ?? raw.account_type),
      subAccountSourceId: stringOrNull(subAcct.sub_accountid ?? subAcct.id),
      subAccountName: stringOrNull(subAcct.account_sub_name ?? raw.sub_account_name),
      subAccountNumber: stringOrNull(subAcct.account_sub_number ?? raw.sub_account_number),
      userEnteredDate: stringOrNull(raw.user_entered_date),
      name: stringOrNull(raw.name),
      description: stringOrNull(raw.description),
      detailType: stringOrNull(raw.detail_type),
      debitAmount: debit.amount,
      creditAmount: credit.amount,
      balance: bal.amount,
      currencyCode: stringOrNull(raw.currency_code) ?? bal.code ?? debit.code ?? credit.code,
      clientSourceId: stringOrNull(entry.clientid),
      invoiceSourceId: stringOrNull(entry.invoiceid),
      paymentSourceId: stringOrNull(entry.paymentid),
      expenseSourceId: stringOrNull(entry.expenseid),
      creditNoteSourceId: stringOrNull(entry.creditid),
      entryJson: JSON.stringify(raw.entry ?? null),
      rawJson: JSON.stringify(raw),
    });
}

function importReportRun(ctx: ImportContext, endpointId: string, raw: JsonRecord) {
  const runSourceId = stringOrNull(raw.id) ?? `${endpointId}:${sourceId(raw)}`;
  const resp = isRecord(raw.response) ? raw.response : raw;
  const currencyCode = stringOrNull(raw.currency_code ?? resp.currency_code);

  ctx.sqlite
    .prepare(
      `INSERT INTO report_runs (
        source_id, report_type, started_at, filters_json, raw_json
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        report_type = excluded.report_type,
        started_at = excluded.started_at,
        filters_json = excluded.filters_json,
        raw_json = excluded.raw_json`,
    )
    .run(
      runSourceId,
      endpointId,
      ctx.importedAt,
      JSON.stringify({
        year: raw.year ?? null,
        currency_code: currencyCode,
        start_date: resp.start_date ?? null,
        end_date: resp.end_date ?? null,
      }),
      JSON.stringify(raw),
    );

  ctx.sqlite.prepare("DELETE FROM report_rows WHERE report_run_source_id = ?").run(runSourceId);
  const insertRow = ctx.sqlite.prepare(
    `INSERT INTO report_rows (
      report_run_source_id, row_path, label, amount, currency_code, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  );

  if (endpointId === "report:profitloss_entity") {
    const income = Array.isArray(resp.income) ? resp.income : [];
    for (const item of income) {
      if (!isRecord(item)) continue;
      const total = money(item.total);
      insertRow.run(
        runSourceId,
        `income.${stringOrNull(item.description) ?? "item"}`,
        stringOrNull(item.description),
        total.amount,
        total.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
    const expenses = Array.isArray(resp.expenses) ? resp.expenses : [];
    for (const item of expenses) {
      if (!isRecord(item)) continue;
      const total = money(item.total);
      insertRow.run(
        runSourceId,
        `expenses.${stringOrNull(item.description) ?? "item"}`,
        stringOrNull(item.description),
        total.amount,
        total.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
    for (const summaryKey of ["total_income", "total_expenses", "net_profit"] as const) {
      if (isRecord(resp[summaryKey])) {
        const m = money(resp[summaryKey]);
        insertRow.run(
          runSourceId,
          `summary.${summaryKey}`,
          summaryKey,
          m.amount,
          m.code ?? currencyCode,
          JSON.stringify(resp[summaryKey]),
        );
      }
    }
  } else if (endpointId === "report:taxsummary") {
    const taxes = Array.isArray(resp.taxes) ? resp.taxes : [];
    for (const item of taxes) {
      if (!isRecord(item)) continue;
      const netTax = money(item.net_tax ?? item.tax_collected);
      insertRow.run(
        runSourceId,
        `taxes.${stringOrNull(item.tax_name) ?? "tax"}`,
        stringOrNull(item.tax_name),
        netTax.amount,
        netTax.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
  } else if (endpointId === "report:invoice_details") {
    const clients = Array.isArray(resp.clients) ? resp.clients : [];
    for (const item of clients) {
      if (!isRecord(item)) continue;
      const total = money(item.total_invoiced ?? item.amount);
      insertRow.run(
        runSourceId,
        `clients.${stringOrNull(item.userid ?? item.organization) ?? "client"}`,
        stringOrNull(item.organization ?? item.fname),
        total.amount,
        total.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
  } else if (endpointId === "report:expense_details") {
    const categories = Array.isArray(resp.categories) ? resp.categories : [];
    for (const item of categories) {
      if (!isRecord(item)) continue;
      const total = money(item.total);
      insertRow.run(
        runSourceId,
        `categories.${stringOrNull(item.categoryid ?? item.category) ?? "category"}`,
        stringOrNull(item.category),
        total.amount,
        total.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
  } else if (endpointId === "report:accounts_aging") {
    const accounts = Array.isArray(resp.accounts) ? resp.accounts : [];
    for (const item of accounts) {
      if (!isRecord(item)) continue;
      const total = money(item.total);
      insertRow.run(
        runSourceId,
        `accounts.${stringOrNull(item.userid ?? item.organization) ?? "account"}`,
        stringOrNull(item.organization ?? item.fname),
        total.amount,
        total.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
  } else if (endpointId === "report:payments_collected") {
    const payments = Array.isArray(resp.payments) ? resp.payments : [];
    for (const item of payments) {
      if (!isRecord(item)) continue;
      const amt = money(item.amount);
      insertRow.run(
        runSourceId,
        `payments.${stringOrNull(item.paymentid ?? item.invoiceid) ?? "payment"}`,
        stringOrNull(item.organization ?? item.description),
        amt.amount,
        amt.code ?? currencyCode,
        JSON.stringify(item),
      );
    }
  }
}
