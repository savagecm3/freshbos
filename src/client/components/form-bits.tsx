import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { X } from "lucide-react";
import { PageHeader } from "./ui";

// useLayoutEffect warns during SSR; the label wiring only matters in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const CONTROL_SELECTOR = "input:not([type=hidden]), select, textarea, button";

/**
 * A labelled form field. The label is tied to the first control inside it, whatever renders it
 * (a plain input, the custom Select / DatePicker trigger, a Toggle): the control gets an id if it
 * has none and the label's `for` points at it. A button control (custom selects) is also labelled
 * with `aria-labelledby="<label> <button>"`, so screen readers announce "Country, Canada".
 */
export function Field({
  label,
  required,
  children,
  full,
  hint,
}: {
  label: string;
  required?: boolean;
  children: ReactNode;
  full?: boolean;
  /** Short help shown under the control. */
  hint?: ReactNode;
}) {
  const reactId = useId();
  const labelId = `${reactId}-label`;
  const ref = useRef<HTMLDivElement>(null);
  const [controlId, setControlId] = useState<string | undefined>(undefined);

  // Runs after every render: the control can change (conditional fields, a select that remounts).
  useIsoLayoutEffect(() => {
    const control = ref.current?.querySelector<HTMLElement>(CONTROL_SELECTOR);
    if (!control) {
      setControlId(undefined);
      return;
    }
    if (!control.id) control.id = `${reactId}-control`;
    if (
      control.tagName === "BUTTON" &&
      !control.hasAttribute("aria-label") &&
      !control.hasAttribute("aria-labelledby")
    ) {
      control.setAttribute("aria-labelledby", `${labelId} ${control.id}`);
    }
    setControlId(control.id);
  });

  return (
    <div className={`field ${full ? "full" : ""}`} ref={ref}>
      <label id={labelId} htmlFor={controlId} className={required ? "req" : ""}>
        {label}
      </label>
      {children}
      {hint ? <div className="field-hint">{hint}</div> : null}
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  required,
  full,
  type = "text",
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
  full?: boolean;
  type?: string;
  placeholder?: string;
}) {
  return (
    <Field label={label} required={required} full={full}>
      <input
        className="input"
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

export function FormShell({
  title,
  onCancel,
  onSave,
  saving,
  saveLabel = "Save",
  extraActions,
  children,
}: {
  title: string;
  onCancel: () => void;
  onSave: () => void;
  saving?: boolean;
  saveLabel?: string;
  extraActions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <PageHeader
        title={title}
        actions={
          <>
            <button className="btn" onClick={onCancel}>
              Cancel
            </button>
            {extraActions}
            <button className="btn primary" onClick={onSave} disabled={saving}>
              {saving ? "Saving…" : saveLabel}
            </button>
          </>
        }
      />
      <section className="card pad">{children}</section>
    </>
  );
}

const FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) =>
      !el.hasAttribute("inert") && (el.offsetParent !== null || el === document.activeElement),
  );
}

/**
 * Accessible dialog: role="dialog" + aria-modal, labelled by its title; focus moves into it on open,
 * Tab / Shift+Tab stay inside, Escape closes it, and focus returns to whatever opened it.
 */
export function Modal({
  title,
  onClose,
  children,
  footer,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useIsoLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      // First field in the body, else the first control (the close button), else the dialog itself.
      const body = dialog.querySelector<HTMLElement>(".modal-body");
      const target = (body && focusableIn(body)[0]) ?? focusableIn(dialog)[0] ?? dialog;
      target.focus();
    }
    return () => {
      // Give focus back to the opener if it's still on the page.
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      // Let an open dropdown inside the dialog close first.
      if (e.defaultPrevented) return;
      const t = e.target as HTMLElement;
      if (t.closest(".ctl-pop") || t.getAttribute("aria-expanded") === "true") return;
      e.stopPropagation();
      onCloseRef.current();
      return;
    }
    if (e.key !== "Tab" || !dialogRef.current) return;
    const items = focusableIn(dialogRef.current);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialogRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="modal-head">
          <h3 id={titleId}>{title}</h3>
          <button type="button" className="icon-x" onClick={onClose} aria-label="Close">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">{footer}</div>
      </div>
    </div>
  );
}
