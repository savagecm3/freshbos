import { useState } from "react";
import type { ReactNode } from "react";
import {
  Mail,
  MapPin,
  Paperclip,
  Printer,
  Server,
  Tag,
  Utensils,
  Wrench,
  X,
  Coins,
} from "lucide-react";
import { readStorage, writeStorage } from "../../lib/storage";

/** Enter/Space activate a div with role="button", like a real button. */
function activateOnKey(e: { key: string; preventDefault: () => void }, fn: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fn();
  }
}

const TOP_BAR_COLORS = ["#8fd19e", "#f3b27a", "#6eb5f7", "#c490e4"];

export interface RecentCardsSectionProps {
  title?: string;
  storageKey?: string;
  allowHide?: boolean;
  rightAction?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * "Recently Active" / "Recently Updated" 4-column portrait card grid section.
 */
export function RecentCardsSection({
  title = "Recently Active",
  storageKey,
  allowHide = false,
  rightAction,
  children,
  className = "",
}: RecentCardsSectionProps) {
  const fullKey = storageKey ? `freshbos:recent-hide:${storageKey}` : undefined;
  const legacyKey = storageKey ? `fb:recent-hide:${storageKey}` : undefined;
  const [hidden, setHidden] = useState<boolean>(() => {
    if (!fullKey) return false;
    return readStorage(fullKey, legacyKey) === "1";
  });

  const toggleHide = () => {
    const next = !hidden;
    setHidden(next);
    if (fullKey) {
      writeStorage(fullKey, next ? "1" : "0");
    }
  };

  return (
    <section className={`ui-recent-sec ${className}`.trim()}>
      <div className="ui-recent-head">
        <h3>{title}</h3>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          {rightAction}
          {allowHide && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ color: "var(--text-muted)", fontWeight: 600 }}
              onClick={toggleHide}
            >
              {hidden ? "Show recently active cards" : "Hide recently active cards"}
            </button>
          )}
        </div>
      </div>
      {!hidden && <div className="ui-recent-grid">{children}</div>}
    </section>
  );
}

// ---------- 1. RecentClientCard ----------
export interface RecentClientCardProps {
  organization: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  country?: string | null;
  avatarUrl?: string | null;
  accentColor?: string;
  index?: number;
  onClick?: () => void;
}

export function RecentClientCard({
  organization,
  contactName,
  email,
  phone,
  country,
  avatarUrl,
  accentColor,
  index = 0,
  onClick,
}: RecentClientCardProps) {
  const barColor = accentColor ?? TOP_BAR_COLORS[index % TOP_BAR_COLORS.length];
  const initial = (organization || contactName || "?").trim().charAt(0).toUpperCase();

  return (
    <div
      className="ui-portrait-frame"
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => activateOnKey(e, onClick) : undefined}
    >
      <div className="ui-portrait-inner">
        <div className="ui-portrait-topbar" style={{ background: barColor }} />
        <div className="ui-client-card-body">
          <div className="ui-client-card-top">
            <div className="ui-client-avatar" style={{ borderColor: barColor }}>
              {avatarUrl ? (
                <img
                  src={avatarUrl}
                  alt=""
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                initial
              )}
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="ui-client-org" title={organization}>
                {organization}
              </div>
              {contactName && contactName !== organization && (
                <div className="ui-client-contact" title={contactName}>
                  {contactName}
                </div>
              )}
            </div>
          </div>
          {email && (
            <div className="ui-client-meta" title={email}>
              <Mail size={14} style={{ flex: "none", color: "#64748b" }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{email}</span>
            </div>
          )}
          {country && (
            <div className="ui-client-meta" title={country}>
              <MapPin size={14} style={{ flex: "none", color: "#64748b" }} />
              <span>{country}</span>
            </div>
          )}
          {!country && phone && (
            <div className="ui-client-meta" title={phone}>
              <span>{phone}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- 2. RecentDocumentCard (Invoices & Estimates) ----------
export interface RecentDocumentCardProps {
  documentNumber: string;
  clientName: string;
  contactName?: string | null;
  issueDate: string;
  amountFormatted: string;
  status: string;
  accentColor?: string;
  onClick?: () => void;
}

function normalizeBandStatus(status: string): { cls: string; label: string } {
  const s = (status || "Draft").toLowerCase();
  if (s.includes("overdue")) return { cls: "overdue", label: "Overdue" };
  if (s.includes("declined")) return { cls: "declined", label: "Declined" };
  if (s.includes("paid") && !s.includes("unpaid") && !s.includes("partial"))
    return { cls: "paid", label: "Paid" };
  if (s.includes("accepted")) return { cls: "accepted", label: "Accepted" };
  if (s.includes("viewed")) return { cls: "viewed", label: "Viewed" };
  if (s.includes("partial")) return { cls: "partial", label: "Partial" };
  if (s.includes("invoiced")) return { cls: "invoiced", label: "Invoiced" };
  if (s.includes("sent")) return { cls: "sent", label: "Sent" };
  if (s.includes("draft")) return { cls: "draft", label: "Draft" };
  return { cls: "outstanding", label: status };
}

export function RecentDocumentCard({
  documentNumber,
  clientName,
  contactName,
  issueDate,
  amountFormatted,
  status,
  accentColor,
  onClick,
}: RecentDocumentCardProps) {
  const band = normalizeBandStatus(status);
  return (
    <div
      className="ui-portrait-frame"
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => activateOnKey(e, onClick) : undefined}
    >
      <div className="ui-portrait-inner">
        {accentColor && <div className="ui-portrait-topbar" style={{ background: accentColor }} />}
        <div className="ui-doc-card-body">
          <div className="ui-doc-num">{documentNumber}</div>
          <div className="ui-doc-client" title={clientName}>
            {clientName}
          </div>
          {contactName && contactName !== clientName && (
            <div className="ui-doc-date" style={{ fontSize: 12 }}>
              {contactName}
            </div>
          )}
          <div className="ui-doc-date">{issueDate}</div>
        </div>
        <div className="ui-doc-amt-row">
          <span />
          <span>{amountFormatted}</span>
        </div>
        <div className={`ui-doc-band ${band.cls}`}>{band.label}</div>
      </div>
    </div>
  );
}

// ---------- 3. RecentReceiptCard (Expenses with sawtooth bottom) ----------
export interface RecentReceiptCardProps {
  category: string;
  merchant: string;
  date: string;
  amountFormatted: string;
  taxFormatted?: string | null;
  hasReceipt?: boolean;
  accentColor?: string;
  index?: number;
  showRemove?: boolean;
  onRemove?: () => void;
  onClick?: () => void;
}

const RECEIPT_COLORS = ["#84cc16", "var(--blue)", "#f59e0b", "#ec4899"];

export function CategoryIcon({ category }: { category: string }) {
  const c = (category || "").toLowerCase();
  if (c.includes("suppl") || c.includes("hardw") || c.includes("equip")) {
    return <Wrench size={14} style={{ color: "#84cc16", flex: "none" }} />;
  }
  if (c.includes("host") || c.includes("softw") || c.includes("internet")) {
    return <Server size={14} style={{ color: "var(--accent)", flex: "none" }} />;
  }
  if (c.includes("bank") || c.includes("fee") || c.includes("finan")) {
    return <Coins size={14} style={{ color: "#f59e0b", flex: "none" }} />;
  }
  if (c.includes("office") || c.includes("print")) {
    return <Printer size={14} style={{ color: "var(--accent)", flex: "none" }} />;
  }
  if (c.includes("meal") || c.includes("food") || c.includes("uncat")) {
    return <Utensils size={14} style={{ color: "#ef4444", flex: "none" }} />;
  }
  return <Tag size={14} style={{ color: "#64748b", flex: "none" }} />;
}

export function RecentReceiptCard({
  category,
  merchant,
  date,
  amountFormatted,
  taxFormatted,
  hasReceipt,
  accentColor,
  index = 0,
  showRemove,
  onRemove,
  onClick,
}: RecentReceiptCardProps) {
  const barColor = accentColor ?? RECEIPT_COLORS[index % RECEIPT_COLORS.length];

  return (
    <div className="ui-receipt-card-wrap ui-recent-card--receipt">
      <div
        className="ui-receipt-card"
        onClick={onClick}
        role={onClick ? "button" : undefined}
        tabIndex={onClick ? 0 : undefined}
      >
        <div className="ui-receipt-inner">
          <div className="ui-portrait-topbar" style={{ background: barColor }} />
          <div className="ui-doc-card-body">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12.5,
                color: "var(--text-muted)",
              }}
            >
              <CategoryIcon category={category} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {category || "Uncategorized"}
              </span>
            </div>
            <div className="ui-doc-client" style={{ fontSize: 14, marginTop: 8 }} title={merchant}>
              {merchant || "Expense"}
            </div>
            <div className="ui-doc-date">{date}</div>
          </div>
          <div className="ui-doc-amt-row" style={{ paddingBottom: 10 }}>
            <span>{hasReceipt && <Paperclip size={14} style={{ color: "#64748b" }} />}</span>
            <div style={{ textAlign: "right" }}>
              <div>{amountFormatted}</div>
              {taxFormatted && (
                <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }}>
                  {taxFormatted}
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="ui-receipt-sawtooth" aria-hidden="true">
          <svg
            viewBox="0 0 210 12"
            preserveAspectRatio="none"
            style={{ width: "100%", height: 12, display: "block", overflow: "visible" }}
          >
            <path
              d="M 0,0 L 0,2 L 7.5,10 L 15,2 L 22.5,10 L 30,2 L 37.5,10 L 45,2 L 52.5,10 L 60,2 L 67.5,10 L 75,2 L 82.5,10 L 90,2 L 97.5,10 L 105,2 L 112.5,10 L 120,2 L 127.5,10 L 135,2 L 142.5,10 L 150,2 L 157.5,10 L 165,2 L 172.5,10 L 180,2 L 187.5,10 L 195,2 L 202.5,10 L 210,2 L 210,0 Z"
              fill="#ffffff"
            />
            <path
              d="M 0,0 L 0,2 L 7.5,10 L 15,2 L 22.5,10 L 30,2 L 37.5,10 L 45,2 L 52.5,10 L 60,2 L 67.5,10 L 75,2 L 82.5,10 L 90,2 L 97.5,10 L 105,2 L 112.5,10 L 120,2 L 127.5,10 L 135,2 L 142.5,10 L 150,2 L 157.5,10 L 165,2 L 172.5,10 L 180,2 L 187.5,10 L 195,2 L 202.5,10 L 210,2 L 210,0"
              fill="none"
              stroke="#cfd7e3"
              strokeWidth="1.25"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        </div>
      </div>
      {onRemove && (
        <button
          type="button"
          className={`ui-receipt-remove-btn ${showRemove ? "visible" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          Remove <X size={13} />
        </button>
      )}
    </div>
  );
}
