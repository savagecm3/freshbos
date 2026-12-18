import React, { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronLeft,
  FileSpreadsheet,
  FileText,
  Maximize2,
  Minimize2,
  Printer,
  Settings,
  Star,
  X,
} from "lucide-react";
import { apiGet } from "../lib/api";
import { EmptyState, Loading } from "../components/ui";
import { exportCsv } from "../lib/csv";
import { isAsOfReport, usesAccountingMethod } from "./reporting/report-modes";
import { reportRangeError } from "../lib/report-search";
import type { ReportCompare, ReportSearch } from "../lib/report-search";
import { useToast } from "../components/toast";
import { defaultLocale, money } from "../lib/format";
import { useBusinessProfile, useToday } from "../lib/business";
import { usePageTitle } from "../lib/page-title";
import { NotFoundScreen } from "../components/route-status";
import { fiscalYearLabel, fiscalYearOf, fiscalYearRange } from "../../shared/fiscal-year";

type ReportColumn = {
  key: string;
  label: string;
  num?: boolean;
  align?: "left" | "right" | "center";
};

type ReportRow = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indent?: boolean;
  indentLevel?: 0 | 1 | 2;
  clickable?: boolean;
  badgeCells?: boolean;
  icon?: "cogs" | "none";
  currencySuffix?: boolean;
  href?: string;
};

type Report = {
  type: string;
  title: string;
  companyName?: string;
  subtitle?: string;
  dateRangeLabel?: string;
  accountingMethod?: "accrual" | "cash";
  currency: string;
  availableCurrencies?: string[];
  period: { start: string; end: string };
  columns: ReportColumn[];
  rows: ReportRow[];
  footnotes?: string[];
  summaryCards?: Array<{ label: string; value: string | number; isMoney?: boolean }>;
  generatedAt: string;
};

type ReportIconKind =
  | "invoice-details"
  | "expense-report"
  | "mileage"
  | "item-sales"
  | "revenue-by-client"
  | "recurring-revenue"
  | "recurring-revenue-details"
  | "accounts-aging"
  | "payments-collected"
  | "accounts-payable-aging"
  | "credit-balance"
  | "online-payments"
  | "balance-sheet"
  | "profit-loss"
  | "general-ledger"
  | "trial-balance"
  | "bank-reconciliation"
  | "tax-summary"
  | "tax-payments"
  | "cash-flow"
  | "journal-entry"
  | "time-entry-details"
  | "retainer-summary"
  | "project-profitability"
  | "profitability-details"
  | "team-utilization"
  | "audit-log";

type ReportDef = {
  id: string;
  title: string;
  desc: string;
  icon: ReportIconKind;
};

const CATEGORIES: Array<{ group: string; reports: ReportDef[] }> = [
  {
    group: "Invoice and Expense Reports",
    reports: [
      {
        id: "invoice-details",
        title: "Invoice Details",
        desc: "A detailed summary of all invoices you've sent over a period of time",
        icon: "invoice-details",
      },
      {
        id: "expense-report",
        title: "Expense Report",
        desc: "See how much money you're spending, and where you're spending it",
        icon: "expense-report",
      },
      {
        id: "mileage",
        title: "Mileage Report",
        desc: "Business trips with their distance and what they're worth at your mileage rate",
        icon: "mileage",
      },
      {
        id: "item-sales",
        title: "Item Sales",
        desc: "See how much money you're making from each item you sell",
        icon: "item-sales",
      },
      {
        id: "revenue-by-client",
        title: "Revenue by Client",
        desc: "A breakdown of how much revenue each of your clients is bringing in.",
        icon: "revenue-by-client",
      },
      {
        id: "recurring-revenue",
        title: "Recurring Revenue Annual",
        desc: "An annual summary of your recurring revenue",
        icon: "recurring-revenue",
      },
      {
        id: "recurring-revenue-details",
        title: "Recurring Revenue Details",
        desc: "A detailed breakdown of your projected recurring revenue",
        icon: "recurring-revenue-details",
      },
    ],
  },
  {
    group: "Payments Reports",
    reports: [
      {
        id: "accounts-aging",
        title: "Accounts Aging",
        desc: "Find out which clients are taking a long time to pay",
        icon: "accounts-aging",
      },
      {
        id: "payments-collected",
        title: "Payments Collected",
        desc: "A summary of all the payments you have collected over a period of time",
        icon: "payments-collected",
      },
      {
        id: "accounts-payable-aging",
        title: "Accounts Payable Aging",
        desc: "Find out how much each vendor needs to be paid",
        icon: "accounts-payable-aging",
      },
      {
        id: "credit-balance",
        title: "Credit Balance",
        desc: "Summary of all your credit balance for your clients over a period of time",
        icon: "credit-balance",
      },
      {
        id: "online-payments",
        title: "Online Payments",
        desc: "A summary of online payment orders, gateway fees, and net payouts",
        icon: "online-payments",
      },
    ],
  },
  {
    group: "Accounting Reports",
    reports: [
      {
        id: "balance-sheet",
        title: "Balance Sheet",
        desc: "A snapshot of your company's assets, liabilities, and equity at any given point in time",
        icon: "balance-sheet",
      },
      {
        id: "profit-loss",
        title: "Profit and Loss",
        desc: "A summary of your total income, expenses, and net profit",
        icon: "profit-loss",
      },
      {
        id: "general-ledger",
        title: "General Ledger",
        desc: "A complete record of your transactions to help you prepare financial statements",
        icon: "general-ledger",
      },
      {
        id: "trial-balance",
        title: "Trial Balance",
        desc: "A quick gut check to make sure your books are balanced",
        icon: "trial-balance",
      },
      {
        id: "bank-reconciliation",
        title: "Bank Reconciliation Summary",
        desc: "Review bank transactions that have yet to be matched with expenses in Bank Reconciliation",
        icon: "bank-reconciliation",
      },
      {
        id: "tax-summary",
        title: "Sales Tax Summary",
        desc: "Helps determine how much you owe the government in Sales Taxes",
        icon: "tax-summary",
      },
      {
        id: "tax-payments",
        title: "Tax Payments",
        desc: "The sales tax you paid to, or got back from, the tax agency, against what you owe",
        icon: "tax-payments",
      },
      {
        id: "cash-flow",
        title: "Cash Flow",
        desc: "Overview of Cash coming in and going out of your business",
        icon: "cash-flow",
      },
      {
        id: "journal-entry",
        title: "Journal Entry",
        desc: "Helps you see all the Manual Journal Entries and Adjustments made to your books",
        icon: "journal-entry",
      },
    ],
  },
  {
    group: "Time Tracking and Project Reports",
    reports: [
      {
        id: "time-entry-details",
        title: "Time Entry Details",
        desc: "A detailed summary of how much time you and / or your team tracked over a period of time",
        icon: "time-entry-details",
      },
      {
        id: "retainer-summary",
        title: "Retainer Summary",
        desc: "A detailed work summary for your retainer clients",
        icon: "retainer-summary",
      },
      {
        id: "project-profitability",
        title: "Profitability Summary",
        desc: "View a summary of a client's profitability across all their projects",
        icon: "project-profitability",
      },
      {
        id: "profitability-details",
        title: "Profitability Details",
        desc: "Get a detailed breakdown of project profitability by service and expense categories",
        icon: "profitability-details",
      },
      {
        id: "team-utilization",
        title: "Team Utilization",
        desc: "Overview of billable hours from team members against their expected capacity",
        icon: "team-utilization",
      },
    ],
  },
  {
    group: "Logs",
    reports: [
      {
        id: "audit-log",
        title: "Audit Log",
        desc: "View changes made to your books",
        icon: "audit-log",
      },
    ],
  },
];

const ALL_REPORTS: ReportDef[] = CATEGORIES.flatMap((c) => c.reports);
const FAVORITES_STORAGE_KEY = "freshbos:favorite-reports";
const LEGACY_FAVORITES_STORAGE_KEY = "fb_favorite_reports_v1";

function loadFavorites(): string[] {
  try {
    let raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) {
      // One-time migration from the old storage key.
      raw = localStorage.getItem(LEGACY_FAVORITES_STORAGE_KEY);
      if (raw) {
        localStorage.setItem(FAVORITES_STORAGE_KEY, raw);
        localStorage.removeItem(LEGACY_FAVORITES_STORAGE_KEY);
      }
    }
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        return parsed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

/**
 * Line-art SVG icon for each report card & clipboard.
 */
function ReportSvgIcon({ kind, size = 28 }: { kind: ReportIconKind; size?: number }) {
  const stroke = "var(--accent)";
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 32 32",
    fill: "none",
    stroke,
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };

  switch (kind) {
    case "tax-summary":
    case "tax-payments":
    case "bank-reconciliation":
      // Classical bank / government columns building
      return (
        <svg {...common}>
          <path d="M4 12L16 5L28 12H4Z" fill="var(--accent-soft)" />
          <line x1="7" y1="12" x2="7" y2="23" />
          <line x1="13" y1="12" x2="13" y2="23" />
          <line x1="19" y1="12" x2="19" y2="23" />
          <line x1="25" y1="12" x2="25" y2="23" />
          <rect x="4" y="23" width="24" height="3.5" rx="0.5" fill="var(--accent-soft)" />
        </svg>
      );
    case "invoice-details":
      return (
        <svg {...common}>
          <rect x="6" y="4" width="16" height="22" rx="2" fill="var(--accent-soft)" />
          <line x1="10" y1="9" x2="18" y2="9" />
          <line x1="10" y1="13" x2="18" y2="13" />
          <line x1="10" y1="17" x2="14" y2="17" />
          <circle cx="21" cy="21" r="4.5" fill="#fff" />
          <line x1="24.2" y1="24.2" x2="27.5" y2="27.5" />
        </svg>
      );
    case "expense-report":
      return (
        <svg {...common}>
          <circle cx="15" cy="17" r="9" fill="var(--accent-soft)" />
          <path d="M15 8V17H24" />
          <path d="M18 5C22.5 5.8 26 9.5 26.5 14H18V5Z" fill="#bfdbfe" />
        </svg>
      );
    case "item-sales":
      return (
        <svg {...common}>
          <path d="M6 16L16 6H25V15L15 25L6 16Z" fill="var(--accent-soft)" />
          <circle cx="21" cy="11" r="1.5" fill={stroke} />
          <path d="M13 18C13 19.2 14 20 15.2 20C16.5 20 17.2 19.2 17.2 18.2C17.2 17 15.8 16.6 14.8 16.2C13.8 15.8 13 15.2 13 14.2C13 13.2 13.9 12.5 15.2 12.5C16.4 12.5 17.2 13.2 17.2 14.2" />
        </svg>
      );
    case "revenue-by-client":
    case "accounts-payable-aging":
      return (
        <svg {...common}>
          <path d="M5 13L7 6H25L27 13" fill="var(--accent-soft)" />
          <path d="M5 13C5 14.7 6.3 16 8 16C9.7 16 11 14.7 11 13C11 14.7 12.3 16 14 16C15.7 16 17 14.7 17 13C17 14.7 18.3 16 20 16C21.7 16 23 14.7 23 13C23 14.7 24.3 16 26 16" />
          <rect x="7" y="16" width="18" height="10" fill="#fff" />
          <line x1="16" y1="18.5" x2="16" y2="23.5" />
          <line x1="13.5" y1="21" x2="18.5" y2="21" />
        </svg>
      );
    case "recurring-revenue":
    case "recurring-revenue-details":
    case "cash-flow":
      return (
        <svg {...common}>
          <path d="M7 16A9 9 0 0 1 23.5 11" />
          <polyline points="20 11 24 11 24 7" />
          <path d="M25 16A9 9 0 0 1 8.5 21" />
          <polyline points="12 21 8 21 8 25" />
          <circle cx="16" cy="16" r="4.5" fill="var(--accent-soft)" />
        </svg>
      );
    case "accounts-aging":
      return (
        <svg {...common}>
          <path d="M9 5H23" />
          <path d="M9 27H23" />
          <path d="M11 5V10L16 16L21 10V5" fill="var(--accent-soft)" />
          <path d="M11 27V22L16 16L21 22V27" fill="var(--accent-soft)" />
        </svg>
      );
    case "payments-collected":
    case "online-payments":
      return (
        <svg {...common}>
          <path d="M12 9L10 5H22L20 9" />
          <path
            d="M8 19C8 13.5 11.5 9 16 9C20.5 9 24 13.5 24 19C24 23.5 21 26 16 26C11 26 8 23.5 8 19Z"
            fill="var(--accent-soft)"
          />
          <line x1="16" y1="13.5" x2="16" y2="21.5" />
          <path d="M18 15.5C18 14.5 17 14 16 14C14.8 14 14 14.6 14 15.6C14 16.8 18 16.8 18 18.4C18 19.4 17.2 20 16 20C14.8 20 14 19.4 14 18.5" />
        </svg>
      );
    case "credit-balance":
      return (
        <svg {...common}>
          <circle cx="16" cy="16" r="10" fill="var(--accent-soft)" />
          <line x1="16" y1="10.5" x2="16" y2="21.5" />
          <path d="M18.5 13C18.5 11.8 17.4 11 16 11C14.5 11 13.5 11.8 13.5 13C13.5 14.8 18.5 14.8 18.5 17C18.5 18.2 17.5 19 16 19C14.5 19 13.5 18.2 13.5 17" />
        </svg>
      );
    case "balance-sheet":
      return (
        <svg {...common}>
          <rect x="6" y="6" width="20" height="20" rx="2.5" fill="var(--accent-soft)" />
          <line x1="6" y1="11.5" x2="26" y2="11.5" />
          <line x1="11" y1="4" x2="11" y2="8" />
          <line x1="21" y1="4" x2="21" y2="8" />
          <line x1="10" y1="16" x2="22" y2="16" />
          <line x1="10" y1="20" x2="18" y2="20" />
        </svg>
      );
    case "profit-loss":
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="3" fill="var(--accent-soft)" />
          <path d="M6 19C6 16.5 7.8 15 10 15C12.2 15 14 16.5 14 19" />
          <circle cx="22" cy="10" r="3" fill="var(--accent-soft)" />
          <path d="M18 19C18 16.5 19.8 15 22 15C24.2 15 26 16.5 26 19" />
          <circle cx="16" cy="22" r="4.5" fill="var(--accent-soft)" />
          <line x1="16" y1="19.5" x2="16" y2="24.5" />
        </svg>
      );
    case "general-ledger":
    case "journal-entry":
    case "audit-log":
      return (
        <svg {...common}>
          <rect x="7" y="5" width="18" height="22" rx="2" fill="var(--accent-soft)" />
          <line x1="11" y1="5" x2="11" y2="27" />
          <line x1="15" y1="11" x2="21" y2="11" />
          <line x1="15" y1="15" x2="21" y2="15" />
          <line x1="15" y1="19" x2="19" y2="19" />
        </svg>
      );
    case "trial-balance":
      return (
        <svg {...common}>
          <line x1="16" y1="6" x2="16" y2="25" />
          <line x1="10" y1="25" x2="22" y2="25" />
          <line x1="7" y1="11" x2="25" y2="11" />
          <path d="M7 11L4.5 18H9.5L7 11Z" fill="var(--accent-soft)" />
          <path d="M25 11L22.5 18H27.5L25 11Z" fill="var(--accent-soft)" />
        </svg>
      );
    case "mileage":
      return (
        <svg {...common}>
          <path
            d="M5 21L7.5 14.5C8 13 9 12 10.5 12H21.5C23 12 24 13 24.5 14.5L27 21V24H5V21Z"
            fill="var(--accent-soft)"
          />
          <line x1="5" y1="21" x2="27" y2="21" />
          <circle cx="10" cy="24" r="2" fill="#fff" />
          <circle cx="22" cy="24" r="2" fill="#fff" />
        </svg>
      );
    case "time-entry-details":
      return (
        <svg {...common}>
          <circle cx="16" cy="16" r="10" fill="var(--accent-soft)" />
          <polyline points="16 10 16 16 20 18.5" />
        </svg>
      );
    case "retainer-summary":
    case "project-profitability":
    case "profitability-details":
      return (
        <svg {...common}>
          <rect x="6" y="6" width="20" height="20" rx="2" fill="var(--accent-soft)" />
          <polyline points="10 20 14 15 18 17 22 11" />
          <circle cx="22" cy="11" r="1.5" fill={stroke} />
        </svg>
      );
    case "team-utilization":
      return (
        <svg {...common}>
          <circle cx="13" cy="11" r="3.5" fill="var(--accent-soft)" />
          <path d="M7 23C7 19.5 9.6 17 13 17C16.4 17 19 19.5 19 23" />
          <circle cx="22" cy="14" r="3" fill="var(--accent-soft)" />
          <path d="M19 23C19.5 20.5 21 19 23.5 19C25.5 19 27 20.5 27 23" />
        </svg>
      );
  }
}

export function ReportsPage() {
  const navigate = useNavigate();
  const [favorites, setFavorites] = useState<string[]>(() => loadFavorites());

  useEffect(() => {
    try {
      localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(favorites));
    } catch {
      // ignore
    }
  }, [favorites]);

  const toggleFavorite = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setFavorites((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const go = (id: string) =>
    navigate({ to: "/reports/$reportId", params: (p) => ({ ...p, reportId: id }) });

  // Build 4 clipboard slots for Favorite Reports
  const favReports = favorites
    .map((id) => ALL_REPORTS.find((r) => r.id === id))
    .filter((r): r is ReportDef => Boolean(r));
  const clipboardSlots: Array<ReportDef | null> = [
    favReports[0] ?? null,
    favReports[1] ?? null,
    favReports[2] ?? null,
    favReports[3] ?? null,
  ];

  return (
    <div style={{ maxWidth: 920, paddingBottom: 48 }}>
      <div
        style={{
          borderBottom: "1px solid #e2e8f0",
          paddingBottom: 14,
          marginBottom: 22,
        }}
      >
        <h1
          style={{
            margin: 0,
            fontSize: 28,
            fontWeight: 800,
            color: "var(--text)",
            letterSpacing: "-0.02em",
          }}
        >
          Reports
        </h1>
      </div>

      {/* Favorite Reports 4 Clipboard Cards Strip */}
      <section style={{ marginBottom: 32 }}>
        <h2
          style={{
            fontSize: 16,
            fontWeight: 700,
            color: "var(--text)",
            margin: "0 0 16px 0",
          }}
        >
          Favorite Reports
        </h2>
        <div
          style={{
            display: "flex",
            gap: 14,
            flexWrap: "wrap",
          }}
        >
          {clipboardSlots.map((slot, idx) =>
            slot ? (
              <div
                key={slot.id}
                onClick={() => go(slot.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && go(slot.id)}
                style={{
                  width: 170,
                  height: 210,
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: 6,
                  boxShadow: "0 2px 5px rgba(15, 23, 42, 0.06)",
                  position: "relative",
                  cursor: "pointer",
                  padding: "22px 14px 16px",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  transition: "border-color 0.15s, box-shadow 0.15s",
                }}
              >
                {/* Top gray clipboard clip */}
                <div
                  style={{
                    position: "absolute",
                    top: -6,
                    left: "50%",
                    transform: "translateX(-50%)",
                    width: 68,
                    height: 10,
                    background: "#cbd5e1",
                    borderRadius: "4px 4px 2px 2px",
                  }}
                />
                {/* Star button */}
                <button
                  type="button"
                  onClick={(e) => toggleFavorite(slot.id, e)}
                  aria-label={`Unfavorite ${slot.title}`}
                  title="Remove from Favorite Reports"
                  style={{
                    position: "absolute",
                    top: 8,
                    right: 8,
                    background: "none",
                    border: 0,
                    padding: 4,
                    cursor: "pointer",
                    color: "#3b82f6",
                  }}
                >
                  <Star size={14} fill="#3b82f6" stroke="#3b82f6" />
                </button>

                {/* Circular blue SVG icon */}
                <div
                  style={{
                    width: 48,
                    height: 48,
                    borderRadius: "50%",
                    border: "1.5px solid #bfdbfe",
                    background: "#f0f7ff",
                    display: "grid",
                    placeItems: "center",
                    marginTop: 4,
                  }}
                >
                  <ReportSvgIcon kind={slot.icon} size={26} />
                </div>

                {/* Divider line */}
                <div
                  style={{
                    width: "86%",
                    height: 2,
                    background: "#94a3b8",
                    marginTop: 14,
                    marginBottom: 12,
                  }}
                />

                {/* Bold centered report title */}
                <div
                  style={{
                    fontSize: 13.5,
                    fontWeight: 700,
                    color: "var(--text)",
                    textAlign: "center",
                    lineHeight: 1.3,
                    marginBottom: "auto",
                  }}
                >
                  {slot.title}
                </div>

                {/* Subtle bottom skeleton bars */}
                <div style={{ width: "86%", display: "flex", flexDirection: "column", gap: 5 }}>
                  <div
                    style={{ height: 4, width: "100%", background: "#e2e8f0", borderRadius: 2 }}
                  />
                  <div
                    style={{
                      height: 4,
                      width: "75%",
                      background: "#e2e8f0",
                      borderRadius: 2,
                      margin: "0 auto",
                    }}
                  />
                  <div
                    style={{
                      height: 4,
                      width: "55%",
                      background: "#f1f5f9",
                      borderRadius: 2,
                      margin: "0 auto",
                    }}
                  />
                </div>
              </div>
            ) : (
              <div
                key={`empty-slot-${idx}`}
                style={{
                  width: 170,
                  height: 210,
                  background: "#ffffff",
                  border: "1px solid #dce3ec",
                  borderRadius: 6,
                  position: "relative",
                  padding: "22px 18px 18px",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                }}
              >
                {/* Top gray clipboard clip */}
                <div
                  style={{
                    position: "absolute",
                    top: -6,
                    left: "50%",
                    transform: "translateX(-50%)",
                    width: 68,
                    height: 10,
                    background: "#dce3ec",
                    borderRadius: "4px 4px 2px 2px",
                  }}
                />

                {/* Empty circle ring */}
                <div
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: "50%",
                    border: "2.5px solid #dbeafe",
                    marginTop: 6,
                  }}
                />

                {/* Horizontal divider bar */}
                <div
                  style={{
                    width: "92%",
                    height: 2,
                    background: "#cbd5e1",
                    marginTop: 14,
                    marginBottom: 14,
                  }}
                />

                {/* 3 gray skeleton lines + secondary block */}
                <div
                  style={{
                    width: "92%",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                    alignItems: "center",
                  }}
                >
                  <div
                    style={{ width: "68%", height: 7, background: "#e2e8f0", borderRadius: 2 }}
                  />
                  <div
                    style={{
                      width: "100%",
                      height: 7,
                      background: "#dce3ec",
                      borderRadius: 2,
                      marginTop: 4,
                    }}
                  />
                  <div
                    style={{ width: "92%", height: 7, background: "#e2e8f0", borderRadius: 2 }}
                  />
                  <div
                    style={{ width: "78%", height: 7, background: "#e2e8f0", borderRadius: 2 }}
                  />
                </div>
              </div>
            ),
          )}
        </div>
      </section>

      {/* All 5 Report Categories in a 2-Column Card Grid */}
      {CATEGORIES.map((cat) => (
        <section key={cat.group} style={{ marginBottom: 30 }}>
          <h2
            style={{
              fontSize: 16,
              fontWeight: 700,
              color: "var(--text)",
              margin: "0 0 12px 0",
            }}
          >
            {cat.group}
          </h2>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 360px))",
              gap: 14,
            }}
          >
            {cat.reports.map((r) => {
              const isFav = favorites.includes(r.id);
              return (
                <div
                  key={r.id}
                  onClick={() => go(r.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && go(r.id)}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: 6,
                    padding: "16px 34px 16px 16px",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 14,
                    position: "relative",
                    cursor: "pointer",
                    minHeight: 84,
                    transition: "border-color 0.15s, box-shadow 0.15s",
                  }}
                >
                  <div
                    style={{
                      flexShrink: 0,
                      width: 34,
                      height: 34,
                      display: "grid",
                      placeItems: "center",
                      marginTop: 2,
                    }}
                  >
                    <ReportSvgIcon kind={r.icon} size={30} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 14,
                        fontWeight: 700,
                        color: "var(--text)",
                        marginBottom: 4,
                        lineHeight: 1.3,
                      }}
                    >
                      {r.title}
                    </div>
                    <div
                      style={{
                        fontSize: 12.5,
                        color: "#64748b",
                        lineHeight: 1.4,
                      }}
                    >
                      {r.desc}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => toggleFavorite(r.id, e)}
                    aria-label={isFav ? `Unfavorite ${r.title}` : `Favorite ${r.title}`}
                    title={isFav ? "Remove from Favorite Reports" : "Add to Favorite Reports"}
                    style={{
                      position: "absolute",
                      top: 8,
                      right: 8,
                      background: "none",
                      border: 0,
                      padding: 4,
                      cursor: "pointer",
                      color: isFav ? "#3b82f6" : "#64748b",
                    }}
                  >
                    <Star
                      size={14}
                      fill={isFav ? "#3b82f6" : "none"}
                      stroke={isFav ? "#3b82f6" : "#64748b"}
                    />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

type DatePreset = { value: string; label: string; start: string; end: string };

/** Date presets relative to today (in the business timezone). Years are fiscal years. */
function buildDatePresets(today: string, fiscalStartMonth = 1): DatePreset[] {
  const y = fiscalYearOf(today || `${new Date().getFullYear()}-01-01`, fiscalStartMonth);
  const yearRange = (yr: number) => fiscalYearRange(yr, fiscalStartMonth);
  const name = (yr: number) => fiscalYearLabel(yr, fiscalStartMonth);
  return [
    { value: "thisYear", label: `This Year (${name(y)})`, ...yearRange(y) },
    { value: "lastYear", label: `Last Year (${name(y - 1)})`, ...yearRange(y - 1) },
    ...[2, 3, 4].map((k) => ({ value: String(y - k), label: name(y - k), ...yearRange(y - k) })),
    { value: "allTime", label: "All Time", start: "1900-01-01", end: "9999-12-31" },
    { value: "custom", label: "Custom", ...yearRange(y) },
  ];
}

/** Human label for an ISO 4217 code, in the business locale. */
function currencyLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames([defaultLocale()], { type: "currency" }).of(code);
    return name && name !== code ? `${code} — ${name}` : code;
  } catch {
    return code;
  }
}

/**
 * Formats a number with 2 decimal places (without currency symbol) for regular report line rows.
 */
function formatNumber2(value: number | string): string {
  const num = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(num)) return String(value);
  return new Intl.NumberFormat(defaultLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

/**
 * Formats a currency value with 2 decimal places (e.g. `$12,345.67`, `$0.00`).
 */
function formatMoney2(value: number | string, currency: string): string {
  const num = typeof value === "string" ? Number(value) : value;
  if (!Number.isFinite(num)) return String(value);
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);
  } catch {
    formatted = `${num.toFixed(2)} ${currency}`;
    return formatted;
  }
  return formatted;
}

/**
 * Print only the report sheet (no app chrome). The table never scrolls on paper: wide reports
 * (12 months + total) print landscape with smaller type so every column fits on the page.
 */
function reportPrintCss(wide: boolean): string {
  return `
  @page { size: ${wide ? "landscape" : "portrait"}; margin: ${wide ? "8mm" : "12mm"}; }
  body * { visibility: hidden !important; }
  .report-print-area, .report-print-area * { visibility: visible !important; }
  .report-print-area {
    position: absolute !important; left: 0; top: 0; width: 100% !important; max-width: none !important;
    border: 0 !important; box-shadow: none !important; padding: 0 !important; min-height: 0 !important;
  }
  .report-print-area .no-print { display: none !important; }
  .report-print-area .report-table-scroll { overflow: visible !important; }
  .report-print-area table { width: 100% !important; min-width: 0 !important; table-layout: auto; }
  .report-print-area th, .report-print-area td { position: static !important; }
  .report-print-area tr { break-inside: avoid; }
  ${
    wide
      ? `.report-print-area th, .report-print-area td { font-size: 8pt !important; padding: 3px 3px !important; }
  .report-print-area td:first-child { white-space: normal !important; }`
      : ""
  }
`;
}

/** Report types the server also accepts under another name (old links). */
const REPORT_ALIASES = new Set([
  "account-balances",
  "bank-reconciliation-summary",
  "manual-journal-entry",
  "profitability-summary",
  "time-entry",
]);

/** /reports/<id>: the report, or "Page not found" for an unknown report. */
export function ReportDetailPage() {
  const { reportId } = useParams({ from: "/reports/$reportId" });
  const base = reportId.replace(/(:|--)(cash|accrual)$/, "");
  const known = ALL_REPORTS.some((r) => r.id === base) || REPORT_ALIASES.has(base);
  if (!known) return <NotFoundScreen />;
  return <ReportDetailView />;
}

function ReportDetailView() {
  const { reportId } = useParams({ from: "/reports/$reportId" });
  const navigate = useNavigate();
  const toast = useToast();
  const def = useMemo(
    () =>
      ALL_REPORTS.find((r) => r.id === reportId) ?? {
        id: reportId,
        title: reportId.replaceAll("-", " ").replaceAll(/\b\w/g, (c) => c.toUpperCase()),
        desc: "",
        icon: "profit-loss" as ReportIconKind,
      },
    [reportId],
  );

  usePageTitle(def.title);
  const profile = useBusinessProfile();
  const today = useToday();
  const DATE_PRESETS = useMemo(
    () => buildDatePresets(today, profile.fiscalYearStartMonth),
    [today, profile.fiscalYearStartMonth],
  );
  const thisYear = DATE_PRESETS[0];
  // Balance Sheet, Trial Balance and aging reports are point-in-time: one "as of" date.
  const asOfMode = isAsOfReport(reportId);
  const hasMethod = usesAccountingMethod(reportId);
  const defaultEnd = asOfMode ? today : thisYear.end;

  // The applied settings live in the URL, so reload, Back and shared links keep them.
  // An empty currency means "the business base currency".
  const search = useSearch({ from: "/reports/$reportId" }) as ReportSearch;
  const presetFromUrl = search.preset
    ? DATE_PRESETS.find((p) => p.value === search.preset)
    : undefined;
  const appliedPreset = presetFromUrl
    ? presetFromUrl.value
    : search.start || search.end
      ? "custom"
      : "thisYear";
  const appliedStart = presetFromUrl?.start ?? search.start ?? thisYear.start;
  const appliedEnd = asOfMode
    ? (search.asOf ?? search.end ?? today)
    : (presetFromUrl?.end ?? search.end ?? thisYear.end);
  const appliedMethod: "accrual" | "cash" = search.method ?? "accrual";
  const appliedCurrency = search.currency ?? "";
  // Profit and Loss only: compare with the previous period or year (FreshBooks "Compare Totals").
  const appliedCompare: ReportCompare | "" =
    reportId === "profit-loss" ? (search.compare ?? "") : "";

  const applySearch = (next: ReportSearch) =>
    navigate({ to: "/reports/$reportId", params: { reportId }, search: next });

  // Draft settings inside the right-hand slide-out Settings Drawer
  const [drawerOpen, setDrawerOpenState] = useState(false);
  const [draftPreset, setDraftPreset] = useState(appliedPreset);
  const [draftStart, setDraftStart] = useState(appliedStart);
  const [draftEnd, setDraftEnd] = useState(appliedEnd);
  const [draftMethod, setDraftMethod] = useState<"accrual" | "cash">(appliedMethod);
  const [draftCurrency, setDraftCurrency] = useState(appliedCurrency);
  const [draftCompare, setDraftCompare] = useState<ReportCompare | "">(appliedCompare);
  const draftError = asOfMode
    ? reportRangeError(draftEnd, draftEnd)
    : reportRangeError(draftStart, draftEnd);

  /** Opening the drawer starts from what is applied now. */
  const setDrawerOpen = (open: boolean | ((o: boolean) => boolean)) => {
    const next = typeof open === "function" ? open(drawerOpen) : open;
    if (next && !drawerOpen) {
      setDraftPreset(appliedPreset);
      setDraftStart(appliedStart);
      setDraftEnd(appliedEnd);
      setDraftMethod(appliedMethod);
      setDraftCurrency(appliedCurrency);
      setDraftCompare(appliedCompare);
    }
    setDrawerOpenState(next);
  };

  // Paper expansion & menus
  const [expanded, setExpanded] = useState(false);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);

  const handlePresetChange = (val: string) => {
    setDraftPreset(val);
    const found = DATE_PRESETS.find((p) => p.value === val);
    if (found && val !== "custom") {
      setDraftStart(found.start);
      setDraftEnd(found.end);
    }
  };

  const handleResetSettings = () => {
    setDraftPreset("thisYear");
    setDraftStart(thisYear.start);
    setDraftEnd(defaultEnd);
    setDraftMethod("accrual");
    setDraftCurrency("");
    setDraftCompare("");
    applySearch({});
    toast("Report settings reset to defaults", "success");
  };

  const handleApplySettings = () => {
    if (draftError) {
      toast(draftError, "error");
      return;
    }
    const next: ReportSearch = {};
    if (asOfMode) {
      if (draftEnd !== today) next.asOf = draftEnd;
    } else if (draftPreset === "custom") {
      next.start = draftStart;
      next.end = draftEnd;
    } else if (draftPreset !== "thisYear") {
      next.preset = draftPreset;
    }
    if (draftMethod === "cash") next.method = "cash";
    if (draftCurrency) next.currency = draftCurrency;
    if (draftCompare && reportId === "profit-loss") next.compare = draftCompare;
    applySearch(next);
    setDrawerOpenState(false);
    toast(
      `Applied ${draftCurrency || profile.currency} (${draftMethod === "cash" ? "Cash" : "Accrual"})`,
      "success",
    );
  };

  const { data, isLoading } = useQuery({
    queryKey: [
      "report",
      reportId,
      appliedStart,
      appliedEnd,
      appliedCurrency,
      appliedMethod,
      appliedCompare,
    ],
    queryFn: () => {
      const qs = new URLSearchParams(
        asOfMode
          ? { asOf: appliedEnd, end: appliedEnd, method: appliedMethod }
          : { start: appliedStart, end: appliedEnd, method: appliedMethod },
      );
      if (appliedCurrency) qs.set("currency", appliedCurrency);
      if (appliedCompare) qs.set("compare", appliedCompare);
      return apiGet<Report>(`/api/reports/${reportId}?${qs.toString()}`);
    },
  });

  const cur = data?.currency || appliedCurrency || profile.currency;
  const currencyOptions = (
    data?.availableCurrencies?.length ? data.availableCurrencies : [cur]
  ).map((c) => ({
    value: c,
    label: currencyLabel(c),
  }));
  const isProfitLoss = reportId === "profit-loss";
  const isWideReport =
    (data?.columns?.length ?? 0) > 6 ||
    isProfitLoss ||
    reportId === "revenue-by-client" ||
    reportId === "recurring-revenue";
  const isSheetExpanded = expanded || isWideReport;

  const handleExportCsv = () => {
    setMoreActionsOpen(false);
    if (!data) return;
    // Keep the grouping (client, account, category...) by carrying each section label
    // into a "Group" column instead of dropping section rows.
    // One pass, so each row gets the section above it (not the last section of the report).
    let group = "";
    const csvRows: Array<Record<string, string | number>> = [];
    for (const r of data.rows) {
      if (r.kind === "section") {
        group = r.label;
        if (!r.cells.some((c) => c !== "" && c !== null && c !== undefined)) continue;
      }
      const entries: Array<[string, string | number]> = [
        ["Group", r.kind === "section" ? r.label : group],
        [data.columns[0]?.label || "Account / Item", r.label],
        ...r.cells.map((c, i): [string, string | number] => [
          data.columns[i + 1]?.label ?? `Col ${i + 1}`,
          c,
        ]),
      ];
      csvRows.push(Object.fromEntries(entries));
    }
    exportCsv(
      asOfMode
        ? `${reportId}-as-of-${appliedEnd}-${cur}`
        : `${reportId}-${appliedStart}-to-${appliedEnd}-${cur}`,
      csvRows,
    );
    toast("Exported report for Excel (CSV)", "success");
  };

  const handlePrint = () => {
    setMoreActionsOpen(false);
    window.print();
  };

  const renderCell = (row: ReportRow, cell: string | number, colIdx: number) => {
    const col = data?.columns[colIdx + 1];
    if (cell === "" || cell === null || cell === undefined) return "";

    if (row.badgeCells) {
      return String(cell);
    }

    if (col?.num && typeof cell === "number") {
      if (row.kind === "total") {
        // Total labels already name the currency ("Net Profit (USD)"), so no code suffix here.
        return formatMoney2(cell, cur);
      }
      if (row.kind === "subtotal") {
        return formatMoney2(cell, cur);
      }
      if (isProfitLoss) {
        return formatNumber2(cell);
      }
      return money(cell, cur);
    }

    return String(cell);
  };

  return (
    <div style={{ position: "relative", paddingBottom: 64 }}>
      {/* Print only the report sheet (no app chrome, sidebar or toolbars). */}
      <style media="print">{reportPrintCss(isWideReport || (data?.columns.length ?? 0) > 5)}</style>
      {/* Top Header */}
      <div
        style={{
          maxWidth: isSheetExpanded ? "100%" : 880,
          margin: "0 auto 18px",
        }}
      >
        <button
          type="button"
          onClick={() => navigate({ to: "/reports" })}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 4,
            background: "none",
            border: 0,
            padding: 0,
            color: "var(--accent)",
            fontSize: 14,
            fontWeight: 600,
            cursor: "pointer",
            marginBottom: 8,
          }}
        >
          <ChevronLeft size={16} strokeWidth={2.4} />
          <span>Reports</span>
        </button>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 16,
            flexWrap: "wrap",
          }}
        >
          <h1
            style={{
              margin: 0,
              fontSize: 32,
              fontWeight: 800,
              color: "var(--text)",
              letterSpacing: "-0.02em",
            }}
          >
            {data?.title ?? def.title}
          </h1>

          <div className="actions" style={{ display: "flex", alignItems: "center", gap: 18 }}>
            {/* More Actions dropdown */}
            <div style={{ position: "relative" }}>
              <button
                type="button"
                onClick={() => setMoreActionsOpen((o) => !o)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  background: "none",
                  border: 0,
                  color: "#475569",
                  fontSize: 16,
                  fontWeight: 700,
                  cursor: "pointer",
                  padding: "8px 6px",
                }}
              >
                <span>More Actions</span>
                <ChevronDown size={18} strokeWidth={2.4} />
              </button>

              {moreActionsOpen && (
                <>
                  <div
                    style={{ position: "fixed", inset: 0, zIndex: 80 }}
                    onClick={() => setMoreActionsOpen(false)}
                  />
                  <div
                    style={{
                      position: "absolute",
                      right: 0,
                      top: "calc(100% + 4px)",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: 6,
                      boxShadow: "0 10px 25px rgba(15, 23, 42, 0.12)",
                      minWidth: 220,
                      zIndex: 90,
                      padding: "6px 0",
                    }}
                  >
                    <button
                      type="button"
                      onClick={handleExportCsv}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "9px 16px",
                        background: "none",
                        border: 0,
                        textAlign: "left",
                        fontSize: 13.5,
                        color: "#0f172a",
                        cursor: "pointer",
                      }}
                    >
                      <FileSpreadsheet size={16} style={{ color: "var(--accent)" }} />
                      <span>Export for Excel (CSV)</span>
                    </button>
                    <button
                      type="button"
                      onClick={handlePrint}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "9px 16px",
                        background: "none",
                        border: 0,
                        textAlign: "left",
                        fontSize: 13.5,
                        color: "#0f172a",
                        cursor: "pointer",
                      }}
                    >
                      <Printer size={16} style={{ color: "var(--accent)" }} />
                      <span>Print / Save as PDF</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Right-Edge < ⚙️ Settings Drawer Toggle Button */}
      <button
        type="button"
        onClick={() => setDrawerOpen((o) => !o)}
        aria-label="Report Settings"
        title="Report Settings (Date Range, Accounting Method, Currency)"
        style={{
          position: "fixed",
          top: 152,
          right: 0,
          zIndex: 75,
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRight: 0,
          borderRadius: "6px 0 0 6px",
          padding: "8px 10px",
          color: "#475569",
          cursor: "pointer",
          boxShadow: "0 2px 6px rgba(15, 23, 42, 0.08)",
        }}
      >
        <ChevronLeft size={16} />
        <Settings size={18} />
      </button>

      {/* Centered White Paper Report Sheet (max-width: 880px, or 100% when Expand is toggled or >6 columns) */}
      <div
        className="ui-paper-sheet report-print-area"
        style={{
          maxWidth: isSheetExpanded ? "100%" : 880,
          margin: "0 auto",
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: 8,
          boxShadow: "0 2px 8px rgba(15, 23, 42, 0.05)",
          padding: isWideReport ? "28px 16px 40px" : "42px 44px 56px",
          minHeight: 740,
          display: "flex",
          flexDirection: "column",
          transition: "max-width 0.2s ease",
        }}
      >
        {/* Paper Header */}
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 16,
            marginBottom: 28,
          }}
        >
          <div>
            <h2
              style={{
                margin: "0 0 8px 0",
                fontSize: 28,
                fontWeight: 700,
                color: "var(--accent)",
                letterSpacing: "-0.01em",
              }}
            >
              {data?.title ?? def.title}
            </h2>
            <div style={{ fontSize: 14, color: "#475569", lineHeight: 1.45 }}>
              {data?.companyName || profile.name || "Your Company"}
            </div>
            <div style={{ fontSize: 14, color: "#475569", lineHeight: 1.45 }}>
              {data?.subtitle ??
                (appliedMethod === "cash"
                  ? `Payments Collected (${cur})`
                  : `Income Billed (${cur})`)}
            </div>
            <div style={{ fontSize: 14, color: "#475569", lineHeight: 1.45 }}>
              {data?.dateRangeLabel ??
                (asOfMode ? `As of ${appliedEnd}` : `For ${appliedStart} - ${appliedEnd}`)}
            </div>
          </div>

          <div className="no-print" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              style={{
                background: "#f1f5f9",
                color: "#334155",
                border: "1px solid #cbd5e1",
                borderRadius: 999,
                padding: "5px 12px",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Settings size={13} />
              <span>
                {hasMethod ? `${cur} · ${appliedMethod === "cash" ? "Cash" : "Accrual"}` : cur}
              </span>
            </button>

            {/* Top-right ↗ Expand pill button */}
            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              style={{
                background: "#7c8b9e",
                color: "#ffffff",
                border: 0,
                borderRadius: 999,
                padding: "5px 14px",
                fontSize: 12.5,
                fontWeight: 600,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              {isSheetExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              <span>{isSheetExpanded ? "Collapse" : "Expand"}</span>
            </button>
          </div>
        </div>

        {/* Report Table */}
        {isLoading ? (
          <Loading />
        ) : !data || data.rows.length === 0 ? (
          <EmptyState message={data?.subtitle ?? "No data for this period."} />
        ) : (
          <div
            className="report-table-scroll"
            style={{
              overflowX: "auto",
              borderBottom: "1px solid #e2e8f0",
              paddingBottom: 6,
            }}
          >
            <table
              className={data.columns.length > 6 ? "ui-report-table--compact" : undefined}
              style={{
                width: "100%",
                minWidth: 0,
                borderCollapse: "collapse",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              <thead>
                <tr>
                  {data.columns.map((col, idx) => {
                    const compact = data.columns.length > 6;
                    return (
                      <th
                        key={col.key}
                        style={{
                          // Same alignment as the column's cells: numbers right, text left.
                          textAlign: idx === 0 || !col.num ? "left" : "right",
                          color: "var(--accent)",
                          fontSize: compact ? 11.5 : 12.5,
                          fontWeight: 600,
                          padding: compact ? "7px 4px" : "8px 12px",
                          borderBottom: "3px solid var(--accent)",
                          whiteSpace: "nowrap",
                          position: idx === 0 ? "sticky" : undefined,
                          left: idx === 0 ? 0 : undefined,
                          background: idx === 0 ? "#ffffff" : undefined,
                          zIndex: idx === 0 ? 1 : undefined,
                        }}
                      >
                        {col.label}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, rIdx) => {
                  const compact = data.columns.length > 6;
                  const isSection = row.kind === "section";
                  const isSubtotal = row.kind === "subtotal";
                  const isTotal = row.kind === "total";
                  const indentPx = compact
                    ? row.indentLevel === 2
                      ? 18
                      : row.indentLevel === 1 || row.indent
                        ? 10
                        : 2
                    : row.indentLevel === 2
                      ? 44
                      : row.indentLevel === 1 || row.indent
                        ? 24
                        : 8;

                  return (
                    <tr
                      key={rIdx}
                      style={{
                        borderTop: isTotal
                          ? "3px double #cbd5e1"
                          : isSubtotal
                            ? "1px solid #cbd5e1"
                            : undefined,
                        borderBottom: isTotal ? "3px double var(--text)" : "1px solid #e2e8f0",
                      }}
                    >
                      <td
                        style={{
                          padding: isSection
                            ? compact
                              ? "12px 4px 5px 2px"
                              : "18px 8px 8px 8px"
                            : compact
                              ? `7px 6px 7px ${indentPx}px`
                              : `9px 12px 9px ${indentPx}px`,
                          fontWeight: isSection || isSubtotal || isTotal ? 700 : 400,
                          fontSize: compact ? 11.5 : isTotal ? 13.5 : 13,
                          color: "var(--text)",
                          whiteSpace: "nowrap",
                          position: "sticky",
                          left: 0,
                          background: "#ffffff",
                          zIndex: 1,
                        }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 5,
                          }}
                        >
                          {row.icon === "cogs" && (
                            <FileText size={12} style={{ color: "#475569", flexShrink: 0 }} />
                          )}
                          <span>{row.label}</span>
                        </span>
                      </td>

                      {row.cells.map((cell, cIdx) => {
                        const col = data.columns[cIdx + 1];
                        const isNum = Boolean(col?.num);
                        const numVal = typeof cell === "number" ? cell : Number(cell);
                        const isPositiveClickable =
                          Boolean(row.clickable) && Number.isFinite(numVal) && numVal !== 0;
                        const isGreenMargin =
                          Boolean(row.badgeCells) &&
                          typeof cell === "string" &&
                          cell !== "0%" &&
                          !cell.startsWith("-");

                        return (
                          <td
                            key={cIdx}
                            onClick={() => {
                              if (isPositiveClickable && row.href) {
                                navigate({ to: row.href });
                              }
                            }}
                            style={{
                              padding: isSection
                                ? compact
                                  ? "12px 4px 5px"
                                  : "18px 12px 8px"
                                : compact
                                  ? "7px 4px"
                                  : "9px 12px",
                              textAlign: isNum || row.badgeCells ? "right" : "left",
                              fontWeight: isSubtotal || isTotal || row.badgeCells ? 700 : 400,
                              fontSize: compact ? 11.5 : isTotal ? 13.5 : 13,
                              color: isGreenMargin
                                ? "#2b8a00"
                                : isPositiveClickable
                                  ? "var(--accent)"
                                  : "var(--text)",
                              cursor: isPositiveClickable ? "pointer" : "default",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {renderCell(row, cell, cIdx)}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Footnotes at the bottom of the paper sheet */}
        {data?.footnotes && data.footnotes.length > 0 && (
          <div
            style={{
              marginTop: "auto",
              paddingTop: 56,
              display: "flex",
              flexDirection: "column",
              gap: 12,
              maxWidth: 680,
            }}
          >
            {data.footnotes.map((fn, idx) => (
              <p
                key={idx}
                style={{
                  margin: 0,
                  fontSize: 12.5,
                  color: "#64748b",
                  lineHeight: 1.5,
                }}
              >
                {fn}
              </p>
            ))}
          </div>
        )}
      </div>

      {/* Right-Hand Slide-Out Report Settings Panel (⚙️ Settings) */}
      {drawerOpen && (
        <>
          <div
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(15, 23, 42, 0.18)",
              zIndex: 110,
            }}
            onClick={() => setDrawerOpen(false)}
          />
          <aside
            aria-label="Report Settings"
            style={{
              position: "fixed",
              top: 0,
              right: 0,
              bottom: 0,
              width: 360,
              maxWidth: "92vw",
              background: "#ffffff",
              borderLeft: "1px solid #cbd5e1",
              boxShadow: "-8px 0 28px rgba(15, 23, 42, 0.14)",
              zIndex: 120,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {/* Drawer Header */}
            <div
              style={{
                padding: "18px 22px",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <h3
                  style={{
                    margin: 0,
                    fontSize: 18,
                    fontWeight: 800,
                    color: "var(--text)",
                  }}
                >
                  Settings
                </h3>
                <button
                  type="button"
                  onClick={handleResetSettings}
                  style={{
                    background: "none",
                    border: 0,
                    padding: 0,
                    color: "var(--accent)",
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Reset all
                </button>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close settings"
                style={{
                  background: "none",
                  border: 0,
                  color: "#64748b",
                  cursor: "pointer",
                  padding: 4,
                }}
              >
                <X size={20} />
              </button>
            </div>

            {/* Drawer Body */}
            <div
              style={{
                padding: "20px 22px",
                overflowY: "auto",
                flex: 1,
                display: "flex",
                flexDirection: "column",
                gap: 20,
              }}
            >
              {/* Point-in-time reports: a single "as of" date */}
              {asOfMode ? (
                <div>
                  <label
                    htmlFor="report-as-of"
                    style={{
                      display: "block",
                      fontSize: 13,
                      fontWeight: 700,
                      color: "var(--text)",
                      marginBottom: 6,
                    }}
                  >
                    As of
                  </label>
                  <input
                    id="report-as-of"
                    type="date"
                    className="input"
                    value={draftEnd}
                    onChange={(e) => setDraftEnd(e.target.value)}
                    style={{ width: "100%" }}
                  />
                  <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 6 }}>
                    Balances include every transaction up to and including this date.
                  </div>
                  {draftError && (
                    <div role="alert" style={{ fontSize: 12, color: "#b91c1c", marginTop: 6 }}>
                      {draftError}
                    </div>
                  )}
                </div>
              ) : (
                /* Date Range Preset */
                <div>
                  <label
                    style={{
                      display: "block",
                      fontSize: 13,
                      fontWeight: 700,
                      color: "var(--text)",
                      marginBottom: 6,
                    }}
                  >
                    Date Range
                  </label>
                  <select
                    className="input"
                    value={draftPreset}
                    onChange={(e) => handlePresetChange(e.target.value)}
                    style={{ width: "100%" }}
                  >
                    {DATE_PRESETS.map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.label}
                      </option>
                    ))}
                  </select>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 10,
                      marginTop: 10,
                    }}
                  >
                    <div>
                      <label
                        style={{
                          display: "block",
                          fontSize: 11.5,
                          color: "#64748b",
                          marginBottom: 4,
                        }}
                      >
                        Start Date
                      </label>
                      <input
                        type="date"
                        className="input"
                        value={draftStart}
                        onChange={(e) => {
                          setDraftPreset("custom");
                          setDraftStart(e.target.value);
                        }}
                      />
                    </div>
                    <div>
                      <label
                        style={{
                          display: "block",
                          fontSize: 11.5,
                          color: "#64748b",
                          marginBottom: 4,
                        }}
                      >
                        End Date
                      </label>
                      <input
                        type="date"
                        className="input"
                        value={draftEnd}
                        onChange={(e) => {
                          setDraftPreset("custom");
                          setDraftEnd(e.target.value);
                        }}
                      />
                    </div>
                  </div>
                  {draftError && (
                    <div role="alert" style={{ fontSize: 12, color: "#b91c1c", marginTop: 8 }}>
                      {draftError}
                    </div>
                  )}
                </div>
              )}

              {/* Accounting Method (only for reports it changes) */}
              {hasMethod && (
                <div>
                  <label
                    style={{
                      display: "block",
                      fontSize: 13,
                      fontWeight: 700,
                      color: "var(--text)",
                      marginBottom: 8,
                    }}
                  >
                    Accounting Method
                  </label>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 10,
                        padding: "10px 12px",
                        border:
                          draftMethod === "accrual"
                            ? "1.5px solid var(--accent)"
                            : "1px solid #cbd5e1",
                        background: draftMethod === "accrual" ? "#f0f7ff" : "#ffffff",
                        borderRadius: 6,
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="radio"
                        name="accountingMethod"
                        checked={draftMethod === "accrual"}
                        onChange={() => setDraftMethod("accrual")}
                        style={{ marginTop: 3 }}
                      />
                      <div>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text)" }}>
                          Accrual (Income Billed)
                        </div>
                        <div style={{ fontSize: 12, color: "#64748b" }}>
                          Includes invoices and expenses as soon as they are issued
                        </div>
                      </div>
                    </label>

                    <label
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 10,
                        padding: "10px 12px",
                        border:
                          draftMethod === "cash"
                            ? "1.5px solid var(--accent)"
                            : "1px solid #cbd5e1",
                        background: draftMethod === "cash" ? "#f0f7ff" : "#ffffff",
                        borderRadius: 6,
                        cursor: "pointer",
                      }}
                    >
                      <input
                        type="radio"
                        name="accountingMethod"
                        checked={draftMethod === "cash"}
                        onChange={() => setDraftMethod("cash")}
                        style={{ marginTop: 3 }}
                      />
                      <div>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text)" }}>
                          Cash (Payments Collected)
                        </div>
                        <div style={{ fontSize: 12, color: "#64748b" }}>
                          Includes income only when payments are collected
                        </div>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {/* Compare (Profit and Loss only) */}
              {reportId === "profit-loss" && (
                <div>
                  <label
                    htmlFor="report-compare"
                    style={{
                      display: "block",
                      fontSize: 13,
                      fontWeight: 700,
                      color: "var(--text)",
                      marginBottom: 6,
                    }}
                  >
                    Compare Totals
                  </label>
                  <select
                    id="report-compare"
                    className="input"
                    value={draftCompare}
                    onChange={(e) => setDraftCompare(e.target.value as ReportCompare | "")}
                    style={{ width: "100%" }}
                  >
                    <option value="">Don't compare</option>
                    <option value="previous-period">Previous Period</option>
                    <option value="previous-year">Previous Year</option>
                  </select>
                </div>
              )}

              {/* Currency Selector */}
              <div>
                <label
                  style={{
                    display: "block",
                    fontSize: 13,
                    fontWeight: 700,
                    color: "var(--text)",
                    marginBottom: 6,
                  }}
                >
                  Currency
                </label>
                <select
                  className="input"
                  value={draftCurrency || cur}
                  onChange={(e) => setDraftCurrency(e.target.value)}
                  style={{ width: "100%" }}
                >
                  {currencyOptions.map((c) => (
                    <option key={c.value} value={c.value}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Drawer Footer */}
            <div
              style={{
                padding: "14px 22px",
                borderTop: "1px solid #e2e8f0",
                display: "flex",
                justifyContent: "flex-end",
                gap: 10,
              }}
            >
              <button type="button" className="btn" onClick={() => setDrawerOpen(false)}>
                Close
              </button>
              <button
                type="button"
                onClick={handleApplySettings}
                disabled={Boolean(draftError)}
                style={{
                  opacity: draftError ? 0.5 : 1,
                  background: "var(--green)",
                  color: "#ffffff",
                  border: "1px solid #2e8f02",
                  borderRadius: 5,
                  padding: "8px 22px",
                  fontSize: 14,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Apply
              </button>
            </div>
          </aside>
        </>
      )}
    </div>
  );
}
