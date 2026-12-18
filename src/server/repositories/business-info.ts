import type { DatabaseClient } from "../../db/client";
import { businesses, businessSettings } from "../../db/schema";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import { fiscalStartMonthFromEnd, parseFiscalYearEndMonth } from "../../shared/fiscal-year";

/**
 * Minimal view of the active business used by reports and dashboards.
 * Everything comes from the database; when nothing is configured the values
 * are empty / neutral (never the original author's data).
 */
export type ReportBusinessInfo = {
  businessSourceId: string | null;
  /** The business's own accounting-system ID (set by an importer), or null. */
  accountingSystemId: string | null;
  companyName: string;
  ownerName: string;
  taxNumber: string;
  baseCurrency: string;
  timezone: string;
  /** Month (1-12) the fiscal year starts in. Defaults to January. */
  fiscalYearStartMonth: number;
  /** Default hourly rate from business settings (rawJson.defaultHourlyRate), or null when not configured. */
  defaultHourlyRate: number | null;
  /** Whether sales tax paid on expenses is recoverable (excluded from expense cost). Default true. */
  expenseTaxRecoverable: boolean;
};

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function parseRate(v: unknown): number | null {
  const x =
    typeof v === "number" ? v : typeof v === "string" ? Number(v.replaceAll(",", "")) : Number.NaN;
  return Number.isFinite(x) && x > 0 ? x : null;
}

export function loadReportBusinessInfo(db: DatabaseClient): ReportBusinessInfo {
  const settings = db.select().from(businessSettings).limit(1).all()[0];
  const biz = db.select().from(businesses).limit(1).all()[0];
  const raw = ((settings?.rawJson ?? {}) as Record<string, unknown>) || {};
  const currency = (
    str(settings?.baseCurrency) ||
    str(biz?.defaultCurrencyCode) ||
    str(raw.currency) ||
    EMPTY_BUSINESS_PROFILE.currency
  ).toUpperCase();
  const timezone = str(raw.timezone) || str(biz?.timezone) || EMPTY_BUSINESS_PROFILE.timezone;
  return {
    businessSourceId: settings?.businessSourceId ?? biz?.sourceId ?? null,
    accountingSystemId: biz?.accountingSystemId ?? null,
    companyName: str(settings?.companyName) || str(biz?.name),
    ownerName: str(settings?.ownerName),
    taxNumber: str(settings?.taxNumber),
    baseCurrency: currency,
    timezone,
    fiscalYearStartMonth: fiscalStartMonthFromEnd(parseFiscalYearEndMonth(settings?.fiscalYearEnd)),
    defaultHourlyRate: parseRate(raw.defaultHourlyRate ?? raw.default_hourly_rate),
    expenseTaxRecoverable:
      raw.expenseTaxRecoverable !== false && raw.expense_tax_recoverable !== false,
  };
}

/** Today's date in the business timezone (YYYY-MM-DD). */
export function businessToday(info: Pick<ReportBusinessInfo, "timezone">): string {
  return todayISO(info.timezone);
}

/** The business-wide default for whether sales tax paid on expenses is recoverable (default true). */
export function loadBusinessTaxRecoverable(db: DatabaseClient): boolean {
  return loadReportBusinessInfo(db).expenseTaxRecoverable;
}
