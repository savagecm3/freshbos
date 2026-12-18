import { useState } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import { readStorage, writeStorage } from "../../lib/storage";

export type OnboardingIllustrationType =
  | "client-magic"
  | "client-revenue"
  | "client-import"
  | "estimate-check"
  | "estimate-convert"
  | "proposal-ribbon"
  | "payment-eye"
  | "payment-chart"
  | "payment-coin"
  | "expense-receipt"
  | "expense-bank"
  | "expense-categories"
  | "project-flask"
  | "project-team"
  | "project-bill"
  | "timer-clock"
  | "timer-convert"
  | "timer-multi";

export type OnboardingColumn = {
  title: string;
  description: ReactNode;
  ctaLabel?: string;
  onCtaClick?: () => void;
  ctaHref?: string;
  illustration?: OnboardingIllustrationType;
  icon?: ReactNode;
};

export interface OnboardingBannerProps {
  headline: string;
  columns: OnboardingColumn[];
  storageKey?: string;
  onDismiss?: () => void;
  className?: string;
}

/**
 * Multi-color 64x64px circular SVG illustrations for onboarding banners.
 */
export function OnboardingIllustration({ type }: { type: OnboardingIllustrationType }) {
  switch (type) {
    case "client-magic":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#8CD790" />
          <path d="M22 33h20l-2-13H24l-2 13z" fill="#47A851" />
          <rect x="18" y="32" width="28" height="3.5" rx="1.75" fill="#2E7D32" />
          <rect x="23.5" y="29" width="17" height="3" fill="#E8F5E9" />
          <circle cx="27" cy="40" r="2.5" stroke="#1B5E20" strokeWidth="1.8" />
          <circle cx="37" cy="40" r="2.5" stroke="#1B5E20" strokeWidth="1.8" />
          <path d="M29.5 40h5" stroke="#1B5E20" strokeWidth="1.8" />
          <path
            d="M26 46c2 1.8 4 1.8 6 0 2 1.8 4 1.8 6 0"
            stroke="#1B5E20"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      );
    case "client-revenue":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#F48FB1" />
          <rect x="14" y="20" width="32" height="22" rx="2.5" fill="#FFFFFF" />
          <rect x="18" y="25" width="8" height="6" rx="1" fill="#F48FB1" />
          <rect x="29" y="25" width="13" height="2.5" rx="1" fill="#F8BBD0" />
          <rect x="29" y="30" width="10" height="2.5" rx="1" fill="#F8BBD0" />
          <rect x="18" y="35" width="18" height="2.5" rx="1" fill="#F48FB1" />
          <circle cx="41" cy="39" r="8" fill="#FFD54F" stroke="#F57F17" strokeWidth="2" />
          <path d="M47 45l5 5" stroke="#F57F17" strokeWidth="3" strokeLinecap="round" />
          <text x="41" y="42.5" textAnchor="middle" fill="#E65100" fontSize="10" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "client-import":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#81D4FA" />
          <rect
            x="18"
            y="22"
            width="30"
            height="21"
            rx="2"
            fill="#E1F5FE"
            stroke="#0288D1"
            strokeWidth="1.2"
          />
          <rect
            x="15"
            y="19"
            width="30"
            height="21"
            rx="2"
            fill="#FFFFFF"
            stroke="#0288D1"
            strokeWidth="1.5"
          />
          <rect x="19" y="24" width="9" height="10" rx="1" fill="#F48FB1" />
          <circle cx="23.5" cy="27.5" r="2" fill="#FFF" />
          <path d="M20.5 33c0-1.8 1.5-3 3-3s3 1.2 3 3" fill="#FFF" />
          <rect x="31" y="25" width="10" height="2" rx="1" fill="#29B6F6" />
          <rect x="31" y="29" width="10" height="2" rx="1" fill="#29B6F6" />
          <rect x="31" y="33" width="7" height="2" rx="1" fill="#29B6F6" />
        </svg>
      );
    case "estimate-check":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#FFD54F" />
          <rect x="19" y="14" width="26" height="36" rx="2.5" fill="#FFFFFF" />
          <rect x="23" y="19" width="10" height="3" rx="1" fill="#FFD54F" />
          <rect x="23" y="25" width="18" height="2" rx="1" fill="#CFD8DC" />
          <rect x="23" y="29" width="18" height="2" rx="1" fill="#CFD8DC" />
          <path
            d="M24 38l4 4 9-9"
            stroke="#43A047"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <text x="39" y="45" fill="#FBC02D" fontSize="11" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "estimate-convert":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#64B5F6" />
          <rect x="16" y="14" width="22" height="28" rx="2" fill="#BBDEFB" />
          <rect
            x="24"
            y="20"
            width="22"
            height="30"
            rx="2"
            fill="#FFFFFF"
            stroke="#1E88E5"
            strokeWidth="1.5"
          />
          <path d="M20 31c3-5 10-6 15-2" stroke="#F06292" strokeWidth="2.5" strokeLinecap="round" />
          <path d="M33 26l3 3-4 1" fill="#F06292" />
          <text x="35" y="43" textAnchor="middle" fill="#1E88E5" fontSize="11" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "proposal-ribbon":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#F48FB1" />
          <rect x="19" y="14" width="26" height="35" rx="2.5" fill="#FFFFFF" />
          <rect x="23" y="19" width="9" height="9" rx="1.5" fill="#F48FB1" />
          <path d="M27.5 21l2.5 5h-5l2.5-5z" fill="#FFF" />
          <rect x="23" y="32" width="18" height="2.2" rx="1" fill="#F8BBD0" />
          <rect x="23" y="36" width="18" height="2.2" rx="1" fill="#F8BBD0" />
          <rect x="23" y="40" width="12" height="2.2" rx="1" fill="#F48FB1" />
        </svg>
      );
    case "payment-eye":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#FFD54F" />
          <path
            d="M12 32c5-9 12-13 20-13s15 4 20 13c-5 9-12 13-20 13S17 41 12 32z"
            fill="#FFFFFF"
          />
          <circle cx="32" cy="32" r="8" fill="#81C784" />
          <circle cx="32" cy="32" r="3.5" fill="#1E88E5" />
        </svg>
      );
    case "payment-chart":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#81C784" />
          <rect x="17" y="14" width="26" height="34" rx="2" fill="#FFFFFF" />
          <rect x="22" y="31" width="4" height="11" fill="#A5D6A7" />
          <rect x="28" y="25" width="4" height="17" fill="#66BB6A" />
          <rect x="34" y="21" width="4" height="21" fill="#43A047" />
          <circle cx="38" cy="39" r="7.5" fill="#FFF" stroke="#FBC02D" strokeWidth="2.5" />
          <text x="38" y="42.5" textAnchor="middle" fill="#F9A825" fontSize="9.5" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "payment-coin":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#1E88E5" />
          <path
            d="M12 28h12M10 33h14M14 38h10"
            stroke="#90CAF9"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx="37" cy="32" r="13" fill="#FFD54F" stroke="#FBC02D" strokeWidth="2" />
          <text x="37" y="37" textAnchor="middle" fill="#F57F17" fontSize="15" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "expense-receipt":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#64B5F6" />
          <path d="M21 15h22v34l-3.5-2.5-3.5 2.5-4-2.5-4 2.5-3.5-2.5L21 49V15z" fill="#FFFFFF" />
          <rect x="25" y="22" width="14" height="2.2" rx="1" fill="#90CAF9" />
          <rect x="25" y="27" width="14" height="2.2" rx="1" fill="#90CAF9" />
          <text x="32" y="41" textAnchor="middle" fill="#1E88E5" fontSize="11" fontWeight="800">
            $
          </text>
          <circle cx="19" cy="18" r="7" fill="#0D47A1" />
          <path d="M17.5 15l4.5 3-4.5 3v-6z" fill="#FFF" />
        </svg>
      );
    case "expense-bank":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#A5D6A7" />
          <path d="M32 16L16 25h32L32 16z" fill="#FFFFFF" />
          <rect x="19" y="27" width="4" height="14" fill="#FFFFFF" />
          <rect x="27" y="27" width="4" height="14" fill="#FFFFFF" />
          <rect x="35" y="27" width="4" height="14" fill="#FFFFFF" />
          <rect x="41" y="27" width="4" height="14" fill="#FFFFFF" />
          <rect x="16" y="42" width="32" height="4" rx="1" fill="#FFFFFF" />
          <circle cx="43" cy="24" r="6" fill="#F48FB1" />
        </svg>
      );
    case "expense-categories":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#64B5F6" />
          <path d="M22 15h20v34l-3.5-2.5-3.5 2.5-3-2.5-3 2.5-3.5-2.5L22 49V15z" fill="#FFFFFF" />
          <circle cx="22" cy="31" r="7" fill="#F48FB1" />
          <path d="M22 28v6M19 31h6" stroke="#FFF" strokeWidth="2" strokeLinecap="round" />
          <text x="34" y="40" textAnchor="middle" fill="#1E88E5" fontSize="11" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "project-flask":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#A5D6A7" />
          <path
            d="M27 17h10M29 17v10l-10 18a2 2 0 001.8 3h22.4a2 2 0 001.8-3L35 27V17"
            stroke="#FFFFFF"
            strokeWidth="2.5"
            fill="#FFFFFF"
          />
          <path d="M22 44l4-8h12l4 8H22z" fill="#F48FB1" />
          <circle cx="31" cy="39" r="2" fill="#FFF" />
          <circle cx="35" cy="42" r="1.5" fill="#FFF" />
        </svg>
      );
    case "project-team":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#FFE082" />
          <circle cx="32" cy="24" r="6" fill="#0D233A" />
          <circle cx="23" cy="38" r="6" fill="#1E88E5" />
          <circle cx="41" cy="38" r="6" fill="#43A047" />
        </svg>
      );
    case "project-bill":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#81D4FA" />
          <path d="M24 18h8M26 18v8l-8 16h20l-8-16v-8" fill="#FFFFFF" />
          <path d="M20 39l3-6h10l3 6H20z" fill="#F48FB1" />
          <circle cx="42" cy="35" r="8" fill="#FFFFFF" stroke="#29B6F6" strokeWidth="1.5" />
          <text x="42" y="39" textAnchor="middle" fill="#0288D1" fontSize="11" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "timer-clock":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#81D4FA" />
          <circle cx="32" cy="34" r="15" fill="#FFFFFF" stroke="#0288D1" strokeWidth="2" />
          <path d="M26 16h12M32 16v3" stroke="#0288D1" strokeWidth="2.5" strokeLinecap="round" />
          <text x="32" y="39" textAnchor="middle" fill="#0288D1" fontSize="14" fontWeight="800">
            $
          </text>
        </svg>
      );
    case "timer-convert":
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#FFE082" />
          <rect x="18" y="15" width="24" height="32" rx="2" fill="#FFFFFF" />
          <rect x="22" y="21" width="14" height="2.5" rx="1" fill="#FFE082" />
          <rect x="22" y="26" width="16" height="2" rx="1" fill="#CFD8DC" />
          <circle cx="39" cy="38" r="8" fill="#F48FB1" />
          <path d="M39 34v4l3 2" stroke="#FFF" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case "timer-multi":
    default:
      return (
        <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <circle cx="32" cy="32" r="32" fill="#F48FB1" />
          <circle cx="32" cy="21" r="8" fill="#FFFFFF" stroke="#D81B60" strokeWidth="1.8" />
          <path d="M32 17v4l3 2" stroke="#D81B60" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="22" cy="39" r="8" fill="#FFFFFF" stroke="#D81B60" strokeWidth="1.8" />
          <path d="M22 35v4l3 2" stroke="#D81B60" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="42" cy="39" r="8" fill="#FFFFFF" stroke="#D81B60" strokeWidth="1.8" />
          <path d="M42 35v4l3 2" stroke="#D81B60" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
  }
}

/**
 * 3-column illustrated onboarding banner card:
 * Centered 22px `var(--accent)` headline, top-right `×` dismiss button (persisted in `localStorage`),
 * and 3 columns separated by vertical `1px solid #e2e8f0` dividers.
 */
export function OnboardingBanner({
  headline,
  columns,
  storageKey,
  onDismiss,
  className = "",
}: OnboardingBannerProps) {
  const fullKey = storageKey ? `freshbos:onboard:${storageKey}` : undefined;
  const legacyKey = storageKey ? `fb:onboard:${storageKey}` : undefined;
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (!fullKey) return false;
    return readStorage(fullKey, legacyKey) === "1";
  });

  if (dismissed) return null;

  const handleDismiss = () => {
    if (fullKey) {
      writeStorage(fullKey, "1");
    }
    setDismissed(true);
    onDismiss?.();
  };

  return (
    <section className={`ui-onboard-banner ${className}`.trim()} aria-label={headline}>
      <button
        type="button"
        className="ui-onboard-dismiss"
        aria-label="Dismiss banner"
        onClick={handleDismiss}
      >
        <X size={18} />
      </button>
      <h2 className="ui-onboard-headline">{headline}</h2>
      <div className="ui-onboard-cols">
        {columns.map((col, idx) => (
          <div className="ui-onboard-col" key={col.title || idx}>
            <div className="ui-onboard-illus">
              {col.icon ? (
                col.icon
              ) : (
                <OnboardingIllustration type={col.illustration ?? "client-magic"} />
              )}
            </div>
            <h4>{col.title}</h4>
            <p>
              {col.description}{" "}
              {col.ctaLabel &&
                (col.onCtaClick ? (
                  <button type="button" className="ui-onboard-cta" onClick={col.onCtaClick}>
                    {col.ctaLabel}
                  </button>
                ) : col.ctaHref ? (
                  <a
                    className="ui-onboard-cta"
                    href={col.ctaHref}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {col.ctaLabel}
                  </a>
                ) : null)}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * Horizontal pro-tip banner.
 */
export function ProTipBanner({
  storageKey,
  children,
}: {
  storageKey?: string;
  children: ReactNode;
}) {
  const fullKey = storageKey ? `freshbos:protip:${storageKey}` : undefined;
  const legacyKey = storageKey ? `fb:protip:${storageKey}` : undefined;
  const [dismissed, setDismissed] = useState<boolean>(() => {
    if (!fullKey) return false;
    return readStorage(fullKey, legacyKey) === "1";
  });

  if (dismissed) return null;

  return (
    <div className="ui-protip-banner">
      <svg
        width="44"
        height="44"
        viewBox="0 0 44 44"
        fill="none"
        aria-hidden="true"
        style={{ flex: "none" }}
      >
        <circle cx="22" cy="22" r="22" fill="#F48FB1" />
        <rect x="12" y="15" width="20" height="15" rx="2" fill="#FFD54F" />
        <path d="M15 15l7-4 7 4" fill="#FFF59D" />
      </svg>
      <div style={{ fontSize: 13.5, lineHeight: 1.5, color: "var(--text)" }}>{children}</div>
      <button
        type="button"
        className="ui-onboard-dismiss"
        aria-label="Dismiss tip"
        onClick={() => {
          if (fullKey) writeStorage(fullKey, "1");
          setDismissed(true);
        }}
      >
        <X size={16} />
      </button>
    </div>
  );
}
