import { APP_NAME } from "../../shared/app-info";

/**
 * Freshbos logo mark: a stacked-ledger glyph (three offset bars over a rounded tile).
 * Original artwork; keep in sync with public/favicon.svg.
 */
export function LogoMark({ size = 28, title = APP_NAME }: { size?: number; title?: string }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} role="img" aria-label={title}>
      <rect width="32" height="32" rx="8" fill="#0f766e" />
      <rect x="8" y="8" width="16" height="4" rx="2" fill="#ffffff" />
      <rect x="8" y="14" width="11" height="4" rx="2" fill="#ffffff" />
      <rect x="8" y="20" width="6" height="4" rx="2" fill="#99f6e4" />
    </svg>
  );
}

export function Logo({ size = 28, light = false }: { size?: number; light?: boolean }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
      <LogoMark size={size} />
      <span
        style={{
          fontWeight: 800,
          fontSize: Math.round(size * 0.68),
          letterSpacing: "-0.02em",
          color: light ? "#ffffff" : "var(--text)",
        }}
      >
        {APP_NAME}
      </span>
    </span>
  );
}
