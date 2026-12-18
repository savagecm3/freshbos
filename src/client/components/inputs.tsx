import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Calendar as CalIcon } from "lucide-react";
import { defaultCurrency, defaultLocale } from "../lib/format";

function useOutside(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [open, close]);
  return ref;
}

export type Option = { value: string; label: string; group?: string; sublabel?: string };

/**
 * Keyboard support shared by Select and Combobox (WAI-ARIA listbox pattern):
 * ArrowDown/ArrowUp/Enter/Space open the list from the trigger; inside it, arrows/Home/End move,
 * Enter picks, Escape or Tab closes. Focus returns to the trigger after a pick or Escape.
 */
function useListboxKeys<T>({
  open,
  setOpen,
  items,
  onPick,
  selectedIndex,
}: {
  open: boolean;
  setOpen: (v: boolean) => void;
  items: T[];
  onPick: (item: T) => void;
  selectedIndex: number;
}) {
  const [active, setActive] = useState(-1);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) setActive(selectedIndex >= 0 ? selectedIndex : items.length > 0 ? 0 : -1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (active >= items.length) setActive(items.length - 1);
  }, [items.length, active]);

  useEffect(() => {
    if (!open || active < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (!open) {
      if (
        e.target === triggerRef.current &&
        ["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)
      ) {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((i) => Math.min(items.length - 1, i + 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((i) => Math.max(0, i - 1));
        break;
      case "Home":
        e.preventDefault();
        setActive(0);
        break;
      case "End":
        e.preventDefault();
        setActive(items.length - 1);
        break;
      case "Enter":
        e.preventDefault();
        if (active >= 0 && items[active] !== undefined) {
          onPick(items[active]);
          close(true);
        }
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close(true);
        break;
      case "Tab":
        close(false);
        break;
    }
  };

  return { active, setActive, triggerRef, listRef, onKeyDown };
}

let listboxCounter = 0;
function useListboxId() {
  const [id] = useState(() => `lb-${++listboxCounter}`);
  return id;
}

// ---------------- Select (styled dropdown) ----------------
export function Select({
  value,
  options,
  onChange,
  placeholder = "Select…",
  searchable,
}: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  placeholder?: string;
  searchable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const selected = options.find((o) => o.value === value);
  const listId = useListboxId();

  const filtered = useMemo(() => {
    if (!q) return options;
    const s = q.toLowerCase();
    return options.filter(
      (o) => o.label.toLowerCase().includes(s) || o.sublabel?.toLowerCase().includes(s),
    );
  }, [options, q]);

  const grouped = useMemo(() => {
    const m = new Map<string, Array<{ o: Option; idx: number }>>();
    filtered.forEach((o, idx) => {
      const g = o.group ?? "";
      if (!m.has(g)) m.set(g, []);
      m.get(g)!.push({ o, idx });
    });
    return m;
  }, [filtered]);

  const pick = (o: Option) => {
    onChange(o.value);
    setOpen(false);
    setQ("");
  };

  const kb = useListboxKeys({
    open,
    setOpen,
    items: filtered,
    onPick: pick,
    selectedIndex: filtered.findIndex((o) => o.value === value),
  });

  // Without a search box, move focus into the list so arrow keys work right away.
  useEffect(() => {
    if (open && !searchable) kb.listRef.current?.focus();
  }, [open, searchable, kb.listRef]);

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${selected ? "" : "placeholder"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          {searchable && (
            <div className="ctl-search">
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search…"
                aria-label="Search options"
                aria-controls={listId}
                aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
              />
            </div>
          )}
          <div
            id={listId}
            role="listbox"
            ref={kb.listRef}
            tabIndex={-1}
            aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            style={{ outline: "none" }}
          >
            {filtered.length === 0 && <div className="ctl-empty">No matches</div>}
            {Array.from(grouped.entries()).map(([g, opts]) => (
              <div key={g} role={g ? "group" : undefined} aria-label={g || undefined}>
                {g && (
                  <div className="ctl-group" aria-hidden="true">
                    {g}
                  </div>
                )}
                {opts.map(({ o, idx }) => (
                  <div
                    key={o.value}
                    id={`${listId}-${idx}`}
                    data-idx={idx}
                    role="option"
                    aria-selected={o.value === value}
                    className={`ctl-opt ${o.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                    onMouseEnter={() => kb.setActive(idx)}
                    onClick={() => pick(o)}
                  >
                    <span>
                      {o.label}
                      {o.sublabel && (
                        <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>
                          {o.sublabel}
                        </span>
                      )}
                    </span>
                    {o.value === value && <Check size={15} className="check" aria-hidden="true" />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- Combobox (type-ahead) ----------------
const CREATE_ITEM = { value: "__create__", label: "" } as const;

export function Combobox({
  value,
  options,
  onChange,
  placeholder = "Select…",
  createLabel,
  onCreate,
}: {
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  placeholder?: string;
  createLabel?: string;
  onCreate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useOutside(open, () => setOpen(false));
  const selected = options.find((o) => o.value === value);
  const listId = useListboxId();
  const filtered = useMemo(() => {
    if (!q) return options;
    const s = q.toLowerCase();
    return options.filter((o) => o.label.toLowerCase().includes(s));
  }, [options, q]);
  const canCreate = Boolean(createLabel && onCreate);
  const items: Array<Option | typeof CREATE_ITEM> = canCreate
    ? [...filtered, CREATE_ITEM]
    : filtered;

  const pick = (o: Option | typeof CREATE_ITEM) => {
    setOpen(false);
    setQ("");
    if (o === CREATE_ITEM) onCreate?.();
    else onChange(o.value);
  };

  const kb = useListboxKeys({
    open,
    setOpen,
    items,
    onPick: pick,
    selectedIndex: filtered.findIndex((o) => o.value === value),
  });

  return (
    <div className="ctl" ref={ref} onKeyDown={kb.onKeyDown}>
      <button
        type="button"
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={`val ${selected ? "" : "placeholder"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="ctl-pop">
          <div className="ctl-search">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search…"
              role="combobox"
              aria-expanded
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            />
          </div>
          <div id={listId} role="listbox" ref={kb.listRef}>
            {filtered.length === 0 && <div className="ctl-empty">No matches</div>}
            {filtered.map((o, idx) => (
              <div
                key={o.value}
                id={`${listId}-${idx}`}
                data-idx={idx}
                role="option"
                aria-selected={o.value === value}
                className={`ctl-opt ${o.value === value ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                onMouseEnter={() => kb.setActive(idx)}
                onClick={() => pick(o)}
              >
                <span>{o.label}</span>
                {o.value === value && <Check size={15} className="check" aria-hidden="true" />}
              </div>
            ))}
            {canCreate && (
              <div
                id={`${listId}-${filtered.length}`}
                data-idx={filtered.length}
                role="option"
                aria-selected={false}
                className={`ctl-opt ${kb.active === filtered.length ? "active" : ""}`}
                style={{ color: "var(--accent)", fontWeight: 600 }}
                onMouseEnter={() => kb.setActive(filtered.length)}
                onClick={() => pick(CREATE_ITEM)}
              >
                + {createLabel}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------- Toggle ----------------
/**
 * On/off switch. Its accessible name is the visible `label`, else `ariaLabel`, else the surrounding
 * <Field> label (form-bits wires that up).
 */
export function Toggle({
  checked,
  onChange,
  label,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: ReactNode;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={!label && ariaLabel ? ariaLabel : undefined}
      className={`switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="track" aria-hidden="true">
        <span className="knob" />
      </span>
      {label && <span>{label}</span>}
    </button>
  );
}

// ---------------- Money input ----------------
function currencySymbol(currency: string): string {
  try {
    const part = new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
    })
      .formatToParts(0)
      .find((p) => p.type === "currency");
    return part?.value ?? currency;
  } catch {
    return currency;
  }
}
export function MoneyInput({
  value,
  onChange,
  currency,
  placeholder = "0.00",
}: {
  value: string;
  onChange: (v: string) => void;
  currency?: string;
  placeholder?: string;
}) {
  return (
    <div className="money-input">
      <span className="cur">{currencySymbol(currency || defaultCurrency())}</span>
      <input
        inputMode="decimal"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

// ---------------- Date picker ----------------
/** First day of the week for a locale (0 = Sunday … 6 = Saturday), from Intl week info when the browser has it. */
function weekStartFor(locale: string): number {
  try {
    const loc = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info?.firstDay) return info.firstDay % 7; // Intl uses 1 = Monday … 7 = Sunday
  } catch {
    // fall through
  }
  // No week info (older Firefox): Sunday-start regions are the minority, so only use Sunday for them.
  const region = (() => {
    try {
      return new Intl.Locale(locale).maximize().region ?? "";
    } catch {
      return "";
    }
  })();
  return ["US", "CA", "MX", "BR", "JP", "KR", "TW", "IL", "PH", "ZA", "SA", "IN", "AU"].includes(
    region,
  )
    ? 0
    : 1;
}

function weekdayLabels(locale: string, weekStart: number): string[] {
  // 2023-01-01 was a Sunday.
  const fmtDay = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
  return Array.from({ length: 7 }, (_, i) =>
    fmtDay.format(new Date(2023, 0, 1 + ((weekStart + i) % 7))),
  );
}

function fmt(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function display(d: Date) {
  return d.toLocaleDateString(defaultLocale(), { month: "short", day: "numeric", year: "numeric" });
}

export function DatePicker({
  value,
  onChange,
  placeholder = "Select a date",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, () => setOpen(false));
  const selected = value ? new Date(`${value}T00:00:00`) : null;
  const [view, setView] = useState(() => (selected ? new Date(selected) : new Date()));

  const locale = defaultLocale();
  const weekStart = useMemo(() => weekStartFor(locale), [locale]);
  const dow = useMemo(() => weekdayLabels(locale, weekStart), [locale, weekStart]);
  const year = view.getFullYear();
  const month = view.getMonth();
  const first = new Date(year, month, 1);
  const monthLabel = first.toLocaleDateString(locale, { month: "long", year: "numeric" });
  const startDow = (first.getDay() - weekStart + 7) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = fmt(new Date());

  const cells: Array<{ d: Date; muted: boolean }> = [];
  for (let i = 0; i < startDow; i++)
    cells.push({ d: new Date(year, month, i - startDow + 1), muted: true });
  for (let i = 1; i <= daysInMonth; i++) cells.push({ d: new Date(year, month, i), muted: false });
  while (cells.length % 7 !== 0)
    cells.push({
      d: new Date(year, month + 1, cells.length - startDow - daysInMonth + 1),
      muted: true,
    });

  return (
    <div className="ctl" ref={ref}>
      <button
        type="button"
        className={`ctl-trigger ${open ? "open" : ""}`}
        onClick={() => setOpen((v) => !v)}
      >
        <CalIcon size={15} style={{ color: "var(--text-faint)" }} />
        <span className={`val ${selected ? "" : "placeholder"}`}>
          {selected ? display(selected) : placeholder}
        </span>
        <ChevronDown size={16} className="chev" />
      </button>
      {open && (
        <div className="ctl-pop" style={{ overflow: "visible" }}>
          <div className="cal">
            <div className="cal-head">
              <button
                type="button"
                className="cal-nav"
                aria-label="Previous month"
                onClick={() => setView(new Date(year, month - 1, 1))}
              >
                <ChevronLeft size={16} />
              </button>
              <span className="m" aria-live="polite">
                {monthLabel}
              </span>
              <button
                type="button"
                className="cal-nav"
                aria-label="Next month"
                onClick={() => setView(new Date(year, month + 1, 1))}
              >
                <ChevronRight size={16} />
              </button>
            </div>
            <div className="cal-grid">
              {dow.map((d, i) => (
                <div key={i} className="cal-dow">
                  {d}
                </div>
              ))}
              {cells.map((c, i) => {
                const ds = fmt(c.d);
                return (
                  <button
                    type="button"
                    key={i}
                    className={`cal-day ${c.muted ? "muted" : ""} ${ds === todayStr ? "today" : ""} ${ds === value ? "sel" : ""}`}
                    onClick={() => {
                      onChange(ds);
                      setOpen(false);
                    }}
                  >
                    {c.d.getDate()}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
