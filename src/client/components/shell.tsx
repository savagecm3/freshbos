import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PushSettings } from "./push-settings";
import { TwoFactorSettings } from "./two-factor-settings";
import type { FormEvent, ReactNode } from "react";
import { formatPageTitle, titleForPath } from "../lib/page-title";
import { Link, Outlet, useMatches, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Bell,
  BookOpen,
  CheckCheck,
  ChevronRight,
  Clock,
  CreditCard,
  FileText,
  FolderKanban,
  HelpCircle,
  Keyboard,
  LayoutDashboard,
  LogOut,
  Menu,
  KeyRound,
  MessageSquare,
  Receipt,
  Search,
  Settings,
  Timer,
  User,
  Users,
  Wallet,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { APP_NAME, FEEDBACK_URL, REPO_URL } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { UpdateBanner } from "./UpdateBanner";
import { useToast } from "./toast";
import { FloatingTimer, openFloatingTimer } from "./kit/FloatingTimer";
import { LogoMark } from "./Logo";
import { NoAccessScreen } from "./route-status";
import { ApiError, apiGet, apiSend, errorMessage, useExpenses, useResourceList } from "../lib/api";
import { useBusinessProfile } from "../lib/business";
import { money as formatMoney } from "../lib/format";
import { timezoneOptions } from "../lib/locale-options";
import { MIN_PASSWORD_LENGTH, passwordProblem, useSession } from "../lib/session";
import type { SessionHandle, SessionPermissions, SessionUser } from "../lib/session";
import { LoginScreen } from "../pages/login";
import { OnboardingWizard } from "../pages/onboarding";

export type { SessionUser } from "../lib/session";

type NavLeaf = { label: string; to: string; moduleKey?: string };
type NavEntry = {
  label: string;
  to: string;
  moduleKey?: string;
  icon?: LucideIcon;
  hasChevron?: boolean;
  children?: NavLeaf[];
};

const PRIMARY_NAV: NavEntry[] = [
  { label: "Dashboard", to: "/", moduleKey: "dashboard", icon: LayoutDashboard },
  { label: "Clients", to: "/clients", moduleKey: "clients", icon: Users },
  { label: "Estimates", to: "/estimates", moduleKey: "estimates", icon: FileText },
  {
    label: "Invoices",
    to: "/invoices",
    moduleKey: "invoices",
    icon: Receipt,
    children: [
      { label: "Recurring Templates", to: "/recurring-templates", moduleKey: "invoices" },
      { label: "Retainers", to: "/retainers", moduleKey: "invoices" },
    ],
  },
  {
    label: "Payments",
    to: "/payments",
    moduleKey: "payments",
    icon: CreditCard,
    children: [
      { label: "Online Payments", to: "/online-payments", moduleKey: "payments" },
      { label: "Checkout Links", to: "/checkout-links", moduleKey: "payments" },
    ],
  },
  {
    label: "Expenses",
    to: "/expenses",
    moduleKey: "expenses",
    icon: Wallet,
    children: [
      { label: "Recurring Expenses", to: "/recurring-expenses", moduleKey: "expenses" },
      { label: "Mileage", to: "/mileage", moduleKey: "expenses" },
      { label: "Bills", to: "/bills", moduleKey: "bills" },
      { label: "Vendors", to: "/vendors", moduleKey: "vendors" },
      { label: "Uploads", to: "/uploads", moduleKey: "expenses" },
    ],
  },
  { label: "Projects", to: "/projects", moduleKey: "projects", icon: FolderKanban },
  { label: "Time Tracking", to: "/time-tracking", moduleKey: "timeTracking", icon: Clock },
  {
    label: "Accounting",
    to: "/accounting",
    moduleKey: "accounting",
    icon: BookOpen,
    children: [
      { label: "Journal Entries", to: "/journal-entries", moduleKey: "accounting" },
      { label: "Chart of Accounts", to: "/accounts", moduleKey: "accounting" },
      { label: "Tax Payments", to: "/tax-payments", moduleKey: "accounting" },
      { label: "Bank Reconciliation", to: "/banking/reconcile", moduleKey: "banking" },
    ],
  },
  { label: "Reports", to: "/reports", moduleKey: "reports", icon: BarChart3 },
];

const UTILITY_NAV: NavEntry[] = [
  { label: "Apps", to: "/apps", moduleKey: "apps" },
  { label: "Team Members", to: "/team-members", moduleKey: "teamMembers" },
  { label: "Items and Services", to: "/items", moduleKey: "itemsAndServices" },
  { label: "Bank Connections", to: "/banking", moduleKey: "banking" },
  { label: "Settings", to: "/settings", moduleKey: "settings", hasChevron: true },
];

const SHORTCUTS_LIST: Array<{
  keys: [string, string];
  label: string;
  to: string;
  moduleKey: string;
}> = [
  { keys: ["g", "d"], label: "Go to Dashboard", to: "/", moduleKey: "dashboard" },
  { keys: ["g", "c"], label: "Go to Clients", to: "/clients", moduleKey: "clients" },
  { keys: ["g", "e"], label: "Go to Estimates", to: "/estimates", moduleKey: "estimates" },
  { keys: ["g", "i"], label: "Go to Invoices", to: "/invoices", moduleKey: "invoices" },
  { keys: ["g", "p"], label: "Go to Payments", to: "/payments", moduleKey: "payments" },
  { keys: ["g", "x"], label: "Go to Expenses", to: "/expenses", moduleKey: "expenses" },
  { keys: ["g", "j"], label: "Go to Projects", to: "/projects", moduleKey: "projects" },
  {
    keys: ["g", "t"],
    label: "Go to Time Tracking",
    to: "/time-tracking",
    moduleKey: "timeTracking",
  },
  { keys: ["g", "a"], label: "Go to Accounting", to: "/accounting", moduleKey: "accounting" },
  { keys: ["g", "r"], label: "Go to Reports", to: "/reports", moduleKey: "reports" },
  { keys: ["c", "i"], label: "Create New Invoice", to: "/invoices/new", moduleKey: "invoices" },
  { keys: ["c", "e"], label: "Create New Estimate", to: "/estimates/new", moduleKey: "estimates" },
  { keys: ["c", "c"], label: "Create New Client", to: "/clients/new", moduleKey: "clients" },
  { keys: ["c", "x"], label: "Create New Expense", to: "/expenses/new", moduleKey: "expenses" },
];

const DOCS_URL = `${REPO_URL}#readme`;

function canUse(permissions: SessionPermissions, moduleKey: string | undefined): boolean {
  if (!moduleKey) return true;
  return permissions.modules[moduleKey] === true;
}

/** The first main-menu page this member may open (members without Dashboard access land there instead of on "/"). */
function firstAllowedPath(permissions: SessionPermissions): string | null {
  const entry = PRIMARY_NAV.find((item) => canUse(permissions, item.moduleKey));
  return entry ? entry.to : null;
}

function isPublicPath(pathname: string): boolean {
  return (
    pathname === "/portal" ||
    pathname === "/recovery" ||
    pathname.startsWith("/checkout/") ||
    pathname.startsWith("/c/") ||
    pathname.startsWith("/view/invoice/") ||
    pathname.startsWith("/view/estimate/")
  );
}

export function AppShell() {
  const currentPathname = useRouterState({ select: (s) => s.location.pathname });
  // Default tab title for the page ("Invoices · Freshbos"). A layout effect, so a page's own
  // usePageTitle (a normal effect) runs after it and wins.
  useLayoutEffect(() => {
    document.title = formatPageTitle(titleForPath(currentPathname));
  }, [currentPathname]);
  if (isPublicPath(currentPathname)) {
    return <Outlet />;
  }
  return <AuthGate pathname={currentPathname} />;
}

function AuthGate({ pathname }: { pathname: string }) {
  const session = useSession();
  const navigate = useNavigate();
  const state = session.state;

  // Signed-in users who land on /login go to the dashboard.
  useEffect(() => {
    if (state?.authenticated && pathname === "/login") navigate({ to: "/" });
  }, [state?.authenticated, pathname, navigate]);

  if (session.isLoading) {
    return (
      <div className="auth-page" aria-busy="true">
        <LogoMark size={40} />
        <p className="muted">Loading…</p>
      </div>
    );
  }

  if (!state) {
    // Recovery mode (the database couldn't start after an update): every API call answers 503.
    const body =
      session.error instanceof ApiError ? (session.error.body as { recovery?: boolean }) : null;
    if (body?.recovery) {
      return (
        <div className="auth-page">
          <div className="auth-card">
            <h1 className="auth-title">{APP_NAME} couldn't start after an update</h1>
            <p className="muted">
              The database couldn't be updated. The owner can restore it to before the update.
            </p>
            <a className="btn primary" href="/recovery">
              Go to recovery
            </a>
          </div>
        </div>
      );
    }
    return (
      <div className="auth-page">
        <div className="auth-card">
          <h1 className="auth-title">Can't reach the server</h1>
          <p className="muted">
            {errorMessage(session.error, `${APP_NAME} couldn't load your session.`)}
          </p>
          <button type="button" className="btn primary" onClick={() => session.retry()}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  if (state.needsSetup) {
    return <OnboardingWizard onFinished={session.refreshSession} />;
  }

  if (!state.authenticated || !state.user) {
    return <LoginScreen onAuthenticated={session.refreshSession} />;
  }

  // The OAuth consent screen (connecting an MCP app) stands alone, without the app's navigation.
  if (pathname === "/oauth/consent") return <Outlet />;

  return <AuthenticatedShell session={session} user={state.user} />;
}

function AuthenticatedShell({ session, user }: { session: SessionHandle; user: SessionUser }) {
  // Pages format money/dates with the business currency and locale, so load the profile before rendering them.
  const profile = useBusinessProfile();
  if (profile.isLoading) {
    return (
      <div className="auth-page" aria-busy="true">
        <LogoMark size={40} />
        <p className="muted">Loading…</p>
      </div>
    );
  }
  return <AuthenticatedApp session={session} user={user} />;
}

function AuthenticatedApp({ session, user }: { session: SessionHandle; user: SessionUser }) {
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  // Route guard: every in-app route declares its permission module (route-tree staticData.module).
  // The server enforces access on the API too; this keeps users out of pages they can't use.
  const requiredModule = useMatches({
    select: (matches) => {
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i].staticData?.module;
        if (m) return m;
      }
      return undefined;
    },
  });
  const [accountProfileModalOpen, setAccountProfileModalOpen] = useState(false);
  // Off-canvas navigation on small screens; closes whenever the route changes.
  const [navOpen, setNavOpen] = useState(false);
  const currentPath = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => setNavOpen(false), [currentPath]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);
  const permissions = session.state?.permissions ?? { modules: {}, capabilities: {} };
  const routeAllowed = canUse(permissions, requiredModule);
  const navigate = useNavigate();
  const homePath = firstAllowedPath(permissions);
  // Members without the Dashboard module (e.g. employees) start on their first allowed page.
  useEffect(() => {
    if (
      !routeAllowed &&
      requiredModule === "dashboard" &&
      homePath &&
      homePath !== "/" &&
      window.location.pathname === "/"
    ) {
      void navigate({ to: homePath, replace: true });
    }
  }, [routeAllowed, requiredModule, homePath, navigate]);
  const toast = useToast();
  const chordPrefixRef = useRef<"g" | "c" | null>(null);
  const chordTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable)
        return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsModalOpen((v) => !v);
        return;
      }
      if (e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (!chordPrefixRef.current && (key === "g" || key === "c")) {
        chordPrefixRef.current = key as "g" | "c";
        if (chordTimeoutRef.current) window.clearTimeout(chordTimeoutRef.current);
        chordTimeoutRef.current = window.setTimeout(() => {
          chordPrefixRef.current = null;
        }, 1100);
        return;
      }

      if (chordPrefixRef.current) {
        const prefix = chordPrefixRef.current;
        chordPrefixRef.current = null;
        if (chordTimeoutRef.current) window.clearTimeout(chordTimeoutRef.current);
        const match = SHORTCUTS_LIST.find((s) => s.keys[0] === prefix && s.keys[1] === key);
        if (match && canUse(permissions, match.moduleKey)) {
          e.preventDefault();
          navigate({ to: match.to });
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, permissions]);

  const handleLogout = async () => {
    try {
      await session.logout();
      navigate({ to: "/login" });
    } catch (err) {
      toast(`Sign-out failed: ${errorMessage(err)}`, "error");
    }
  };

  return (
    <div className={`app-shell ${navOpen ? "nav-open" : ""}`}>
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <Sidebar session={session} permissions={permissions} />
      {navOpen ? (
        <div className="sidebar-scrim" aria-hidden="true" onClick={() => setNavOpen(false)} />
      ) : null}
      <div className="main">
        <TopBar
          navOpen={navOpen}
          onToggleNav={() => setNavOpen((v) => !v)}
          user={user}
          permissions={permissions}
          onOpenShortcuts={() => setShortcutsModalOpen(true)}
          onOpenAccountProfile={() => setAccountProfileModalOpen(true)}
          onLogout={handleLogout}
        />
        <main className="content" id="main-content" tabIndex={-1}>
          <UpdateBanner role={permissions.role} />
          {routeAllowed ? <Outlet /> : <NoAccessScreen homeTo={firstAllowedPath(permissions)} />}
        </main>
      </div>

      {canUse(permissions, "timeTracking") ? <FloatingTimer /> : null}

      {accountProfileModalOpen ? (
        <AccountProfileModal
          session={session}
          user={user}
          permissions={permissions}
          onClose={() => setAccountProfileModalOpen(false)}
        />
      ) : null}

      {shortcutsModalOpen ? (
        <ShortcutsModal permissions={permissions} onClose={() => setShortcutsModalOpen(false)} />
      ) : null}
    </div>
  );
}

function ShortcutsModal({
  permissions,
  onClose,
}: {
  permissions: SessionPermissions;
  onClose: () => void;
}) {
  useEscape(onClose);
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        style={{ width: 540 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h3 id="shortcuts-title">Keyboard Shortcuts</h3>
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            Press these keys one after the other, anywhere outside a text field. Press{" "}
            <kbd className="kbd">?</kbd> to toggle this list.
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            {SHORTCUTS_LIST.filter((sc) => canUse(permissions, sc.moduleKey)).map((sc) => (
              <div key={sc.label} className="shortcut-row">
                <span>{sc.label}</span>
                <span style={{ display: "inline-flex", gap: 4 }}>
                  {sc.keys.map((k, idx) => (
                    <kbd key={idx} className="kbd">
                      {k}
                    </kbd>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn primary" onClick={onClose}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

function useEscape(onEscape: () => void) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onEscape]);
}

function Sidebar({
  session,
  permissions,
}: {
  session: SessionHandle;
  permissions: SessionPermissions;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const profile = useBusinessProfile();
  const businessName = session.state?.business?.name || profile.name || APP_NAME;
  const roleLabel = permissions.roleLabel || session.state?.user?.role || "";

  const visiblePrimaryNav = PRIMARY_NAV.filter((entry) => canUse(permissions, entry.moduleKey)).map(
    (entry) => ({
      ...entry,
      children: entry.children?.filter((child) => canUse(permissions, child.moduleKey)),
    }),
  );
  const visibleUtilityNav = UTILITY_NAV.filter((entry) => canUse(permissions, entry.moduleKey));

  const businessHeader = (
    <>
      <span className="biz-avatar">{(businessName.trim()[0] || "?").toUpperCase()}</span>
      <div style={{ textAlign: "left", minWidth: 0 }}>
        <div className="biz-name">{businessName}</div>
        {roleLabel ? <div className="biz-role">{roleLabel}</div> : null}
      </div>
    </>
  );

  return (
    <aside className="sidebar" id="app-sidebar">
      {canUse(permissions, "settings") ? (
        <Link
          to="/settings/$section"
          params={{ section: "business" }}
          className="biz-switcher"
          style={{ width: "calc(100% - 24px)" }}
          title="Business settings"
        >
          {businessHeader}
          <ChevronRight size={16} style={{ marginLeft: "auto", opacity: 0.85, flexShrink: 0 }} />
        </Link>
      ) : (
        <div className="biz-switcher" style={{ width: "calc(100% - 24px)", cursor: "default" }}>
          {businessHeader}
        </div>
      )}
      <nav className="nav" aria-label="Main">
        {visiblePrimaryNav.map((entry) => (
          <NavGroup key={entry.to} entry={entry} pathname={pathname} />
        ))}
        {visibleUtilityNav.length > 0 && <div className="nav-divider" />}
        {visibleUtilityNav.map((entry) => (
          <NavGroup key={entry.to} entry={entry} pathname={pathname} isUtility />
        ))}
      </nav>

      <div className="sidebar-footer">
        <a
          href={FEEDBACK_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="sidebar-feedback"
        >
          <MessageSquare size={14} /> Feedback
        </a>
        <span className="sidebar-brand" aria-label={`${APP_NAME} ${APP_VERSION}`}>
          <LogoMark size={22} />
          <span>{APP_NAME}</span>
          <span className="sidebar-version" title={`Build ${APP_COMMIT}`}>
            v{APP_VERSION}
          </span>
        </span>
      </div>
    </aside>
  );
}

function AccountProfileModal({
  session,
  user,
  permissions,
  onClose,
}: {
  session: SessionHandle;
  user: SessionUser;
  permissions: SessionPermissions;
  onClose: () => void;
}) {
  const toast = useToast();
  const navigate = useNavigate();
  useEscape(onClose);

  const [firstName, setFirstName] = useState(user.firstName);
  const [lastName, setLastName] = useState(user.lastName);
  const [email, setEmail] = useState(user.email);
  const [phone, setPhone] = useState(user.phone);
  const [timezone, setTimezone] = useState(user.timezone);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const timezones = useMemo(() => {
    const list = timezoneOptions();
    if (timezone && !list.some((z) => z.value === timezone))
      list.unshift({ value: timezone, label: timezone });
    return list;
  }, [timezone]);

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (!firstName.trim()) return setProfileError("First name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      return setProfileError("Enter a valid email address.");
    setProfileError(null);
    setSavingProfile(true);
    try {
      await apiSend("/api/auth/profile", "PUT", {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        timezone,
      });
      await session.refreshSession();
      toast("Profile saved", "success");
    } catch (err) {
      setProfileError(errorMessage(err, "Couldn't save your profile."));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!currentPassword) return setPasswordError("Enter your current password.");
    const problem = passwordProblem(newPassword, confirmPassword);
    if (problem) return setPasswordError(problem);
    setPasswordError(null);
    setSavingPassword(true);
    try {
      await apiSend("/api/auth/change-password", "POST", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      toast("Password changed", "success");
    } catch (err) {
      setPasswordError(errorMessage(err, "Couldn't change your password."));
    } finally {
      setSavingPassword(false);
    }
  };

  const roleLabel = permissions.roleLabel || user.role;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-title"
        style={{ width: 620 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head" style={{ gap: 10 }}>
          <span className="avatar">{user.initials}</span>
          <div>
            <h3 id="account-title">Your account</h3>
            <div className="muted" style={{ fontSize: 12 }}>
              {user.email}
              {roleLabel ? ` · ${roleLabel}` : ""}
            </div>
          </div>
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSaveProfile} noValidate>
          <div className="modal-body">
            <h4 className="modal-section-title">Profile</h4>
            {profileError ? (
              <div className="auth-error" role="alert">
                {profileError}
              </div>
            ) : null}
            <div className="form-grid">
              <div className="field">
                <label htmlFor="acct-first">First name</label>
                <input
                  id="acct-first"
                  className="input"
                  autoComplete="given-name"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-last">Last name</label>
                <input
                  id="acct-last"
                  className="input"
                  autoComplete="family-name"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-email">Email</label>
                <input
                  id="acct-email"
                  type="email"
                  className="input"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-phone">Phone</label>
                <input
                  id="acct-phone"
                  type="tel"
                  className="input"
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                />
              </div>
              <div className="field full">
                <label htmlFor="acct-tz">Timezone</label>
                <select
                  id="acct-tz"
                  className="select"
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                >
                  {timezones.map((z) => (
                    <option key={z.value} value={z.value}>
                      {z.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="btn primary" disabled={savingProfile}>
                {savingProfile ? "Saving…" : "Save profile"}
              </button>
            </div>
          </div>
        </form>

        <form
          onSubmit={handleChangePassword}
          noValidate
          style={{ borderTop: "1px solid var(--border)" }}
        >
          <div className="modal-body">
            <h4 className="modal-section-title">Change password</h4>
            {passwordError ? (
              <div className="auth-error" role="alert">
                {passwordError}
              </div>
            ) : null}
            <div className="form-grid">
              <div className="field full">
                <label htmlFor="acct-current-pw">Current password</label>
                <input
                  id="acct-current-pw"
                  type="password"
                  className="input"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="acct-new-pw">New password</label>
                <input
                  id="acct-new-pw"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
                <span className="field-hint">At least {MIN_PASSWORD_LENGTH} characters.</span>
              </div>
              <div className="field">
                <label htmlFor="acct-confirm-pw">Confirm new password</label>
                <input
                  id="acct-confirm-pw"
                  type="password"
                  className="input"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="btn" disabled={savingPassword}>
                {savingPassword ? "Changing…" : "Change password"}
              </button>
            </div>
          </div>
        </form>

        <TwoFactorSettings />

        <PushSettings />

        <div className="modal-foot" style={{ justifyContent: "space-between" }}>
          {canUse(permissions, "settings") ? (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => {
                onClose();
                navigate({ to: "/settings/$section", params: { section: "profile" } });
              }}
            >
              Open profile settings →
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="btn ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function NavGroup({
  entry,
  pathname,
  isUtility = false,
}: {
  entry: NavEntry;
  pathname: string;
  isUtility?: boolean;
}) {
  const childActive =
    entry.children?.some((c) => pathname === c.to || pathname.startsWith(`${c.to}/`)) ?? false;
  const selfActive =
    pathname === entry.to || (entry.to !== "/" && pathname.startsWith(`${entry.to}/`));
  const [manualOpen, setManualOpen] = useState(false);

  const hasChildren = Boolean(entry.children && entry.children.length > 0);
  const isExpanded = hasChildren && (selfActive || childActive || manualOpen);
  const Icon = entry.icon;

  return (
    <div className={`nav-group ${isExpanded ? "group-open" : ""}`}>
      <div style={{ position: "relative" }}>
        <Link
          to={entry.to}
          className={`nav-item ${isUtility ? "nav-item--utility" : ""} ${selfActive || childActive ? "active" : ""}`}
        >
          {Icon ? <Icon size={18} /> : null}
          <span>{entry.label}</span>
          {!hasChildren && entry.hasChevron ? <ChevronRight className="chev" size={15} /> : null}
        </Link>
        {hasChildren ? (
          <button
            type="button"
            className="nav-chev-btn"
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${entry.label}`}
            aria-expanded={isExpanded}
            onClick={() => setManualOpen((v) => !v)}
          >
            <ChevronRight className={`chev ${isExpanded ? "open" : ""}`} size={15} />
          </button>
        ) : null}
      </div>
      {entry.children && isExpanded && (
        <div className="nav-sub">
          {entry.children.map((c) => {
            const isChildCurrent = pathname === c.to || pathname.startsWith(`${c.to}/`);
            return (
              <Link key={c.to} to={c.to} className={`nav-item ${isChildCurrent ? "active" : ""}`}>
                {c.label}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

type NotificationItem = {
  id: string;
  title: string;
  message: string;
  createdAt: string;
  to: string;
  read: boolean;
};

type NotificationsResponse = {
  data?: Array<Record<string, unknown>>;
  notifications?: Array<Record<string, unknown>>;
};

function relativeTime(iso: string): string {
  if (!iso) return "";
  const t = new Date(
    iso.includes("T") || iso.includes(" ") ? iso.replace(" ", "T") : iso,
  ).getTime();
  if (Number.isNaN(t)) return "";
  const diffSec = Math.round((t - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < 60) return rtf.format(diffSec, "second");
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), "day");
  return new Date(t).toLocaleDateString();
}

/** Only allow in-app links from notification payloads. */
function safeInternalPath(value: unknown): string {
  const s = typeof value === "string" ? value : "";
  return s.startsWith("/") && !s.startsWith("//") ? s : "/";
}

function toNotification(raw: Record<string, unknown>, idx: number): NotificationItem {
  return {
    id: String(raw.id ?? `notif-${idx}`),
    title: String(raw.title ?? ""),
    message: String(raw.message ?? raw.text ?? ""),
    createdAt: String(raw.createdAt ?? raw.date ?? ""),
    to: safeInternalPath(raw.linkUrl ?? raw.to ?? raw.href),
    read: raw.read === true,
  };
}

function amountOf(row: Record<string, unknown>): { value: unknown; currency: string | undefined } {
  const amt = row.amount;
  if (amt && typeof amt === "object") {
    const a = amt as { amount?: unknown; code?: unknown };
    return { value: a.amount, currency: typeof a.code === "string" ? a.code : undefined };
  }
  const code = row.currencyCode ?? row.currency_code;
  return { value: amt, currency: typeof code === "string" && code ? code : undefined };
}

function TopBar({
  navOpen,
  onToggleNav,
  user,
  permissions,
  onOpenShortcuts,
  onOpenAccountProfile,
  onLogout,
}: {
  navOpen: boolean;
  onToggleNav: () => void;
  user: SessionUser;
  permissions: SessionPermissions;
  onOpenShortcuts: () => void;
  onOpenAccountProfile: () => void;
  onLogout: () => Promise<void>;
}) {
  const [open, setOpen] = useState<"search" | "notifications" | "help" | "account" | null>(null);
  const [search, setSearch] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();

  // Search data is only fetched while the search box is open, and only for modules the user can see.
  const searching = open === "search";
  const clientsQuery = useResourceList<Record<string, unknown>>("clients", undefined, {
    enabled: searching && canUse(permissions, "clients"),
  });
  const invoicesQuery = useResourceList<Record<string, unknown>>("invoices", undefined, {
    enabled: searching && canUse(permissions, "invoices"),
  });
  const estimatesQuery = useResourceList<Record<string, unknown>>("estimates", undefined, {
    enabled: searching && canUse(permissions, "estimates"),
  });
  const expensesQuery = useExpenses(undefined, {
    enabled: searching && canUse(permissions, "expenses"),
  });

  const notificationsQuery = useQuery({
    queryKey: ["notifications"],
    queryFn: () => apiGet<NotificationsResponse>("/api/notifications"),
    staleTime: 30_000,
    retry: false,
    // The notifications menu shows its own error state.
    meta: { silentError: true },
  });

  const notifications = useMemo<NotificationItem[]>(() => {
    const list = notificationsQuery.data?.data ?? notificationsQuery.data?.notifications ?? [];
    return Array.isArray(list) ? list.map(toNotification) : [];
  }, [notificationsQuery.data]);

  const unreadCount = notifications.filter((n) => !n.read).length;

  const markRead = async (body: { ids?: string[]; all?: boolean }) => {
    try {
      await apiSend("/api/notifications/mark-read", "POST", body);
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    } catch (err) {
      toast(`Couldn't update notifications: ${errorMessage(err)}`, "error");
    }
  };

  const handleNotificationClick = (n: NotificationItem) => {
    setOpen(null);
    if (!n.read) void markRead({ ids: [n.id] });
    navigate({ to: n.to });
  };

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(null);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const searchResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return null;
    const match = (...parts: unknown[]) =>
      parts
        .map((p) => (typeof p === "string" || typeof p === "number" ? String(p) : ""))
        .join(" ")
        .toLowerCase()
        .includes(q);

    const clients = (clientsQuery.data ?? [])
      .filter((c) => match(c.organization, c.fname, c.lname, c.firstName, c.lastName, c.email))
      .slice(0, 4);
    const invoices = (invoicesQuery.data ?? [])
      .filter((inv) =>
        match(inv.invoice_number, inv.invoiceNumber, inv.current_organization, inv.description),
      )
      .slice(0, 4);
    const estimates = (estimatesQuery.data ?? [])
      .filter((est) =>
        match(est.estimate_number, est.estimateNumber, est.current_organization, est.description),
      )
      .slice(0, 3);
    const expenses = (expensesQuery.data ?? [])
      .filter((exp) => match(exp.vendor, exp.category_name, exp.notes))
      .slice(0, 4);
    return { clients, invoices, estimates, expenses };
  }, [search, clientsQuery.data, invoicesQuery.data, estimatesQuery.data, expensesQuery.data]);

  const searchLoading =
    clientsQuery.isLoading ||
    invoicesQuery.isLoading ||
    estimatesQuery.isLoading ||
    expensesQuery.isLoading;

  const go = (to: string) => {
    setOpen(null);
    setSearch("");
    navigate({ to });
  };

  return (
    <header className="topbar" ref={ref}>
      <button
        type="button"
        className="icon-btn nav-toggle"
        aria-label={navOpen ? "Close navigation" : "Open navigation"}
        aria-expanded={navOpen}
        aria-controls="app-sidebar"
        onClick={onToggleNav}
      >
        {navOpen ? <X size={18} /> : <Menu size={18} />}
      </button>
      {searching && (
        <div className="search-wrap" style={{ maxWidth: 460, position: "relative" }}>
          <Search />
          <input
            className="input"
            autoFocus
            aria-label="Search"
            placeholder="Search clients, invoices, estimates, expenses…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(null);
            }}
          />
          {searchResults ? (
            <div className="global-search-pop" style={{ left: 0, right: "auto", width: 460 }}>
              {searchResults.clients.length === 0 &&
              searchResults.invoices.length === 0 &&
              searchResults.estimates.length === 0 &&
              searchResults.expenses.length === 0 ? (
                <div
                  style={{
                    padding: 18,
                    textAlign: "center",
                    color: "var(--text-muted)",
                    fontSize: 13,
                  }}
                >
                  {searchLoading ? "Searching…" : `No matching records for “${search}”`}
                </div>
              ) : (
                <div className="global-search-results">
                  {searchResults.clients.length > 0 ? (
                    <div>
                      <div className="global-search-group-lbl">Clients</div>
                      {searchResults.clients.map((c) => {
                        const id = String(c.sourceId ?? c.id ?? "");
                        const name =
                          String(c.organization || "").trim() ||
                          [c.fname ?? c.firstName, c.lname ?? c.lastName]
                            .filter(Boolean)
                            .join(" ") ||
                          "Client";
                        return (
                          <button
                            key={id}
                            type="button"
                            className="global-search-item"
                            onClick={() => go(`/clients/${encodeURIComponent(id)}`)}
                          >
                            <span>{name}</span>
                            <span className="muted" style={{ fontSize: 12 }}>
                              {String(c.email ?? "")}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {searchResults.invoices.length > 0 ? (
                    <div>
                      <div className="global-search-group-lbl">Invoices</div>
                      {searchResults.invoices.map((inv) => {
                        const id = String(inv.sourceId ?? inv.id ?? "");
                        const { value, currency } = amountOf(inv);
                        return (
                          <button
                            key={id}
                            type="button"
                            className="global-search-item"
                            onClick={() => go(`/invoices/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              #{String(inv.invoice_number ?? inv.invoiceNumber ?? id)}
                              {inv.current_organization
                                ? ` — ${String(inv.current_organization)}`
                                : ""}
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(value as number | string, currency)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {searchResults.estimates.length > 0 ? (
                    <div>
                      <div className="global-search-group-lbl">Estimates</div>
                      {searchResults.estimates.map((est) => {
                        const id = String(est.sourceId ?? est.id ?? "");
                        const { value, currency } = amountOf(est);
                        return (
                          <button
                            key={id}
                            type="button"
                            className="global-search-item"
                            onClick={() => go(`/estimates/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              #{String(est.estimate_number ?? est.estimateNumber ?? id)}
                              {est.current_organization
                                ? ` — ${String(est.current_organization)}`
                                : ""}
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(value as number | string, currency)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {searchResults.expenses.length > 0 ? (
                    <div>
                      <div className="global-search-group-lbl">Expenses</div>
                      {searchResults.expenses.map((exp) => {
                        const id = String(exp.sourceId ?? exp.source_id ?? "");
                        return (
                          <button
                            key={id}
                            type="button"
                            className="global-search-item"
                            onClick={() => go(`/expenses/${encodeURIComponent(id)}`)}
                          >
                            <span>
                              {exp.vendor || "Expense"} — {exp.category_name || "Uncategorized"}
                            </span>
                            <span style={{ fontWeight: 600 }}>
                              {formatMoney(
                                exp.amount,
                                exp.currencyCode || exp.currency_code || undefined,
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      <div className="spacer" />

      <button
        type="button"
        className="icon-btn"
        title="Search"
        aria-label="Search"
        onClick={() => setOpen(searching ? null : "search")}
      >
        <Search size={19} />
      </button>

      <div className="dropdown">
        <button
          type="button"
          className="icon-btn"
          title="Notifications"
          aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : "Notifications"}
          onClick={() => setOpen(open === "notifications" ? null : "notifications")}
        >
          <Bell size={19} />
          {unreadCount > 0 ? (
            <span className="notif-badge">{unreadCount > 9 ? "9+" : unreadCount}</span>
          ) : null}
        </button>
        {open === "notifications" && (
          <div className="menu" style={{ width: 360 }}>
            <div className="notif-head">
              <span>Notifications</span>
              {unreadCount > 0 ? (
                <button
                  type="button"
                  className="link-btn"
                  style={{ width: "auto" }}
                  onClick={() => markRead({ all: true })}
                >
                  <CheckCheck size={13} /> Mark all as read
                </button>
              ) : null}
            </div>
            <div style={{ maxHeight: 360, overflowY: "auto" }}>
              {notificationsQuery.isLoading ? (
                <div className="notif-empty">Loading…</div>
              ) : notificationsQuery.isError ? (
                <div className="notif-empty">Couldn't load notifications.</div>
              ) : notifications.length === 0 ? (
                <div className="notif-empty">You're all caught up.</div>
              ) : (
                notifications.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className={`notif-item ${n.read ? "" : "unread"}`}
                    onClick={() => handleNotificationClick(n)}
                  >
                    <span className="notif-title">{n.title}</span>
                    {n.message ? <span className="notif-msg">{n.message}</span> : null}
                    {n.createdAt ? (
                      <span className="faint notif-when">{relativeTime(n.createdAt)}</span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      <div className="dropdown">
        <button
          type="button"
          className="icon-btn"
          title="Help"
          aria-label="Help"
          onClick={() => setOpen(open === "help" ? null : "help")}
        >
          <HelpCircle size={19} />
        </button>
        {open === "help" && (
          <div className="menu" style={{ width: 235 }} onClick={() => setOpen(null)}>
            <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
              <BookOpen size={16} /> Documentation
            </a>
            <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
              <MessageSquare size={16} /> Send feedback / report a bug
            </a>
            {canUse(permissions, "timeTracking") ? (
              <button type="button" onClick={() => openFloatingTimer()}>
                <Timer size={16} /> Open timer
              </button>
            ) : null}
            <button type="button" onClick={onOpenShortcuts}>
              <Keyboard size={16} /> Keyboard shortcuts
            </button>
          </div>
        )}
      </div>

      <div className="dropdown">
        <button
          type="button"
          className="avatar-btn"
          title={`${user.name} (${user.email})`}
          aria-label="Account menu"
          onClick={() => setOpen(open === "account" ? null : "account")}
        >
          <span>{user.initials}</span>
        </button>
        {open === "account" && (
          <div className="account-menu">
            <div className="account-menu-head">
              <span className="avatar">{user.initials}</span>
              <div style={{ minWidth: 0 }}>
                <div className="name">{user.name}</div>
                <div
                  className="muted"
                  style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis" }}
                >
                  {user.email}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(null);
                onOpenAccountProfile();
              }}
            >
              <User size={16} /> Your account
            </button>
            {canUse(permissions, "settings") ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(null);
                  navigate({ to: "/settings" });
                }}
              >
                <Settings size={16} /> Settings
              </button>
            ) : (
              // Members without Settings still manage their own API tokens.
              <button
                type="button"
                onClick={() => {
                  setOpen(null);
                  navigate({ to: "/settings/mcp" });
                }}
              >
                <KeyRound size={16} /> API &amp; MCP
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setOpen(null);
                void onLogout();
              }}
            >
              <LogOut size={16} /> Log out
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

export function Section({
  title,
  actions,
  children,
}: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="card mb">
      {title && (
        <div className="card-head">
          <h2>{title}</h2>
          {actions && <div className="actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
