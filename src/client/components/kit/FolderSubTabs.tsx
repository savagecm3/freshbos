import { Fragment, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export type FolderTab<T extends string = string> = {
  value: T;
  label: ReactNode;
  count?: number;
  badge?: ReactNode;
};

export interface FolderSubTabsProps<T extends string = string> {
  tabs: Array<FolderTab<T> | T>;
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

/**
 * Boxed folder sub-tabs:
 * e.g. `Clients | Sent Emails`, Client Detail's 10 scrollable tabs (`Invoices | Recurring Templates | ... >`),
 * `Invoice Payments | Checkout Link Payments | Other Income`,
 * `All Accounts | Asset | Liability | Equity | Income | Expense`.
 */
export function FolderSubTabs<T extends string = string>({
  tabs,
  value,
  onChange,
  className = "",
}: FolderSubTabsProps<T>) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const normalized: FolderTab<T>[] = tabs.map((t) =>
    typeof t === "string" ? { value: t, label: t } : t,
  );

  const updateScrollButtons = () => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  };

  useEffect(() => {
    updateScrollButtons();
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateScrollButtons, { passive: true });
    window.addEventListener("resize", updateScrollButtons);
    return () => {
      el.removeEventListener("scroll", updateScrollButtons);
      window.removeEventListener("resize", updateScrollButtons);
    };
  }, [tabs.length]);

  const scrollByAmount = (dx: number) => {
    scrollRef.current?.scrollBy({ left: dx, behavior: "smooth" });
  };

  return (
    <div className={`ui-folder-tabs-wrap ${className}`.trim()} role="tablist">
      {canScrollLeft && (
        <button
          type="button"
          className="ui-folder-scroll-btn"
          aria-label="Scroll tabs left"
          onClick={() => scrollByAmount(-220)}
        >
          <ChevronLeft size={16} />
        </button>
      )}
      <div className="ui-folder-tabs-scroll" ref={scrollRef}>
        {normalized.map((tab, idx) => {
          const isActive = tab.value === value;
          const prevActive = idx > 0 && normalized[idx - 1].value === value;
          const showDiv = idx > 0 && !isActive && !prevActive;
          return (
            <Fragment key={tab.value}>
              {showDiv && <span className="ui-folder-tab-div" aria-hidden="true" />}
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`ui-folder-tab ${isActive ? "active" : ""}`}
                onClick={() => onChange(tab.value)}
              >
                <span>{tab.label}</span>
                {typeof tab.count === "number" && (
                  <span style={{ marginLeft: 6, opacity: 0.75, fontSize: 12 }}>({tab.count})</span>
                )}
                {tab.badge && <span style={{ marginLeft: 6 }}>{tab.badge}</span>}
              </button>
            </Fragment>
          );
        })}
      </div>
      {canScrollRight && (
        <button
          type="button"
          className="ui-folder-scroll-btn"
          aria-label="Scroll tabs right"
          onClick={() => scrollByAmount(220)}
        >
          <ChevronRight size={16} />
        </button>
      )}
    </div>
  );
}
