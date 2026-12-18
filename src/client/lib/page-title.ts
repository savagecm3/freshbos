// Browser tab titles: "Invoices · Freshbos", "Invoice 0042 · Freshbos" (pages may set a more specific
// title with usePageTitle), "Profit and Loss · Freshbos".
import { useEffect } from "react";
import { APP_NAME } from "../../shared/app-info";

const SECTION_TITLES: Record<string, string> = {
  "": "Dashboard",
  login: "Sign in",
  "reset-password": "Reset password",
  clients: "Clients",
  invoices: "Invoices",
  estimates: "Estimates",
  "recurring-templates": "Recurring Templates",
  retainers: "Retainers",
  payments: "Payments",
  "online-payments": "Online Payments",
  "checkout-links": "Checkout Links",
  expenses: "Expenses",
  bills: "Bills",
  vendors: "Vendors",
  uploads: "Uploads",
  projects: "Projects",
  "time-tracking": "Time Tracking",
  accounting: "Accounting",
  "journal-entries": "Journal Entries",
  "tax-payments": "Tax Payments",
  accounts: "Chart of Accounts",
  reports: "Reports",
  items: "Items & Services",
  "team-members": "Team Members",
  banking: "Banking",
  apps: "Apps",
  settings: "Settings",
  checkout: "Checkout",
  c: "Checkout",
  view: "",
};

const SINGULAR: Record<string, string> = {
  clients: "Client",
  invoices: "Invoice",
  estimates: "Estimate",
  expenses: "Expense",
  projects: "Project",
  items: "Item",
  vendors: "Vendor",
  bills: "Bill",
};

const SETTINGS_SECTIONS: Record<string, string> = {
  business: "Business",
  finance: "Tax & Financial",
  brand: "Brand Appearance",
  emails: "Email",
  payments: "Online Payments",
  notifications: "Notifications",
  "payment-options": "Payment Options",
  "time-tracking": "Time Tracking",
  "recurring-templates": "Recurring Templates",
  accounting: "Accounting",
  profile: "Profile",
  import: "Import",
  ai: "AI",
  mcp: "MCP",
};

const titleCase = (slug: string) =>
  slug.replaceAll("-", " ").replaceAll(/\b\w/g, (c) => c.toUpperCase());

/** The default tab title for a path, without the app name. */
export function titleForPath(pathname: string): string {
  const parts = pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  const [section = "", second, third] = parts;
  if (section === "view") return second === "estimate" ? "Estimate" : "Invoice";
  const base = SECTION_TITLES[section] ?? titleCase(section);
  if (!second) return base;
  if (section === "settings") return `Settings: ${SETTINGS_SECTIONS[second] ?? titleCase(second)}`;
  if (section === "reports") return titleCase(second);
  if (section === "payments" && second === "online") return "Online Payments";
  if (section === "payments" && second === "checkout-links") return "Checkout Links";
  const one = SINGULAR[section] ?? base;
  if (second === "new") return `New ${one}`;
  if (third === "edit") return `Edit ${one}`;
  return one;
}

export function formatPageTitle(title: string): string {
  const t = title.trim();
  return t ? `${t} · ${APP_NAME}` : APP_NAME;
}

/** Sets the tab title while the calling component is mounted ("Invoice 0042 · Freshbos"). */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    if (!title) return;
    document.title = formatPageTitle(title);
  }, [title]);
}
