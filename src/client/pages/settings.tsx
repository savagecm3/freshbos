import { useEffect, useMemo, useRef, useState } from "react";
import { LockedSettingsNote } from "../components/locked-settings-note";
import type { ReactNode } from "react";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Download,
  Edit2,
  KeyRound,
  Mail,
  Plus,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import {
  apiGet,
  useCreateResource,
  useDeleteResource,
  useResourceList,
  useSaveSettings,
  useUpdateResource,
} from "../lib/api";
import { Loading } from "../components/ui";
import { Field, Modal, TextField } from "../components/form-bits";
import { DatePicker, Select, Toggle } from "../components/inputs";
import { useToast } from "../components/toast";
import { PaperDocumentSheet } from "../components/kit";
import { NotificationSettings } from "./notification-settings";
import { APP_NAME } from "../../shared/app-info";
import { MIN_PASSWORD_LENGTH } from "../../shared/password-policy";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import {
  browserTimeZone,
  countryOptions,
  DEFAULT_ACCENT,
  currencyOptions,
  fiscalDayOptions,
  fiscalMonthOptions,
  isValidEmail,
  isValidHex,
  normalizeCountry,
  parseFiscalYearEnd,
  timeZoneOptions,
} from "./settings/options";
import { RemindersSettings } from "./settings/reminders";
import { EmailTemplatesEditor } from "./settings/email-templates";
import type { EmailTemplateForm } from "./settings/email-templates";
import {
  emailTemplateType,
  resolveEmailTemplate,
  savedTemplates,
} from "../../shared/email-templates";
import type { EmailTemplateId } from "../../shared/email-templates";
import { localeOptions } from "../lib/locale-options";
import { useSession } from "../lib/session";
import { useAccountMappingOptions } from "./reporting/chart-of-accounts";

/** Keeps a stored value that isn't in the list selectable (e.g. a locale set during onboarding). */
function withCurrentOption<T extends { value: string; label: string }>(
  options: T[],
  current: string,
): Array<T | { value: string; label: string }> {
  if (!current || options.some((o) => o.value === current)) return options;
  return [{ value: current, label: current }, ...options];
}

/* ============================================================================
 * Settings Section Metadata & Illustrations
 * ========================================================================== */

interface SettingsSectionMeta {
  id: string;
  title: string;
  desc: string;
  icon: ReactNode;
}

const SECTIONS: SettingsSectionMeta[] = [
  {
    id: "business",
    title: "Basic Information",
    desc: "Add or edit basic information about your business",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="8"
          width="28"
          height="22"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path d="M12 8V6a2 2 0 012-2h8a2 2 0 012 2v2" stroke="var(--accent)" strokeWidth="1.8" />
        <circle cx="13" cy="18" r="3" fill="var(--accent)" />
        <path
          d="M8.5 25c0-2.2 2-4 4.5-4s4.5 1.8 4.5 4"
          stroke="var(--accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <line
          x1="20"
          y1="16"
          x2="28"
          y2="16"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <line
          x1="20"
          y1="21"
          x2="26"
          y2="21"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "finance",
    title: "Tax and Financial Information",
    desc: "Add or edit financial preferences for your business",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="6"
          y="4"
          width="24"
          height="28"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <rect
          x="10"
          y="8"
          width="16"
          height="6"
          rx="1.5"
          fill="#fff"
          stroke="var(--accent)"
          strokeWidth="1.5"
        />
        <circle cx="12.5" cy="19" r="1.5" fill="var(--accent)" />
        <circle cx="18" cy="19" r="1.5" fill="var(--accent)" />
        <circle cx="23.5" cy="19" r="1.5" fill="var(--accent)" />
        <circle cx="12.5" cy="24.5" r="1.5" fill="var(--accent)" />
        <circle cx="18" cy="24.5" r="1.5" fill="var(--accent)" />
        <circle cx="23.5" cy="24.5" r="1.5" fill="#36a902" />
      </svg>
    ),
  },
  {
    id: "brand",
    title: "Brand Appearance",
    desc: "Choose a logo and default theme for documents sent to clients",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="5"
          y="6"
          width="26"
          height="24"
          rx="3"
          fill="#f3e8ff"
          stroke="var(--purple)"
          strokeWidth="1.8"
        />
        <circle cx="13" cy="14" r="3" fill="var(--purple)" />
        <path d="M7 27l7-7 5 5 5-6 5 8H7z" fill="#c084fc" />
      </svg>
    ),
  },
  {
    id: "emails",
    title: "Email Customization",
    desc: "Select preferences for emails sent to clients",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="8"
          width="28"
          height="20"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path
          d="M5 10l13 9 13-9"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    id: "notifications",
    title: "Notifications",
    desc: "Choose which notification emails you and your clients receive",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path
          d="M18 6a8 8 0 0 0-8 8v5l-2.5 4.5h21L26 19v-5a8 8 0 0 0-8-8z"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M15 27a3 3 0 0 0 6 0"
          stroke="var(--accent)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="26" cy="9" r="3" fill="#36a902" />
      </svg>
    ),
  },
  {
    id: "payments",
    title: "Online Payments",
    desc: "Manage online payment gateways, and view payment transactions",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="9"
          width="28"
          height="18"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <line x1="4" y1="15" x2="32" y2="15" stroke="var(--accent)" strokeWidth="2.4" />
        <rect x="8" y="20" width="8" height="3" rx="1" fill="var(--accent)" />
        <circle cx="26" cy="21.5" r="2.5" fill="#36a902" />
      </svg>
    ),
  },
  {
    // Late-payment reminders and late fees (src/client/pages/settings/reminders.tsx).
    id: "reminders",
    title: "Reminders & Late Fees",
    desc: "Email clients about unpaid invoices and charge late fees automatically",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <circle cx="18" cy="19" r="12" fill="#fff4e5" stroke="#b45309" strokeWidth="1.8" />
        <path
          d="M18 12v7l4.5 3"
          stroke="#b45309"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="27" cy="9" r="3.5" fill="var(--accent)" />
      </svg>
    ),
  },
  {
    id: "payment-options",
    title: "Payment Options",
    desc: "Let clients pay part of an invoice or add a tip when they pay online",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="9"
          width="28"
          height="18"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path d="M11 18h14M18 13v10" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: "time-tracking",
    title: "Time Tracking",
    desc: "Enter time as a duration or start and end times; round billable time",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <circle
          cx="18"
          cy="19"
          r="12"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path d="M18 12v7l5 3" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" />
      </svg>
    ),
  },
  {
    id: "recurring-templates",
    title: "Recurring Templates",
    desc: "Apply client credit to new recurring invoices automatically",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path
          d="M9 14a10 10 0 0 1 18-2M27 22a10 10 0 0 1-18 2"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path
          d="M27 7v5h-5M9 29v-5h5"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    id: "accounting",
    title: "Accounting",
    desc: "Lock your books so closed periods can't change",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="8"
          y="16"
          width="20"
          height="14"
          rx="2.5"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path d="M12 16v-4a6 6 0 0 1 12 0v4" stroke="var(--accent)" strokeWidth="2" />
        <circle cx="18" cy="23" r="2" fill="var(--accent)" />
      </svg>
    ),
  },
  {
    // Its own page (/settings/import, src/client/pages/import-freshbooks.tsx). Owners and admins only.
    id: "import",
    title: "Import from FreshBooks",
    desc: "Copy clients, invoices, expenses, receipts and more from your FreshBooks account",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="6"
          width="17"
          height="22"
          rx="3"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path
          d="M18 18h13m0 0l-4-4m4 4l-4 4"
          stroke="#36a902"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="8"
          y1="12"
          x2="16"
          y2="12"
          stroke="var(--accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <line
          x1="8"
          y1="16"
          x2="14"
          y2="16"
          stroke="var(--accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    // Its own page (/settings/ai, src/client/pages/ai-settings.tsx).
    id: "ai",
    title: "AI Categorization",
    desc: "Categorize expenses automatically with a decision model (Cloudflare Workers AI, OpenAI, Jev and more)",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="6"
          width="28"
          height="24"
          rx="4"
          fill="#f3e8ff"
          stroke="var(--purple)"
          strokeWidth="1.8"
        />
        <path
          d="M18 11l1.8 4.2L24 17l-4.2 1.8L18 23l-1.8-4.2L12 17l4.2-1.8L18 11z"
          fill="var(--purple)"
        />
        <circle cx="26" cy="11" r="1.6" fill="#36a902" />
        <circle cx="10" cy="24" r="1.3" fill="var(--accent)" />
      </svg>
    ),
  },
  {
    // Its own page (/settings/mcp, src/client/pages/mcp-settings.tsx).
    id: "mcp",
    title: "API & MCP Server",
    desc: "Create personal access tokens and connect AI assistants over Model Context Protocol",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect
          x="4"
          y="6"
          width="28"
          height="24"
          rx="4"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <circle cx="12" cy="18" r="3" fill="var(--accent)" />
        <circle cx="24" cy="13" r="2.5" fill="#36a902" />
        <circle cx="24" cy="23" r="2.5" fill="var(--accent)" />
        <path
          d="M14.8 16.8l6.8-2.8M14.8 19.2l6.8 2.8"
          stroke="var(--accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    // Its own page (/settings/webhooks, src/client/pages/webhooks-settings.tsx). Owners and admins.
    id: "webhooks",
    title: "Webhooks",
    desc: "Send signed events to Zapier, Make, n8n or your own app when records change",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <circle
          cx="18"
          cy="10"
          r="4"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <circle
          cx="9"
          cy="25"
          r="4"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <circle cx="27" cy="25" r="4" fill="#fff" stroke="#36a902" strokeWidth="1.8" />
        <path
          d="M16 13.5L11 21.5M20 13.5l5 8M13 25h10"
          stroke="var(--accent)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    // Its own page (/settings/backups, src/client/pages/backups-settings.tsx). Owner only.
    id: "backups",
    title: "Backups",
    desc: "Restore points before updates, and download or restore a backup of your database",
    icon: (
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <ellipse
          cx="18"
          cy="10"
          rx="11"
          ry="4.5"
          fill="var(--accent-soft)"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path
          d="M7 10v16c0 2.5 4.9 4.5 11 4.5s11-2 11-4.5V10"
          stroke="var(--accent)"
          strokeWidth="1.8"
        />
        <path d="M7 18c0 2.5 4.9 4.5 11 4.5s11-2 11-4.5" stroke="var(--accent)" strokeWidth="1.6" />
        <circle cx="27" cy="27" r="5" fill="#fff" stroke="#36a902" strokeWidth="1.8" />
        <path
          d="M27 24.5V27l1.8 1.2"
          stroke="#36a902"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
];

/** Sections this member sees: Backups is for the owner only, Webhooks for owners and admins. */
function useVisibleSections(): SettingsSectionMeta[] {
  const session = useSession();
  const isOwner = session.state?.permissions.role === "owner";
  const isAdmin = (session.state?.permissions.level ?? 0) >= ROLE_DEFINITIONS.admin.level;
  return SECTIONS.filter(
    (s) => (s.id !== "backups" || isOwner) && (s.id !== "webhooks" || isAdmin),
  );
}

/* ============================================================================
 * Settings normalization
 * Fills missing values with neutral/empty defaults. Never put real business data here.
 * Secret fields come back from the server as "" plus a boolean `<field>Set` flag.
 * ========================================================================== */

type AllSettingsData = Record<string, Record<string, unknown>>;

type EmailProvider = "smtp" | "cloudflare" | "resend" | "postmark";
const EMAIL_PROVIDER_LABELS: Record<EmailProvider, string> = {
  smtp: "SMTP",
  cloudflare: "Cloudflare Email Service",
  resend: "Resend",
  postmark: "Postmark",
};
/** Labels in the Provider dropdown (the status pill uses the short labels above). */
const EMAIL_PROVIDER_OPTION_LABELS: Record<EmailProvider, string> = {
  smtp: "SMTP (works with almost any email provider)",
  cloudflare: "Cloudflare Email Service (no API key; Workers Paid plan)",
  resend: "Resend API",
  postmark: "Postmark API",
};
function emailProvider(v: unknown): EmailProvider {
  const p = String(v ?? "").toLowerCase();
  return p === "cloudflare" || p === "resend" || p === "postmark" ? p : "smtp";
}

/** Secret fields per settings section. They are write-only: "" (or missing) means unchanged, null clears. */
const SECRET_FIELDS: Record<string, string[]> = {
  emails: ["smtpPass", "apiKey"],
  payments: ["stripeSecretKey", "stripeWebhookSecret", "plaidSecret"],
};

/** Sections that are edited (and saved) through this page's generic settings form. */
const EDITABLE_SECTIONS = new Set([
  "business",
  "finance",
  "brand",
  "emails",
  "payments",
  "payment-options",
  "time-tracking",
  "recurring-templates",
  "accounting",
]);

/** Settings → Time Tracking → Track time as (the server accepts the same values). */
const TIME_ENTRY_FORMAT_OPTIONS = [
  { value: "duration", label: "Duration (hours and minutes)" },
  { value: "startEnd", label: "Start and end times" },
];

/** Settings → Time Tracking → Round time (minutes; the server accepts the same list). */
const TIME_ROUNDING_OPTIONS = [
  { value: "none", label: "Don't round (bill the exact time)" },
  { value: "1", label: "Up to the next minute" },
  { value: "5", label: "Up to the next 5 minutes" },
  { value: "6", label: "Up to the next 6 minutes (0.1 hour)" },
  { value: "10", label: "Up to the next 10 minutes" },
  { value: "15", label: "Up to the next 15 minutes" },
  { value: "30", label: "Up to the next 30 minutes" },
  { value: "60", label: "Up to the next hour" },
];

/** The {{placeholders}} invoice and estimate emails understand (server: EMAIL_TEMPLATE_VARIABLES). */

const s = (v: unknown, fallback = "") => (v === undefined || v === null ? fallback : String(v));

function useNormalizedSettings() {
  return useQuery({
    queryKey: ["settings"],
    queryFn: async () => {
      const raw = await apiGet<AllSettingsData>("/api/settings");
      const b = raw.business ?? {};
      const f = raw.finance ?? {};
      const br = raw.brand ?? {};
      const em = raw.emails ?? {};
      const p = raw.payments ?? {};
      const po = raw["payment-options"] ?? {};
      const tt = raw["time-tracking"] ?? {};
      const rt = raw["recurring-templates"] ?? {};
      const acc = raw.accounting ?? {};

      return {
        business: {
          name: s(b.name),
          contactName: s(b.contactName),
          email: s(b.email),
          businessPhone: s(b.businessPhone ?? b.phone),
          mobilePhone: s(b.mobilePhone),
          country: normalizeCountry(s(b.country)),
          address1: s(b.address1),
          address2: s(b.address2),
          city: s(b.city),
          province: s(b.province),
          postalCode: s(b.postalCode),
          timezone: s(b.timezone, browserTimeZone()),
          // The base currency is stored on the finance section (and the business row): show it here.
          baseCurrency: s(
            b.baseCurrency || b.currency || f.defaultCurrency || f.baseCurrencyCode,
          ).toUpperCase(),
          locale: s(b.locale),
          industry: s(b.industry),
        },
        finance: {
          fiscalYearEnd: s(f.fiscalYearEnd, "December 31"),
          taxNumber: s(f.taxNumber),
          showTaxNumberOnInvoices: f.showTaxNumberOnInvoices !== false,
        },
        brand: {
          accentColor: isValidHex(s(br.accentColor)) ? s(br.accentColor) : DEFAULT_ACCENT,
          template: s(br.template, "Modern"),
          font: s(br.font, "Modern"),
          // The logo lives on the business (business.logoFileSourceId), which PDFs and the portal read.
          logoId: s(b.logoFileSourceId),
          logoUrl: s(b.logoFileSourceId)
            ? `/api/files/${encodeURIComponent(s(b.logoFileSourceId))}/content`
            : "",
          showLogo: br.showLogo !== false,
        },
        emails: {
          replyToEmail: s(em.replyToEmail),
          // Empty: the built-in text in each client's language (src/shared/email-templates.ts).
          defaultSubject: resolveEmailTemplate(raw as Record<string, unknown>, "invoice").subject,
          defaultMessage: resolveEmailTemplate(raw as Record<string, unknown>, "invoice").body,
          defaultEstimateSubject: resolveEmailTemplate(raw as Record<string, unknown>, "estimate")
            .subject,
          defaultEstimateMessage: resolveEmailTemplate(raw as Record<string, unknown>, "estimate")
            .body,
          templates: savedTemplates(em),
          emailSignature: s(em.emailSignature),
          ccSelf: Boolean(em.ccSelf ?? false),
          attachPdf: em.attachPdf !== false,
          smtpHost: s(em.smtpHost),
          smtpPort: s(em.smtpPort),
          smtpUser: s(em.smtpUser),
          smtpPass: "",
          smtpFrom: s(em.smtpFrom),
          smtpPassSet: Boolean(em.smtpPassSet),
          provider: emailProvider(em.provider),
          apiKey: "",
          apiKeySet: Boolean(em.apiKeySet),
          /** Server-computed: true when the saved settings (or env vars) can actually send email. */
          configured: Boolean(em.configured),
        },
        payments: {
          stripe: p.stripe === true,
          stripeSecretKey: "",
          stripeWebhookSecret: "",
          stripePublishableKey: s(p.stripePublishableKey),
          paypal: p.paypal === true,
          paypalClientId: s(p.paypalClientId),
          paypalClientSecret: "",
          paypalClientSecretSet: Boolean(p.paypalClientSecretSet),
          paypalWebhookId: s(p.paypalWebhookId),
          paypalSandbox: p.paypalSandbox === true,
          /** Server-computed: PayPal is switched on with its credentials and webhook ID. */
          paypalConfigured: Boolean(p.paypalConfigured),
          plaidClientId: s(p.plaidClientId),
          plaidSecret: "",
          plaidEnv: s(p.plaidEnv) === "production" ? "production" : "sandbox",
          stripeSecretKeySet: Boolean(p.stripeSecretKeySet),
          stripeWebhookSecretSet: Boolean(p.stripeWebhookSecretSet),
          plaidSecretSet: Boolean(p.plaidSecretSet),
          /** Server-computed: Stripe is switched on and both secrets (Settings or Worker secrets) are set. */
          stripeConfigured: Boolean(p.stripeConfigured),
          stripeSecretKeyConfigured: Boolean(p.stripeSecretKeyConfigured),
          stripeWebhookSecretConfigured: Boolean(p.stripeWebhookSecretConfigured),
          stripeSecretsFromEnv: Boolean(p.stripeSecretsFromEnv),
          /** Server-computed: Plaid credentials exist (Settings or PLAID_* Worker vars). */
          plaidConfigured: Boolean(p.plaidConfigured),
        },
        "payment-options": {
          allowPartial: po.allowPartial === true,
          allowTips: po.allowTips === true,
        },
        "time-tracking": {
          roundTo: TIME_ROUNDING_OPTIONS.some((o) => o.value === s(tt.roundTo))
            ? s(tt.roundTo)
            : "none",
          entryFormat: tt.entryFormat === "startEnd" ? "startEnd" : "duration",
        },
        "recurring-templates": {
          autoApplyCredits: rt.autoApplyCredits !== false,
        },
        accounting: {
          financialLockDate: s(acc.financialLockDate).slice(0, 10),
        },
      };
    },
  });
}

type NormalizedSettings = NonNullable<ReturnType<typeof useNormalizedSettings>["data"]>;

/** The signed-in user, from the session endpoint. Field names are read defensively. */
type SessionUserInfo = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  timezone: string;
};

function useSessionUser() {
  return useQuery({
    queryKey: ["settings", "session-user"],
    queryFn: async (): Promise<SessionUserInfo | null> => {
      const res = await fetch("/api/auth/session", { credentials: "same-origin" });
      if (!res.ok) return null;
      const data = (await res.json()) as { user?: Record<string, unknown> | null };
      const u = data.user;
      if (!u) return null;
      return {
        firstName: s(u.firstName ?? u.first_name),
        lastName: s(u.lastName ?? u.last_name),
        email: s(u.email),
        phone: s(u.phone),
        timezone: s(u.timezone),
      };
    },
  });
}

/** Send JSON and surface the server's `error` message on failure. */
async function sendJson<T = unknown>(path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg =
      (data &&
      typeof data === "object" &&
      "error" in data &&
      typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : null) ?? `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function countryName(code: string): string {
  if (!code) return "";
  return countryOptions(code).find((o) => o.value === code)?.label ?? code;
}

function stripeConfigured(settings: NormalizedSettings | undefined) {
  return Boolean(settings?.payments.stripeConfigured);
}

/* ============================================================================
 * 1. SETTINGS HUB PAGE (`/settings`)
 * ========================================================================== */

export function SettingsPage() {
  const navigate = useNavigate();
  const sections = useVisibleSections();
  const toast = useToast();
  const { data: settings, isError } = useNormalizedSettings();
  const { data: taxes = [] } = useResourceList<Record<string, unknown>>("taxes");
  const [exportOpen, setExportOpen] = useState(false);

  const sectionSummary = (id: string): string => {
    if (!settings) return "";
    switch (id) {
      case "business": {
        const where = [settings.business.city, settings.business.province]
          .filter(Boolean)
          .join(", ");
        if (!settings.business.name) return "Not set up yet";
        return where ? `${settings.business.name} · ${where}` : settings.business.name;
      }
      case "finance": {
        const taxLabel =
          taxes.length === 0
            ? "No taxes configured"
            : `${taxes.length} ${taxes.length === 1 ? "tax" : "taxes"}`;
        return settings.business.baseCurrency
          ? `${taxLabel} · ${settings.business.baseCurrency}`
          : taxLabel;
      }
      case "brand":
        return `${settings.brand.template} · ${settings.brand.accentColor}`;
      case "emails":
        if (!settings.emails.configured) return "Email not configured";
        return settings.emails.provider === "smtp"
          ? `SMTP: ${settings.emails.smtpHost}`
          : `${EMAIL_PROVIDER_LABELS[settings.emails.provider]} configured`;
      case "payments":
        return stripeConfigured(settings) ? "Stripe configured" : "Not connected";
      case "payment-options": {
        const on = [
          settings["payment-options"].allowPartial ? "Partial payments" : "",
          settings["payment-options"].allowTips ? "Tips" : "",
        ].filter(Boolean);
        return on.length ? on.join(" · ") : "Clients pay the full balance";
      }
      case "time-tracking":
        return [
          settings["time-tracking"].entryFormat === "startEnd" ? "Start and end times" : "Duration",
          settings["time-tracking"].roundTo === "none"
            ? "Exact time"
            : `Rounded up to ${settings["time-tracking"].roundTo} min`,
        ].join(" · ");
      case "recurring-templates":
        return settings["recurring-templates"].autoApplyCredits
          ? "Client credit applied automatically"
          : "Client credit not applied";
      case "accounting":
        return settings.accounting.financialLockDate
          ? `Books locked through ${settings.accounting.financialLockDate}`
          : "Books not locked";
      default:
        return "";
    }
  };

  const handleSettingsExport = () => {
    if (!settings) return;
    // Secrets are never sent to the browser, so the export can't contain them. Strip the "is set" flags too.
    const redacted = JSON.parse(JSON.stringify(settings)) as Record<
      string,
      Record<string, unknown>
    >;
    for (const [section, keys] of Object.entries(SECRET_FIELDS)) {
      for (const k of keys) {
        if (redacted[section]) {
          delete redacted[section][k];
          delete redacted[section][`${k}Set`];
        }
      }
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      app: APP_NAME,
      organization: settings.business.name,
      settings: redacted,
      taxes,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "freshbos-settings-export.json";
    a.click();
    URL.revokeObjectURL(url);
    toast("Downloaded settings export", "success");
    setExportOpen(false);
  };

  return (
    <div style={{ maxWidth: 1080, margin: "0 auto", paddingBottom: 48 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 24,
        }}
      >
        <h1
          style={{
            fontSize: 28,
            fontWeight: 700,
            color: "#18294a",
            margin: 0,
            letterSpacing: "-0.02em",
          }}
        >
          Settings
        </h1>
      </div>

      {isError ? (
        <div className="card pad" style={{ marginBottom: 20, color: "#b91c1c" }}>
          Couldn't load settings. Check that the server is running and try again.
        </div>
      ) : null}

      <div className="settings-hub-grid">
        {sections.map((s) => {
          const summary = sectionSummary(s.id);
          return (
            <div
              key={s.id}
              role="link"
              tabIndex={0}
              onClick={() => navigate({ to: `/settings/${s.id}` })}
              onKeyDown={(e) => {
                if (e.key === "Enter") navigate({ to: `/settings/${s.id}` });
              }}
              style={{
                background: "#fff",
                border: "1px solid #d5dbe1",
                borderRadius: 8,
                padding: "20px 24px",
                display: "flex",
                alignItems: "flex-start",
                gap: 16,
                cursor: "pointer",
                boxShadow: "0 1px 2px rgba(24,41,74,0.04)",
                transition: "border-color 0.15s ease, box-shadow 0.15s ease",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "var(--accent)";
                e.currentTarget.style.boxShadow = "0 4px 12px rgba(0, 117, 221, 0.08)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "#d5dbe1";
                e.currentTarget.style.boxShadow = "0 1px 2px rgba(24,41,74,0.04)";
              }}
            >
              <div style={{ flexShrink: 0, marginTop: 2 }}>{s.icon}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <h3
                    style={{
                      fontSize: 16,
                      fontWeight: 700,
                      color: "var(--accent)",
                      margin: "0 0 4px",
                    }}
                  >
                    {s.title}
                  </h3>
                </div>
                <p style={{ fontSize: 13.5, color: "#556b82", margin: 0, lineHeight: 1.45 }}>
                  {s.desc}
                </p>
                {summary ? (
                  <div
                    style={{
                      marginTop: 10,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: "#36475a",
                      background: "#f4f6f8",
                      padding: "2px 8px",
                      borderRadius: 4,
                    }}
                  >
                    {s.id === "brand" && settings?.brand?.accentColor ? (
                      <span
                        style={{
                          width: 10,
                          height: 10,
                          borderRadius: "50%",
                          background: settings.brand.accentColor,
                          display: "inline-block",
                        }}
                      />
                    ) : null}
                    {summary}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      <div
        style={{
          marginTop: 28,
          paddingTop: 18,
          borderTop: "1px solid #e2e7ed",
          fontSize: 13,
          color: "#556b82",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <span>
          Want a copy of your configuration?{" "}
          <button
            type="button"
            onClick={() => setExportOpen(true)}
            style={{
              background: "none",
              border: "none",
              color: "var(--accent)",
              fontWeight: 600,
              cursor: "pointer",
              padding: 0,
            }}
          >
            Export settings
          </button>
        </span>
        {settings?.business.name ? (
          <span style={{ color: "#8c9bab", fontSize: 12 }}>{settings.business.name}</span>
        ) : null}
      </div>

      {exportOpen && (
        <Modal
          onClose={() => setExportOpen(false)}
          title="Export settings"
          footer={
            <>
              <button type="button" className="btn" onClick={() => setExportOpen(false)}>
                Close
              </button>
              <button
                type="button"
                className="btn primary"
                style={{ background: "#36a902", borderColor: "#2d8f02", color: "#fff" }}
                onClick={handleSettingsExport}
                disabled={!settings}
              >
                <Download size={14} /> Download settings JSON
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <p style={{ margin: 0, fontSize: 13.5, color: "#415364", lineHeight: 1.5 }}>
              Download your business configuration, brand theme, email templates and sales taxes as
              JSON. Secrets (SMTP password, API keys) are never included.
            </p>
            <p style={{ margin: 0, fontSize: 13, color: "#8a4b00", lineHeight: 1.5 }}>
              This is <strong>not</strong> a full backup: invoices, clients, expenses and other
              records are not included. To back up everything, copy your database file.
            </p>
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #d5dbe1",
                borderRadius: 6,
                padding: "12px 14px",
                fontSize: 12.5,
                color: "#36475a",
              }}
            >
              <div>• Business: {settings?.business.name || "Not set"}</div>
              <div>• Sales taxes configured: {taxes.length}</div>
              <div>
                • Online payments:{" "}
                {stripeConfigured(settings) ? "Stripe configured" : "Not connected"}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ============================================================================
 * 2. SETTINGS DETAIL PAGE (`/settings/$section`)
 * ========================================================================== */

const EXTRA_META: Record<string, { title: string; desc: string }> = {
  profile: {
    title: "Account Profile & Security",
    desc: "Manage your personal profile and password",
  },
  billing: {
    title: "Billing",
    desc: `${APP_NAME} is self-hosted: there is no subscription`,
  },
};

const MAX_LOGO_BYTES = 2 * 1024 * 1024;
// SVG is not accepted: the server rejects it on upload (it can carry script).
const LOGO_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Replace every {{var}} occurrence in a template. */
function fillTemplate(template: string, vars: Record<string, string>) {
  let out = template;
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{{${k}}}`, v);
  return out;
}

export function SettingsDetailPage() {
  const sections = useVisibleSections();
  const { section } = useParams({ strict: false }) as { section: string };
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();

  const { data: allSettings, isLoading, isError } = useNormalizedSettings();
  const { data: sessionUser } = useSessionUser();
  const save = useSaveSettings(section);

  const [form, setForm] = useState<Record<string, unknown>>({});
  // Only (re)initialize the form when the section changes or data first arrives, so refetches don't wipe edits.
  const loadedSectionRef = useRef<string | null>(null);

  const { data: taxesRaw = [], isLoading: taxesLoading } =
    useResourceList<Record<string, unknown>>("taxes");
  const createTax = useCreateResource("taxes");
  const updateTax = useUpdateResource("taxes");
  const deleteTax = useDeleteResource("taxes");

  const [taxModalOpen, setTaxModalOpen] = useState(false);
  const [editingTaxId, setEditingTaxId] = useState<string | null>(null);
  const emptyTaxForm = {
    name: "",
    rate: "",
    number: "",
    compound: false,
    accountSourceId: "",
    /** "" follows the business setting; "yes"/"no" is this tax's own Recoverable setting. */
    recoverable: "" as "" | "yes" | "no",
  };
  const [taxForm, setTaxForm] = useState(emptyTaxForm);
  const taxAccountOptions = useAccountMappingOptions("liability", "Sales tax");
  const [savingTax, setSavingTax] = useState(false);

  const [sendingTestEmail, setSendingTestEmail] = useState(false);

  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);

  useEffect(() => {
    if (!allSettings) return;
    if (loadedSectionRef.current === section) return;
    loadedSectionRef.current = section;
    const data = (allSettings as unknown as Record<string, Record<string, unknown>>)[section];
    setForm(data ? { ...data } : {});
  }, [allSettings, section]);

  const taxes = useMemo(() => {
    return taxesRaw.map((t) => ({
      id: String(t.sourceId ?? t.id ?? t.taxId ?? ""),
      name: String(t.name ?? t.title ?? ""),
      rate: Number(t.rate ?? t.amount ?? 0),
      number: String(t.number ?? t.taxNumber ?? ""),
      compound: Boolean(t.compound ?? false),
      accountSourceId: String(t.accountSourceId ?? ""),
      recoverable: (t.recoverable === null || t.recoverable === undefined
        ? ""
        : t.recoverable
          ? "yes"
          : "no") as "" | "yes" | "no",
      recoverableDefault: t.recoverableDefault !== false,
      raw: t,
    }));
  }, [taxesRaw]);

  if (isLoading) return <Loading />;

  const meta =
    SECTIONS.find((s) => s.id === section) ??
    (section in EXTRA_META ? { id: section, ...EXTRA_META[section], icon: null } : undefined);
  const editable = EDITABLE_SECTIONS.has(section);
  const set = (k: string) => (v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const str = (k: string) => (form[k] === null || form[k] === undefined ? "" : String(form[k]));
  const bool = (k: string) => Boolean(form[k]);

  const validate = (): string | null => {
    const emailFields: Record<string, string[]> = {
      business: ["email"],
      emails: ["replyToEmail", "smtpFrom"],
    };
    for (const k of emailFields[section] ?? []) {
      const v = str(k).trim();
      if (v && !isValidEmail(v)) return `"${v}" is not a valid email address`;
    }
    if (section === "brand" && !isValidHex(str("accentColor")))
      return "Accent colour must be a hex value like #0075dd";
    if (section === "payments") {
      const key = str("stripeSecretKey").trim();
      if (key && !/^(sk|rk)_(live|test)_[A-Za-z0-9_]{4,}$/.test(key)) {
        return "That isn't a Stripe secret key: it starts with sk_live_ or sk_test_ (or rk_ for a restricted key).";
      }
      const hook = str("stripeWebhookSecret").trim();
      if (hook && !/^whsec_[A-Za-z0-9_+/=]{4,}$/.test(hook)) {
        return "That isn't a Stripe webhook signing secret: it starts with whsec_.";
      }
    }
    if (section === "emails") {
      const templates = (form.templates ?? {}) as EmailTemplateForm["templates"];
      for (const [id, t] of Object.entries(templates)) {
        const replyTo = t?.replyTo?.trim();
        if (replyTo && !isValidEmail(replyTo))
          return `${emailTemplateType(id as EmailTemplateId).label} email: "${replyTo}" is not a valid email address`;
      }
    }
    if (section === "emails" && emailProvider(form.provider) === "smtp" && str("smtpPort")) {
      const port = Number(str("smtpPort"));
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        return "SMTP port must be a number between 1 and 65535";
    }
    return null;
  };

  const doSave = async () => {
    if (!editable) return;
    const problem = validate();
    if (problem) {
      toast(problem, "error");
      return;
    }
    const payload: Record<string, unknown> = { ...form };
    // Secrets are write-only: "" means unchanged (omit it), null clears it. Never send the "is set" flags back.
    for (const k of SECRET_FIELDS[section] ?? []) {
      delete payload[`${k}Set`];
      if (payload[k] === "" || payload[k] === undefined) delete payload[k];
    }
    if (section === "emails") delete payload.configured; // server-computed, read-only
    if (section === "payments") {
      for (const k of [
        "stripeConfigured",
        "stripeSecretKeyConfigured",
        "stripeWebhookSecretConfigured",
        "stripeSecretsFromEnv",
        "paypalConfigured",
        "paypalCredentialsConfigured",
        "paypalWebhookIdConfigured",
        "plaidConfigured",
        "plaidEnvironment",
      ]) {
        delete payload[k]; // server-computed, read-only
      }
    }
    if (section === "brand") {
      // The logo is saved on the business when uploaded; don't mirror it into brand settings.
      delete payload.logoId;
      delete payload.logoUrl;
    }
    if (section === "emails" && payload.smtpPort !== undefined && payload.smtpPort !== "") {
      payload.smtpPort = Number(payload.smtpPort);
    }
    try {
      await save.mutateAsync(payload);
      loadedSectionRef.current = null; // re-sync the form (and secret flags) from the saved server state
      await qc.invalidateQueries({ queryKey: ["settings"] });
      await qc.invalidateQueries({ queryKey: ["business-profile"] });
      await qc.invalidateQueries({ queryKey: ["auth-session"] });
      toast(`${meta?.title ?? "Settings"} saved`, "success");
    } catch (e) {
      toast(`Couldn't save settings: ${errMsg(e)}`, "error");
    }
  };

  /* ---- Tax Modal Handlers ---- */
  const openCreateTax = () => {
    setEditingTaxId(null);
    setTaxForm(emptyTaxForm);
    setTaxModalOpen(true);
  };

  const openEditTax = (t: (typeof taxes)[number]) => {
    setEditingTaxId(t.id);
    setTaxForm({
      name: t.name,
      rate: String(t.rate),
      number: t.number,
      compound: t.compound,
      accountSourceId: t.accountSourceId,
      recoverable: t.recoverable,
    });
    setTaxModalOpen(true);
  };

  const handleSaveTax = async () => {
    if (!taxForm.name.trim()) {
      toast("Tax name is required", "error");
      return;
    }
    const rateNum = Number(taxForm.rate);
    if (taxForm.rate.trim() === "" || !Number.isFinite(rateNum) || rateNum < 0 || rateNum > 100) {
      toast("Tax rate must be a number between 0 and 100", "error");
      return;
    }
    const payload = {
      name: taxForm.name.trim(),
      rate: rateNum,
      amount: String(rateNum),
      number: taxForm.number.trim() || null,
      taxNumber: taxForm.number.trim() || null,
      compound: taxForm.compound,
      recoverable: taxForm.recoverable === "" ? null : taxForm.recoverable === "yes",
      // Only sent when the chart of accounts can be read (the list of accounts loaded).
      ...(taxAccountOptions.length > 0 ? { accountSourceId: taxForm.accountSourceId || null } : {}),
    };
    setSavingTax(true);
    try {
      if (editingTaxId) {
        await updateTax.mutateAsync({ sourceId: editingTaxId, body: payload });
        toast(`Updated tax "${payload.name}"`, "success");
      } else {
        await createTax.mutateAsync(payload);
        toast(`Added tax "${payload.name}" (${rateNum}%)`, "success");
      }
      setTaxModalOpen(false);
    } catch (e) {
      toast(`Couldn't save tax: ${errMsg(e)}`, "error");
    } finally {
      setSavingTax(false);
    }
  };

  const handleDeleteTax = async (t: (typeof taxes)[number]) => {
    if (
      !window.confirm(
        `Delete the tax "${t.name}"? Existing invoices keep their tax lines, but it can't be picked any more.`,
      )
    )
      return;
    try {
      await deleteTax.mutateAsync(t.id);
      toast(`Deleted tax "${t.name}"`, "default");
    } catch (e) {
      toast(`Couldn't delete tax: ${errMsg(e)}`, "error");
    }
  };

  /* ---- Logo Upload Handler ---- */
  // The logo is stored on the business settings right away (not with the Brand form's Save button).
  const saveBusinessLogo = async (logoFileSourceId: string) => {
    await sendJson("/api/settings/business", "PUT", { logoFileSourceId });
    await qc.invalidateQueries({ queryKey: ["business-profile"] });
    await qc.invalidateQueries({ queryKey: ["settings"] });
  };
  const handleRemoveLogo = async () => {
    if (!window.confirm("Remove your logo from all documents?")) return;
    try {
      await saveBusinessLogo("");
      setForm((f) => ({ ...f, logoId: "", logoUrl: "" }));
      toast("Logo removed", "success");
    } catch (e) {
      toast(`Couldn't remove logo: ${errMsg(e)}`, "error");
    }
  };

  const handleLogoFileChange = async (file: File | null) => {
    if (!file) return;
    if (!LOGO_TYPES.includes(file.type)) {
      toast("Logo must be a PNG, JPEG, GIF or WebP image", "error");
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      toast("Logo must be smaller than 2 MB", "error");
      return;
    }
    setUploadingLogo(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("entityType", "business");
      const res = await fetch("/api/files/upload", {
        method: "POST",
        body: fd,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error || `Upload failed (${res.status})`);
      }
      // The response's data is the files row: use its sourceId (data.id is the numeric row id).
      const uploaded = (await res.json()) as { data?: { sourceId?: string } };
      const id = uploaded.data?.sourceId;
      if (!id) throw new Error("Upload response had no file id");
      await saveBusinessLogo(id);
      setForm((f) => ({
        ...f,
        logoId: id,
        logoUrl: `/api/files/${encodeURIComponent(id)}/content`,
        showLogo: true,
      }));
      toast(`Logo updated`, "success");
    } catch (e) {
      toast(`Couldn't upload logo: ${errMsg(e)}`, "error");
    } finally {
      setUploadingLogo(false);
      if (logoInputRef.current) logoInputRef.current.value = "";
    }
  };

  /* ---- Send Test Email Handler ---- */
  const handleSendTestEmail = async () => {
    const recipient = sessionUser?.email || allSettings?.business.email || "";
    if (!recipient) {
      toast(
        "Add an email to your profile or business first, so we know where to send the test.",
        "error",
      );
      return;
    }
    setSendingTestEmail(true);
    try {
      const companyName = allSettings?.business.name || APP_NAME;
      await sendJson("/api/emails/send", "POST", {
        entityType: "custom",
        to: [recipient],
        subject: `Test email from ${companyName}`,
        body: fillTemplate(
          `This is a test email from ${APP_NAME}. If you're reading it, your outgoing email settings work.\n\n--\n${str("emailSignature")}`,
          { company_name: companyName },
        ),
        attachPdf: false,
      });
      await qc.invalidateQueries({ queryKey: ["resources", "sentEmails"] });
      toast(`Sent a test email to ${recipient}`, "success");
    } catch (e) {
      toast(`Test email failed: ${errMsg(e)}`, "error");
    } finally {
      setSendingTestEmail(false);
    }
  };

  const sectionHeading = (title: string, desc?: string) => (
    <>
      <h3 style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: "0 0 4px" }}>
        {title}
      </h3>
      {desc ? <p style={{ fontSize: 13, color: "#556b82", margin: "0 0 16px" }}>{desc}</p> : null}
    </>
  );

  const renderSectionContent = () => {
    switch (section) {
      case "business":
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div>
              {sectionHeading(
                "Company & Contact Details",
                "Displayed on your invoices, estimates, and client portal communications.",
              )}
              <div className="form-grid">
                <TextField
                  label="Business Name"
                  value={str("name")}
                  onChange={set("name")}
                  placeholder="Acme Inc."
                />
                <TextField
                  label="Primary Contact Name"
                  value={str("contactName")}
                  onChange={set("contactName")}
                  placeholder="Jane Doe"
                />
                <TextField
                  label="Contact Email"
                  value={str("email")}
                  onChange={set("email")}
                  type="email"
                  placeholder="jane@example.com"
                />
                <TextField
                  label="Business Phone"
                  value={str("businessPhone")}
                  onChange={set("businessPhone")}
                />
                <TextField
                  label="Mobile Phone"
                  value={str("mobilePhone")}
                  onChange={set("mobilePhone")}
                />
                <TextField
                  label="Industry"
                  value={str("industry")}
                  onChange={set("industry")}
                  placeholder="e.g. Consulting"
                />
              </div>
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: "4px 0" }} />

            <div>
              {sectionHeading(
                "Business Address",
                "Used on tax documents, client invoices, and expense reports.",
              )}
              <div className="form-grid">
                <TextField
                  label="Street Address Line 1"
                  value={str("address1")}
                  onChange={set("address1")}
                />
                <TextField
                  label="Street Address Line 2"
                  value={str("address2")}
                  onChange={set("address2")}
                />
                <TextField label="City" value={str("city")} onChange={set("city")} />
                <TextField
                  label="Province / State / Region"
                  value={str("province")}
                  onChange={set("province")}
                />
                <TextField
                  label="Postal / Zip Code"
                  value={str("postalCode")}
                  onChange={set("postalCode")}
                />
                <Field label="Country">
                  <Select
                    value={str("country")}
                    options={countryOptions(str("country"))}
                    onChange={set("country")}
                    placeholder="Select a country…"
                    searchable
                  />
                </Field>
              </div>
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: "4px 0" }} />

            <div>
              {sectionHeading("Regional & Formatting Preferences")}
              <div className="form-grid" style={{ marginTop: 12 }}>
                <Field label="Business Time Zone">
                  <Select
                    value={str("timezone")}
                    options={timeZoneOptions(str("timezone"))}
                    onChange={set("timezone")}
                    searchable
                  />
                </Field>
                <Field label="Base Currency">
                  <Select
                    value={str("baseCurrency")}
                    options={currencyOptions(str("baseCurrency"))}
                    onChange={set("baseCurrency")}
                    placeholder="Select a currency…"
                    searchable
                  />
                </Field>
                <Field
                  label="Number & Date Format"
                  hint="How amounts and dates are written on screen and on documents."
                >
                  <Select
                    value={str("locale")}
                    options={withCurrentOption(localeOptions(), str("locale"))}
                    onChange={set("locale")}
                    placeholder="Select a format…"
                    searchable
                  />
                </Field>
              </div>
            </div>
          </div>
        );

      case "finance": {
        const fiscalEnd = parseFiscalYearEnd(str("fiscalYearEnd"));
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <div>
              {sectionHeading(
                "Financial Preferences",
                "Configure your fiscal year and the tax registration shown on invoices. Your base currency is set in Basic Information.",
              )}
              <div className="form-grid">
                <Field label="Fiscal Year End">
                  <div style={{ display: "flex", gap: 8 }}>
                    <div style={{ flex: 2 }}>
                      <Select
                        value={fiscalEnd.month}
                        options={fiscalMonthOptions()}
                        onChange={(m) => {
                          const maxDay = fiscalDayOptions(m).length;
                          set("fiscalYearEnd")(`${m} ${Math.min(fiscalEnd.day, maxDay)}`);
                        }}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <Select
                        value={String(fiscalEnd.day)}
                        options={fiscalDayOptions(fiscalEnd.month)}
                        onChange={(d) => set("fiscalYearEnd")(`${fiscalEnd.month} ${d}`)}
                      />
                    </div>
                  </div>
                </Field>
                <TextField
                  label="Tax Registration Number"
                  value={str("taxNumber")}
                  onChange={set("taxNumber")}
                  placeholder="e.g. VAT / GST / sales tax ID"
                />
                <Field label="Show Tax Number on Invoices">
                  <div style={{ paddingTop: 6 }}>
                    <Toggle
                      checked={bool("showTaxNumberOnInvoices")}
                      onChange={set("showTaxNumberOnInvoices")}
                    />
                  </div>
                </Field>
              </div>
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 12,
                }}
              >
                <div>
                  <h3
                    style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: "0 0 2px" }}
                  >
                    Sales Taxes ({taxes.length})
                  </h3>
                  <p style={{ fontSize: 13, color: "#556b82", margin: 0 }}>
                    Manage tax rates available on invoices, estimates, expenses, and billable items.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn primary"
                  style={{ background: "#36a902", borderColor: "#2d8f02", color: "#fff" }}
                  onClick={openCreateTax}
                >
                  <Plus size={15} /> Add Tax
                </button>
              </div>

              <LockedSettingsNote style={{ marginBottom: 12 }} />

              <div
                style={{
                  border: "1px solid #d5dbe1",
                  borderRadius: 8,
                  overflow: "hidden",
                  background: "#fff",
                }}
              >
                {taxes.length === 0 ? (
                  <div
                    style={{
                      padding: "28px 16px",
                      textAlign: "center",
                      fontSize: 13.5,
                      color: "#556b82",
                    }}
                  >
                    {taxesLoading ? (
                      "Loading taxes…"
                    ) : (
                      <>
                        No taxes configured yet. Add the sales tax, VAT or GST rates you charge so
                        they can be applied to invoices and expenses.
                      </>
                    )}
                  </div>
                ) : (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13.5 }}>
                    <thead>
                      <tr
                        style={{
                          background: "#f8fafc",
                          borderBottom: "2px solid #d5dbe1",
                          textAlign: "left",
                        }}
                      >
                        <th style={{ padding: "10px 14px", color: "#18294a", fontWeight: 700 }}>
                          Tax Name
                        </th>
                        <th style={{ padding: "10px 14px", color: "#18294a", fontWeight: 700 }}>
                          Registration Number
                        </th>
                        <th
                          style={{
                            padding: "10px 14px",
                            color: "#18294a",
                            fontWeight: 700,
                            textAlign: "right",
                          }}
                        >
                          Rate (%)
                        </th>
                        <th style={{ padding: "10px 14px", width: 100 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {taxes.map((t) => (
                        <tr key={t.id} style={{ borderBottom: "1px solid #e6ebf0" }}>
                          <td style={{ padding: "10px 14px", fontWeight: 600, color: "#18294a" }}>
                            {t.name}
                            {t.compound ? (
                              <span
                                style={{
                                  marginLeft: 8,
                                  fontSize: 11,
                                  background: "var(--accent-soft)",
                                  color: "var(--accent)",
                                  padding: "2px 6px",
                                  borderRadius: 4,
                                }}
                              >
                                Compound
                              </span>
                            ) : null}
                          </td>
                          <td
                            style={{
                              padding: "10px 14px",
                              color: "#556b82",
                              fontFamily: "monospace",
                              fontSize: 12.5,
                            }}
                          >
                            {t.number || "—"}
                          </td>
                          <td
                            style={{
                              padding: "10px 14px",
                              textAlign: "right",
                              fontWeight: 600,
                              color: "#18294a",
                            }}
                          >
                            {t.rate}%
                          </td>
                          <td style={{ padding: "10px 14px", textAlign: "right" }}>
                            <div style={{ display: "inline-flex", gap: 6 }}>
                              <button
                                type="button"
                                className="ui-row-action-btn"
                                title="Edit tax"
                                onClick={() => openEditTax(t)}
                              >
                                <Edit2 size={13} />
                              </button>
                              <button
                                type="button"
                                className="ui-row-action-btn danger"
                                title="Delete tax"
                                onClick={() => handleDeleteTax(t)}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        );
      }

      case "brand": {
        const rawAccent = str("accentColor");
        const accentColor = isValidHex(rawAccent) ? rawAccent : DEFAULT_ACCENT;
        const template = str("template") || "Modern";
        const fontChoice = str("font") || "Modern";
        const showLogo = form.showLogo !== false;
        const logoUrl = str("logoUrl");
        const fontFamily =
          fontChoice === "Classic"
            ? "Georgia, 'Times New Roman', serif"
            : fontChoice === "Mono"
              ? "'JetBrains Mono', monospace"
              : "var(--font-sans)";

        const SWATCHES = [
          DEFAULT_ACCENT,
          "#592888",
          "#18294a",
          "#36a902",
          "#0d9488",
          "#e11d48",
          "#d97706",
          "#111827",
        ];
        const biz = allSettings?.business;
        const firstTax = taxes[0];
        const today = new Date();
        const due = new Date(today.getTime() + 30 * 86_400_000);
        const isoDate = (d: Date) => d.toISOString().slice(0, 10);

        return (
          <div className="settings-brand-layout">
            <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #d5dbe1",
                  borderRadius: 8,
                  padding: 16,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700, color: "#18294a", marginBottom: 10 }}>
                  Company Logo
                </div>
                <div
                  style={{
                    background: "#fff",
                    border: "1px dashed #b8c4d0",
                    borderRadius: 8,
                    padding: 16,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 12,
                  }}
                >
                  {logoUrl ? (
                    <img
                      src={logoUrl}
                      alt="Company logo"
                      style={{ maxHeight: 72, maxWidth: 180, objectFit: "contain" }}
                    />
                  ) : (
                    <div
                      style={{
                        fontSize: 12.5,
                        color: "#8c9bab",
                        padding: "16px 0",
                        textAlign: "center",
                      }}
                    >
                      No logo yet. Upload a PNG, JPEG, GIF or WebP (max 2 MB).
                    </div>
                  )}
                  <input
                    ref={logoInputRef}
                    type="file"
                    accept={LOGO_TYPES.join(",")}
                    style={{ display: "none" }}
                    onChange={(e) => handleLogoFileChange(e.target.files?.[0] ?? null)}
                  />
                  <div
                    style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}
                  >
                    <button
                      type="button"
                      className="btn sm"
                      disabled={uploadingLogo}
                      onClick={() => logoInputRef.current?.click()}
                    >
                      <Upload size={13} />{" "}
                      {uploadingLogo ? "Uploading…" : logoUrl ? "Replace Logo" : "Upload Logo"}
                    </button>
                    {logoUrl ? (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => void handleRemoveLogo()}
                      >
                        Remove logo
                      </button>
                    ) : null}
                  </div>
                </div>
                <div
                  style={{
                    marginTop: 12,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span style={{ fontSize: 13, color: "#36475a", fontWeight: 500 }}>
                    Show Logo on Documents
                  </span>
                  <Toggle
                    checked={showLogo}
                    onChange={set("showLogo")}
                    ariaLabel="Show Logo on Documents"
                  />
                </div>
              </div>

              <div>
                <div style={{ fontSize: 13, fontWeight: 700, color: "#18294a", marginBottom: 8 }}>
                  Template Style
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
                  {(["Modern", "Classic", "Simple"] as const).map((tpl) => {
                    const active = template === tpl;
                    return (
                      <button
                        key={tpl}
                        type="button"
                        onClick={() => set("template")(tpl)}
                        style={{
                          padding: "10px 8px",
                          borderRadius: 6,
                          border: active ? `2px solid ${accentColor}` : "1px solid #d5dbe1",
                          background: active ? "#f8fafc" : "#fff",
                          cursor: "pointer",
                          fontWeight: active ? 700 : 500,
                          fontSize: 13,
                          color: "#18294a",
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "center",
                          gap: 6,
                        }}
                      >
                        <div
                          style={{
                            width: "100%",
                            height: 28,
                            borderRadius: 3,
                            background: "#f1f5f9",
                            borderTop:
                              tpl === "Modern"
                                ? `5px solid ${accentColor}`
                                : tpl === "Classic"
                                  ? `2px solid ${accentColor}`
                                  : "1px solid #cbd5e1",
                          }}
                        />
                        {tpl}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 13, fontWeight: 700, color: "#18294a", marginBottom: 8 }}>
                  Theme Accent Color
                </div>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                    marginBottom: 10,
                  }}
                >
                  {SWATCHES.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => set("accentColor")(hex)}
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: "50%",
                        background: hex,
                        border:
                          accentColor.toLowerCase() === hex.toLowerCase()
                            ? "3px solid #18294a"
                            : "2px solid #fff",
                        boxShadow: "0 0 0 1px #cbd5e1",
                        cursor: "pointer",
                      }}
                      title={hex}
                      aria-label={`Use accent colour ${hex}`}
                    />
                  ))}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <input
                    type="color"
                    value={accentColor}
                    onChange={(e) => set("accentColor")(e.target.value)}
                    style={{
                      width: 44,
                      height: 36,
                      border: "1px solid #d5dbe1",
                      borderRadius: 6,
                      padding: 2,
                      background: "#fff",
                      cursor: "pointer",
                    }}
                  />
                  <input
                    type="text"
                    className="input"
                    value={rawAccent}
                    onChange={(e) => set("accentColor")(e.target.value.trim())}
                    style={{
                      fontFamily: "monospace",
                      width: 120,
                      borderColor: isValidHex(rawAccent) ? undefined : "#dc2626",
                    }}
                    placeholder={DEFAULT_ACCENT}
                    aria-invalid={!isValidHex(rawAccent)}
                  />
                </div>
                {!isValidHex(rawAccent) ? (
                  <div style={{ fontSize: 12, color: "#dc2626", marginTop: 6 }}>
                    Use a 6-digit hex colour, e.g. #0075dd
                  </div>
                ) : null}
              </div>

              <Field label="Heading & Body Font">
                <Select
                  value={fontChoice}
                  options={[
                    { value: "Modern", label: "Modern (Helvetica / Inter)" },
                    { value: "Classic", label: "Classic (Georgia Serif)" },
                    { value: "Mono", label: "Monospace (JetBrains Mono)" },
                  ]}
                  onChange={set("font")}
                />
              </Field>
            </div>

            <div>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 700,
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "#556b82",
                  marginBottom: 10,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <span>Preview with sample data ({template})</span>
                <span style={{ color: accentColor, fontFamily: "monospace" }}>{accentColor}</span>
              </div>

              <div style={{ fontFamily }}>
                <PaperDocumentSheet
                  data={{
                    type: "invoice",
                    documentNumber: "0000001",
                    issueDate: isoDate(today),
                    dueDate: isoDate(due),
                    currencyCode: biz?.baseCurrency || undefined,
                    accentColor,
                    templateStyle:
                      (template.toLowerCase() as "modern" | "classic" | "simple") || "modern",
                    fontFamily:
                      fontChoice === "Classic" ? "serif" : fontChoice === "Mono" ? "mono" : "sans",
                    styleOverride: true,
                    company: {
                      name: biz?.name || "Your Business Name",
                      ownerName: biz?.contactName ?? "",
                      phone: biz?.businessPhone ?? "",
                      email: biz?.email ?? "",
                      street: biz?.address1 ?? "",
                      cityProvincePostal: [biz?.city, biz?.province, biz?.postalCode]
                        .filter(Boolean)
                        .join(", "),
                      country: countryName(biz?.country ?? ""),
                      taxNumber:
                        allSettings?.finance.showTaxNumberOnInvoices === false
                          ? ""
                          : (allSettings?.finance.taxNumber ?? ""),
                      logoUrl: showLogo ? logoUrl : "",
                    },
                    client: {
                      organization: "Example Client Inc.",
                      contactName: "Alex Example",
                      email: "client@example.com",
                    },
                    lines: [
                      {
                        name: "Sample Service",
                        description: "Example line item",
                        rate: 1000,
                        qty: 1,
                        ...(firstTax
                          ? { taxName1: firstTax.name, taxPercent1: firstTax.rate }
                          : {}),
                      },
                    ],
                    notes: "Thanks for your business!",
                  }}
                />
              </div>
            </div>
          </div>
        );
      }

      case "emails": {
        const provider = emailProvider(form.provider);
        const isSmtp = provider === "smtp";
        const passSet = bool("smtpPassSet") && form.smtpPass !== null;
        // "configured" reflects what is saved on the server (including env vars), not unsaved edits.
        const configured = Boolean(allSettings?.emails.configured);
        const savedProvider = allSettings?.emails.provider ?? "smtp";
        const PROVIDER_OPTIONS = (Object.keys(EMAIL_PROVIDER_LABELS) as EmailProvider[]).map(
          (value) => ({
            value,
            label: EMAIL_PROVIDER_OPTION_LABELS[value],
          }),
        );
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
            <div
              style={{
                border: "1px solid #d5dbe1",
                borderRadius: 10,
                padding: 20,
                background: "#f8fafc",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 16,
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <h3 style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: 0 }}>
                      Outgoing Email
                    </h3>
                    <StatusPill tone={configured ? "ok" : "warn"}>
                      {configured
                        ? `Configured (${savedProvider === "smtp" ? allSettings?.emails.smtpHost || "SMTP" : EMAIL_PROVIDER_LABELS[savedProvider]})`
                        : "Not configured"}
                    </StatusPill>
                  </div>
                  <p style={{ fontSize: 13, color: "#475569", margin: "4px 0 0", maxWidth: 620 }}>
                    {APP_NAME} sends invoices, estimates and reminders over SMTP, which works with
                    almost any email provider (Gmail, Fastmail, Amazon SES, Mailgun, SendGrid,
                    Postmark, Resend…), or through Cloudflare Email Service, Resend or Postmark
                    directly. Until email is configured, sending is disabled and nothing is recorded
                    as sent. SMTP needs port 587 (STARTTLS) or 465 (TLS); port 25 is blocked on
                    Cloudflare.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn primary"
                  style={{ background: "var(--accent)", borderColor: "#0062ba", color: "#fff" }}
                  onClick={handleSendTestEmail}
                  disabled={sendingTestEmail || !configured}
                  title={
                    configured ? "Sends using the saved settings" : "Save your email settings first"
                  }
                >
                  <Mail size={14} /> {sendingTestEmail ? "Sending…" : "Send Test Email"}
                </button>
              </div>

              <div className="form-grid" style={{ marginTop: 4 }}>
                <Field label="Provider" full>
                  <Select
                    value={provider}
                    options={PROVIDER_OPTIONS}
                    // A key typed (or a Remove clicked) for one provider must not carry over to another.
                    onChange={(v) =>
                      setForm((f) =>
                        emailProvider(v) === emailProvider(f.provider)
                          ? f
                          : { ...f, provider: emailProvider(v), apiKey: "" },
                      )
                    }
                  />
                </Field>
                {isSmtp ? (
                  <>
                    <TextField
                      label="SMTP Host"
                      value={str("smtpHost")}
                      onChange={set("smtpHost")}
                      placeholder="smtp.example.com"
                    />
                    <TextField
                      label="SMTP Port"
                      value={str("smtpPort")}
                      onChange={(v) => set("smtpPort")(v.replaceAll(/[^0-9]/g, ""))}
                      placeholder="587"
                    />
                    <TextField
                      label="SMTP Username"
                      value={str("smtpUser")}
                      onChange={set("smtpUser")}
                    />
                    <SecretField
                      label="SMTP Password"
                      value={form.smtpPass as string | null | undefined}
                      isSet={bool("smtpPassSet")}
                      onChange={set("smtpPass")}
                    />
                  </>
                ) : provider === "cloudflare" ? (
                  <div
                    style={{
                      gridColumn: "1 / -1",
                      fontSize: 13,
                      color: "#475569",
                      lineHeight: 1.5,
                    }}
                  >
                    Sends through this Worker&apos;s <code>EMAIL</code> binding: no API key needed.
                    In the Cloudflare dashboard, onboard the From address&apos;s domain under{" "}
                    <strong>Email Service → Email Sending</strong> (the domain must use Cloudflare
                    DNS). Sending to customers needs the Workers Paid plan; on the free plan it only
                    reaches addresses verified in your Cloudflare account. Use{" "}
                    <strong>Send Test Email</strong> after saving to check it.
                  </div>
                ) : (
                  <SecretField
                    label={provider === "postmark" ? "Postmark Server Token" : "Resend API Key"}
                    value={form.apiKey as string | null | undefined}
                    isSet={bool("apiKeySet") && provider === savedProvider}
                    onChange={set("apiKey")}
                  />
                )}
                <TextField
                  label="From Email Address"
                  value={str("smtpFrom")}
                  onChange={set("smtpFrom")}
                  type="email"
                  placeholder={allSettings?.business.email || "billing@example.com"}
                />
                <TextField
                  label="Reply-To Email Address"
                  value={str("replyToEmail")}
                  onChange={set("replyToEmail")}
                  type="email"
                  placeholder={allSettings?.business.email || "jane@example.com"}
                />
              </div>
              {isSmtp &&
              !passSet &&
              str("smtpHost").trim() &&
              str("smtpUser") &&
              !str("smtpPass") ? (
                <div style={{ fontSize: 12.5, color: "#b45309" }}>No SMTP password saved yet.</div>
              ) : null}
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

            <div className="form-grid">
              <Field
                label="Email Signature (added to the end of every client email, unless its template has its own)"
                full
              >
                <textarea
                  className="input"
                  style={{ minHeight: 68 }}
                  value={str("emailSignature")}
                  onChange={(e) => set("emailSignature")(e.target.value)}
                />
              </Field>
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

            <div>
              {sectionHeading(
                "Email Templates",
                "The subject, message, signature and reply-to of each email sent to your clients. Every invoice and estimate email also gets a link to view it online (and a Pay now link when online payments are on).",
              )}
              <EmailTemplatesEditor
                form={{
                  defaultSubject: str("defaultSubject"),
                  defaultMessage: str("defaultMessage"),
                  defaultEstimateSubject: str("defaultEstimateSubject"),
                  defaultEstimateMessage: str("defaultEstimateMessage"),
                  templates: (form.templates ?? {}) as EmailTemplateForm["templates"],
                }}
                onChange={(next) => setForm((f) => ({ ...f, ...next }))}
                globalSignature={str("emailSignature")}
                globalReplyTo={str("replyToEmail") || allSettings?.business.email || ""}
              />
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <ToggleRow
                label="Always send a copy (CC) of outgoing client emails to myself"
                checked={bool("ccSelf")}
                onChange={set("ccSelf")}
              />
              <ToggleRow
                label="Include a PDF attachment of the invoice or estimate by default"
                checked={bool("attachPdf")}
                onChange={set("attachPdf")}
              />
            </div>
          </div>
        );
      }

      case "payments": {
        const savedEnabled = stripeConfigured(allSettings);
        const fromEnv = Boolean(allSettings?.payments.stripeSecretsFromEnv);
        const keyAvailable =
          Boolean(
            allSettings?.payments.stripeSecretKeyConfigured && form.stripeSecretKey !== null,
          ) || Boolean(str("stripeSecretKey"));
        const webhookAvailable =
          Boolean(
            allSettings?.payments.stripeWebhookSecretConfigured &&
            form.stripeWebhookSecret !== null,
          ) || Boolean(str("stripeWebhookSecret"));
        const webhookUrl =
          typeof window !== "undefined"
            ? `${window.location.origin}/api/webhooks/stripe`
            : "/api/webhooks/stripe";
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <div
              style={{
                border: "1px solid #d5dbe1",
                borderRadius: 8,
                padding: 20,
                background: "#f8fafc",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 16,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <div
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: 10,
                    background: "#635bff",
                    color: "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 800,
                    fontSize: 22,
                  }}
                >
                  S
                </div>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 16, fontWeight: 700, color: "#18294a" }}>Stripe</span>
                    <StatusPill tone={savedEnabled ? "ok" : "muted"}>
                      {savedEnabled ? "Configured" : "Not connected"}
                    </StatusPill>
                  </div>
                  <div style={{ fontSize: 13, color: "#556b82", marginTop: 2, maxWidth: 560 }}>
                    When enabled with a secret key and a webhook signing secret, clients see a "Pay
                    now" button that sends them to Stripe Checkout. Payments are recorded from
                    Stripe's webhook.
                  </div>
                </div>
              </div>
              <Toggle
                checked={bool("stripe")}
                onChange={set("stripe")}
                ariaLabel="Enable Stripe payments"
              />
            </div>
            {bool("stripe") && (!keyAvailable || !webhookAvailable) ? (
              <div style={{ fontSize: 12.5, color: "#b45309", marginTop: -8 }}>
                {!keyAvailable && !webhookAvailable
                  ? "Add your Stripe secret key and webhook signing secret below, or online payments stay off."
                  : !keyAvailable
                    ? "Add your Stripe secret key below, or online payments stay off."
                    : 'Add the webhook signing secret below. Without it Stripe payments would never be recorded, so "Pay now" stays hidden.'}
              </div>
            ) : null}

            {fromEnv ? (
              <div style={{ fontSize: 12.5, color: "#415364", marginTop: -8 }}>
                The Stripe keys come from the server's STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET
                secrets, which take priority over the fields below.
              </div>
            ) : null}

            <div className="form-grid">
              <SecretField
                label="Stripe Secret Key"
                value={form.stripeSecretKey as string | null | undefined}
                isSet={bool("stripeSecretKeySet")}
                onChange={set("stripeSecretKey")}
                placeholder="sk_… or rk_… (live or test)"
              />
              <SecretField
                label="Webhook Signing Secret"
                value={form.stripeWebhookSecret as string | null | undefined}
                isSet={bool("stripeWebhookSecretSet")}
                onChange={set("stripeWebhookSecret")}
                placeholder="whsec_…"
              />
            </div>
            <div style={{ fontSize: 12.5, color: "#556b82", marginTop: -8, lineHeight: 1.5 }}>
              In the Stripe dashboard, add a webhook endpoint for <code>{webhookUrl}</code> with the
              events <code>checkout.session.completed</code> and{" "}
              <code>checkout.session.async_payment_succeeded</code>, then paste its signing secret
              here. Charging saved cards and bank accounts on recurring invoices also needs{" "}
              <code>payment_intent.succeeded</code>, <code>payment_intent.payment_failed</code>,{" "}
              <code>payment_method.detached</code> and <code>mandate.updated</code>. Refunds need{" "}
              <code>charge.refunded</code> and <code>refund.updated</code>.
            </div>

            <div className="form-grid">
              <TextField
                label="Stripe Publishable Key (for Charge card)"
                value={str("stripePublishableKey")}
                onChange={set("stripePublishableKey")}
                placeholder="pk_live_… or pk_test_…"
              />
            </div>
            <div style={{ fontSize: 12.5, color: "#556b82", marginTop: -8, lineHeight: 1.5 }}>
              Optional. With it, owners and admins can enter a client's card themselves from an
              invoice (<strong>Charge card</strong>, FreshBooks Advanced Payments). The card goes
              straight to Stripe in Stripe's own secure field; Freshbos never sees it.
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

            <div
              style={{
                border: "1px solid #d5dbe1",
                borderRadius: 8,
                padding: 20,
                background: "#f8fafc",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 16,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <div
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: 10,
                    background: "#003087",
                    color: "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 800,
                    fontSize: 22,
                  }}
                >
                  P
                </div>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 16, fontWeight: 700, color: "#18294a" }}>PayPal</span>
                    <StatusPill tone={allSettings?.payments.paypalConfigured ? "ok" : "muted"}>
                      {allSettings?.payments.paypalConfigured ? "Configured" : "Not connected"}
                    </StatusPill>
                  </div>
                  <div style={{ fontSize: 13, color: "#556b82", marginTop: 2, maxWidth: 560 }}>
                    Clients can choose PayPal instead of a card when they pay an invoice. Payments
                    are recorded when PayPal confirms them, and can be refunded from Freshbos.
                  </div>
                </div>
              </div>
              <Toggle
                checked={bool("paypal")}
                onChange={set("paypal")}
                ariaLabel="Enable PayPal payments"
              />
            </div>
            <div className="form-grid">
              <TextField
                label="PayPal Client ID"
                value={str("paypalClientId")}
                onChange={set("paypalClientId")}
                placeholder="From your app in the PayPal Developer Dashboard"
              />
              <SecretField
                label="PayPal Secret"
                value={form.paypalClientSecret as string | null | undefined}
                isSet={bool("paypalClientSecretSet")}
                onChange={set("paypalClientSecret")}
              />
              <TextField
                label="PayPal Webhook ID"
                value={str("paypalWebhookId")}
                onChange={set("paypalWebhookId")}
                placeholder="e.g. 1AB23456CD789012E"
              />
              <Field label="PayPal Environment">
                <Select
                  value={bool("paypalSandbox") ? "sandbox" : "live"}
                  options={[
                    { value: "live", label: "Live" },
                    { value: "sandbox", label: "Sandbox (test payments)" },
                  ]}
                  onChange={(v) => set("paypalSandbox")(v === "sandbox")}
                />
              </Field>
            </div>
            <div style={{ fontSize: 12.5, color: "#556b82", marginTop: -8, lineHeight: 1.5 }}>
              In the PayPal Developer Dashboard, open your app (Apps &amp; Credentials), copy its
              client ID and secret, and add a webhook for{" "}
              <code>
                {typeof window !== "undefined" ? window.location.origin : ""}/api/webhooks/paypal
              </code>{" "}
              with the events <code>CHECKOUT.ORDER.APPROVED</code>,{" "}
              <code>PAYMENT.CAPTURE.COMPLETED</code>, <code>PAYMENT.CAPTURE.REFUNDED</code> and{" "}
              <code>PAYMENT.CAPTURE.REVERSED</code>. Paste the webhook's ID here: PayPal payments
              stay off without it, because they couldn't be verified.
            </div>

            <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

            <div>
              {sectionHeading(
                "Plaid Credentials",
                "Used by Bank Connections to pull transactions through Plaid. Secrets are stored on the server and never shown again. SimpleFIN connects from Banking → Connect bank with a setup token.",
              )}
              <div className="form-grid">
                <TextField
                  label="Plaid Client ID"
                  value={str("plaidClientId")}
                  onChange={set("plaidClientId")}
                  placeholder="Your Plaid client_id"
                />
                <SecretField
                  label="Plaid Secret"
                  value={form.plaidSecret as string | null | undefined}
                  isSet={bool("plaidSecretSet")}
                  onChange={set("plaidSecret")}
                />
                <Field label="Plaid Environment">
                  <Select
                    value={str("plaidEnv") || "sandbox"}
                    options={[
                      { value: "sandbox", label: "Sandbox (test data)" },
                      { value: "production", label: "Production" },
                    ]}
                    onChange={set("plaidEnv")}
                  />
                </Field>
              </div>
            </div>
          </div>
        );
      }

      case "profile":
        return <ProfileSection />;

      case "reminders":
        return <RemindersSettings />;

      case "notifications":
        return <NotificationSettings emailConfigured={Boolean(allSettings?.emails?.configured)} />;

      case "payment-options":
        return (
          <div>
            {sectionHeading(
              "Payment Options",
              "How clients can pay an invoice online from its client-portal page (needs Stripe or PayPal in Online Payments).",
            )}
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <ToggleRow
                label="Allow partial payments: clients can choose to pay part of the balance"
                checked={bool("allowPartial")}
                onChange={set("allowPartial")}
              />
              <ToggleRow
                label="Accept tips: clients can add a tip when they pay"
                checked={bool("allowTips")}
                onChange={set("allowTips")}
              />
            </div>
            <p style={{ fontSize: 12.5, color: "#556b82", margin: "12px 0 0" }}>
              A tip isn't added to the invoice: it is recorded as Other Income in the Tips category,
              and the rest of the payment pays the invoice.
            </p>
          </div>
        );

      case "time-tracking":
        return (
          <div>
            {sectionHeading(
              "Track Time As",
              "How everyone on your team enters time: as a duration (1:30), or as the start and end times they worked. Each entry keeps its start and duration, so you can switch at any time.",
            )}
            <div className="form-grid" style={{ marginBottom: 20 }}>
              <Field label="Enter time as" full>
                <Select
                  value={str("entryFormat") || "duration"}
                  options={TIME_ENTRY_FORMAT_OPTIONS}
                  onChange={set("entryFormat")}
                />
              </Field>
            </div>
            {sectionHeading(
              "Time Rounding",
              "Each billable time entry is rounded up before it is valued and invoiced. The logged time itself doesn't change, so you can switch this off at any time.",
            )}
            <div className="form-grid">
              <Field label="Round billable time" full>
                <Select
                  value={str("roundTo") || "none"}
                  options={TIME_ROUNDING_OPTIONS}
                  onChange={set("roundTo")}
                />
              </Field>
            </div>
          </div>
        );

      case "recurring-templates":
        return (
          <div>
            {sectionHeading(
              "Recurring Templates",
              "What happens when a recurring template issues an invoice.",
            )}
            <ToggleRow
              label="Automatically apply a client's available credit to their new recurring invoices"
              checked={bool("autoApplyCredits")}
              onChange={set("autoApplyCredits")}
            />
            <p style={{ fontSize: 12.5, color: "#556b82", margin: "12px 0 0" }}>
              Credit notes and overpayments in the invoice's currency are applied, oldest first,
              before the invoice is sent or charged, so the client is only billed for what's left.
            </p>
          </div>
        );

      case "accounting":
        return (
          <div>
            {sectionHeading(
              "Lock Your Books",
              "Invoices, payments, expenses (mileage too), bills, credits, other income, tax payments and journal entries dated on or before the lock date can't be added, edited or deleted. Clear the date to unlock.",
            )}
            <div className="form-grid">
              <Field label="Lock date">
                <DatePicker
                  value={str("financialLockDate")}
                  onChange={set("financialLockDate")}
                  placeholder="Not locked"
                />
              </Field>
            </div>
            {str("financialLockDate") ? (
              <button
                type="button"
                className="btn"
                style={{ marginTop: 12 }}
                onClick={() => set("financialLockDate")("")}
              >
                Unlock (clear the date)
              </button>
            ) : null}
          </div>
        );

      case "billing":
        return (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 12,
              fontSize: 13.5,
              color: "#415364",
            }}
          >
            {sectionHeading("Billing")}
            <p style={{ margin: 0, lineHeight: 1.5 }}>
              {APP_NAME} is open-source and self-hosted. There is no subscription, plan or card on
              file.
            </p>
            <p style={{ margin: 0, lineHeight: 1.5 }}>
              To invite people to this business, go to{" "}
              <Link to="/team-members" style={{ color: "var(--accent)", fontWeight: 600 }}>
                Team Members
              </Link>
              .
            </p>
          </div>
        );

      default:
        return (
          <div style={{ fontSize: 13.5, color: "#415364" }}>
            <p style={{ marginTop: 0 }}>This settings page doesn't exist.</p>
            <Link to="/settings" style={{ color: "var(--accent)", fontWeight: 600 }}>
              Back to all settings
            </Link>
          </div>
        );
    }
  };

  return (
    <div style={{ maxWidth: 1120, margin: "0 auto", paddingBottom: 48 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 20,
          gap: 16,
          flexWrap: "wrap",
        }}
      >
        <div>
          <button
            type="button"
            className="back-link"
            onClick={() => navigate({ to: "/settings" })}
            style={{ marginBottom: 6 }}
          >
            <ArrowLeft size={15} /> Settings
          </button>
          <h1 style={{ fontSize: 26, fontWeight: 700, color: "#18294a", margin: 0 }}>
            {meta?.title ?? "Settings"}
          </h1>
        </div>
        {editable ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button type="button" className="btn" onClick={() => navigate({ to: "/settings" })}>
              Cancel
            </button>
            <button
              type="button"
              className="btn primary"
              style={{
                background: "#36a902",
                borderColor: "#2d8f02",
                color: "#fff",
                minWidth: 130,
              }}
              onClick={doSave}
              disabled={save.isPending || isError || !allSettings}
            >
              {save.isPending ? "Saving…" : "Save Changes"}
            </button>
          </div>
        ) : null}
      </div>

      {isError ? (
        <div className="card pad" style={{ marginBottom: 16, color: "#b91c1c" }}>
          Couldn't load settings. Saving is disabled until they load.
        </div>
      ) : null}

      <div className="settings-detail-layout">
        <nav
          aria-label="Settings sections"
          className="settings-section-nav"
          style={{
            background: "#fff",
            border: "1px solid #d5dbe1",
            borderRadius: 8,
            padding: 6,
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          {[...sections, { id: "profile", title: "Account Profile & Security" }].map((s) => {
            const active = s.id === section;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => navigate({ to: `/settings/${s.id}` })}
                aria-current={active ? "page" : undefined}
                style={{
                  textAlign: "left",
                  padding: "9px 12px",
                  borderRadius: 6,
                  border: "none",
                  background: active ? "var(--accent-soft)" : "transparent",
                  color: active ? "var(--accent)" : "#36475a",
                  fontWeight: active ? 700 : 500,
                  fontSize: 13,
                  cursor: "pointer",
                }}
              >
                {s.title}
              </button>
            );
          })}
        </nav>

        <section
          className="card pad settings-detail-body"
          style={{ background: "#fff", border: "1px solid #d5dbe1", borderRadius: 8 }}
        >
          {renderSectionContent()}
        </section>
      </div>

      {taxModalOpen && (
        <Modal
          onClose={() => setTaxModalOpen(false)}
          title={editingTaxId ? "Edit Sales Tax" : "Add Sales Tax"}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setTaxModalOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                style={{ background: "#36a902", borderColor: "#2d8f02", color: "#fff" }}
                onClick={handleSaveTax}
                disabled={savingTax}
              >
                {savingTax ? "Saving…" : editingTaxId ? "Save Tax" : "Add Tax"}
              </button>
            </>
          }
        >
          {editingTaxId && <LockedSettingsNote style={{ marginBottom: 12 }} />}
          <div className="form-grid">
            <TextField
              label="Tax Name"
              value={taxForm.name}
              onChange={(v) => setTaxForm((f) => ({ ...f, name: v }))}
              placeholder="e.g. VAT, GST, Sales Tax"
            />
            <TextField
              label="Tax Rate (%)"
              value={taxForm.rate}
              onChange={(v) => setTaxForm((f) => ({ ...f, rate: v }))}
              type="number"
              placeholder="e.g. 10"
            />
            <TextField
              label="Tax Registration Number (optional)"
              value={taxForm.number}
              onChange={(v) => setTaxForm((f) => ({ ...f, number: v }))}
              full
            />
            <Field label="Compound Tax" full>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <Toggle
                  checked={taxForm.compound}
                  onChange={(v) => setTaxForm((f) => ({ ...f, compound: v }))}
                  ariaLabel="Compound tax"
                />
                <span style={{ fontSize: 13, color: "#556b82" }}>
                  Calculate this tax on top of the subtotal plus primary tax
                </span>
              </div>
            </Field>
            <Field
              label="Recoverable"
              full
              hint="Recoverable tax paid on expenses is claimed back: it's left out of the expense's cost and reduces the tax you owe. Tax that isn't recoverable is part of the cost."
            >
              <Select
                value={taxForm.recoverable}
                onChange={(v) => setTaxForm((f) => ({ ...f, recoverable: v as "" | "yes" | "no" }))}
                options={[
                  {
                    value: "",
                    label: `Business default (${
                      (taxes[0]?.recoverableDefault ?? true) ? "recoverable" : "not recoverable"
                    })`,
                  },
                  { value: "yes", label: "Recoverable" },
                  { value: "no", label: "Not recoverable (part of the expense cost)" },
                ]}
              />
            </Field>
            {taxAccountOptions.length > 0 && (
              <Field
                label="Account"
                full
                hint="The liability account in your Chart of Accounts this tax posts to."
              >
                <Select
                  value={taxForm.accountSourceId}
                  onChange={(v) => setTaxForm((f) => ({ ...f, accountSourceId: v }))}
                  options={taxAccountOptions}
                />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ============================================================================
 * Profile & password (never goes through /api/settings)
 * ========================================================================== */

function ProfileSection() {
  const toast = useToast();
  const qc = useQueryClient();
  const { data: user, isLoading, isError } = useSessionUser();
  const [profile, setProfile] = useState<SessionUserInfo>({
    firstName: "",
    lastName: "",
    email: "",
    phone: "",
    timezone: "",
  });
  const [savingProfile, setSavingProfile] = useState(false);
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });
  const [savingPw, setSavingPw] = useState(false);
  const loadedRef = useRef(false);

  useEffect(() => {
    if (user && !loadedRef.current) {
      loadedRef.current = true;
      setProfile({ ...user, timezone: user.timezone || browserTimeZone() });
    }
  }, [user]);

  if (isLoading) return <Loading />;
  if (isError || !user) {
    return (
      <p style={{ fontSize: 13.5, color: "#b91c1c" }}>
        Couldn't load your profile. Try signing in again.
      </p>
    );
  }

  const setP = (k: keyof SessionUserInfo) => (v: string) => setProfile((p) => ({ ...p, [k]: v }));

  const saveProfile = async () => {
    if (!profile.email.trim() || !isValidEmail(profile.email)) {
      toast("Enter a valid email address", "error");
      return;
    }
    setSavingProfile(true);
    try {
      await sendJson("/api/auth/profile", "PUT", {
        firstName: profile.firstName.trim(),
        lastName: profile.lastName.trim(),
        email: profile.email.trim(),
        // The session may not include a phone; don't send "" (which would wipe a stored one) unless it was edited.
        ...(profile.phone.trim() || user.phone ? { phone: profile.phone.trim() } : {}),
        timezone: profile.timezone,
      });
      await qc.invalidateQueries({ queryKey: ["settings", "session-user"] });
      await qc.invalidateQueries({ queryKey: ["auth-session"] });
      toast("Profile saved", "success");
    } catch (e) {
      toast(`Couldn't save profile: ${errMsg(e)}`, "error");
    } finally {
      setSavingProfile(false);
    }
  };

  const changePassword = async () => {
    if (!pw.current) {
      toast("Enter your current password", "error");
      return;
    }
    if (pw.next.length < MIN_PASSWORD_LENGTH) {
      toast(`New password must be at least ${MIN_PASSWORD_LENGTH} characters`, "error");
      return;
    }
    if (pw.next !== pw.confirm) {
      toast("New passwords don't match", "error");
      return;
    }
    setSavingPw(true);
    try {
      await sendJson("/api/auth/change-password", "POST", {
        currentPassword: pw.current,
        newPassword: pw.next,
      });
      setPw({ current: "", next: "", confirm: "" });
      toast("Password changed", "success");
    } catch (e) {
      toast(`Couldn't change password: ${errMsg(e)}`, "error");
    } finally {
      setSavingPw(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h3 style={{ fontSize: 16, fontWeight: 700, color: "#18294a", margin: "0 0 4px" }}>
          Personal Profile
        </h3>
        <p style={{ fontSize: 13, color: "#556b82", margin: "0 0 16px" }}>
          Your {APP_NAME} login details.
        </p>
        <div className="form-grid">
          <TextField label="First Name" value={profile.firstName} onChange={setP("firstName")} />
          <TextField label="Last Name" value={profile.lastName} onChange={setP("lastName")} />
          <TextField
            label="Account Email"
            value={profile.email}
            onChange={setP("email")}
            type="email"
            required
          />
          <TextField label="Phone" value={profile.phone} onChange={setP("phone")} />
          <Field label="Time Zone">
            <Select
              value={profile.timezone}
              options={timeZoneOptions(profile.timezone)}
              onChange={setP("timezone")}
              searchable
            />
          </Field>
        </div>
        <div style={{ marginTop: 14 }}>
          <button
            type="button"
            className="btn primary"
            onClick={saveProfile}
            disabled={savingProfile}
          >
            {savingProfile ? "Saving…" : "Save Profile"}
          </button>
        </div>
      </div>

      <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

      <div>
        <h3
          style={{
            fontSize: 16,
            fontWeight: 700,
            color: "#18294a",
            margin: "0 0 4px",
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <KeyRound size={16} /> Change Password
        </h3>
        <p style={{ fontSize: 13, color: "#556b82", margin: "0 0 16px" }}>
          Use at least {MIN_PASSWORD_LENGTH} characters. You'll need your current password.
        </p>
        <div className="form-grid">
          <TextField
            label="Current Password"
            value={pw.current}
            onChange={(v) => setPw((p) => ({ ...p, current: v }))}
            type="password"
          />
          <div />
          <TextField
            label="New Password"
            value={pw.next}
            onChange={(v) => setPw((p) => ({ ...p, next: v }))}
            type="password"
          />
          <TextField
            label="Confirm New Password"
            value={pw.confirm}
            onChange={(v) => setPw((p) => ({ ...p, confirm: v }))}
            type="password"
          />
        </div>
        <div style={{ marginTop: 14 }}>
          <button type="button" className="btn" onClick={changePassword} disabled={savingPw}>
            {savingPw ? "Changing…" : "Change Password"}
          </button>
        </div>
      </div>

      <hr style={{ border: "none", borderTop: "1px solid #e2e7ed", margin: 0 }} />

      <div
        style={{ fontSize: 13, color: "#556b82", display: "flex", alignItems: "center", gap: 8 }}
      >
        <ShieldCheck size={16} color="var(--accent)" />
        <span>
          To add or remove people, go to{" "}
          <Link to="/team-members" style={{ color: "var(--accent)", fontWeight: 600 }}>
            Team Members
          </Link>
          .
        </span>
      </div>
    </div>
  );
}

/* ============================================================================
 * Small UI helpers
 * ========================================================================== */

/** Write-only secret input. Shows "saved" state without ever receiving the value. null = will be cleared on save. */
function SecretField({
  label,
  value,
  isSet,
  onChange,
  placeholder,
}: {
  label: string;
  value: string | null | undefined;
  isSet: boolean;
  onChange: (v: string | null) => void;
  placeholder?: string;
}) {
  const clearing = value === null;
  return (
    <Field label={label}>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input
          className="input"
          type="password"
          autoComplete="new-password"
          value={value ?? ""}
          disabled={clearing}
          placeholder={
            clearing
              ? "Will be removed when you save"
              : isSet
                ? "•••• (saved) — enter a new value to replace"
                : placeholder
          }
          onChange={(e) => onChange(e.target.value)}
          style={{ flex: 1 }}
        />
        {isSet ? (
          clearing ? (
            <button type="button" className="btn sm" onClick={() => onChange("")}>
              Undo
            </button>
          ) : (
            <button
              type="button"
              className="btn sm"
              onClick={() => onChange(null)}
              title="Remove the saved value"
            >
              Remove
            </button>
          )
        ) : null}
      </div>
    </Field>
  );
}

function StatusPill({ tone, children }: { tone: "ok" | "warn" | "muted"; children: ReactNode }) {
  const palette = {
    ok: { bg: "#dcfce7", fg: "#15803d" },
    warn: { bg: "#fef3c7", fg: "#b45309" },
    muted: { bg: "#eef2f6", fg: "#475569" },
  }[tone];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        background: palette.bg,
        color: palette.fg,
        fontSize: 12,
        fontWeight: 700,
        padding: "3px 10px",
        borderRadius: 999,
      }}
    >
      {children}
    </span>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "12px 0",
        borderBottom: "1px solid #e6ebf0",
        gap: 16,
      }}
    >
      <span style={{ fontWeight: 500, color: "#18294a", fontSize: 13.5 }}>{label}</span>
      <Toggle
        checked={checked}
        onChange={onChange}
        ariaLabel={typeof label === "string" ? label : undefined}
      />
    </div>
  );
}
