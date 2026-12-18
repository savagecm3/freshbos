import { Link } from "@tanstack/react-router";
import { CheckCircle2, Circle } from "lucide-react";
import { APP_NAME } from "../../../shared/app-info";
import { IMPORT_PAGE_PATH } from "../../lib/docs-links";

export type GettingStartedState = {
  profileComplete: boolean;
  hasClients: boolean;
  hasInvoices: boolean;
  hasExpenses: boolean;
};

/**
 * Shown on the Dashboard while the business has no clients, invoices or expenses yet,
 * so a fresh install gets a clear next step instead of a page of $0 charts.
 */
export function GettingStartedCard({ state }: { state: GettingStartedState }) {
  const steps: Array<{ done: boolean; title: string; body: string; to: string; cta: string }> = [
    {
      done: state.profileComplete,
      title: "Set up your business",
      body: "Add your business name, base currency, timezone and address. They appear on invoices and reports.",
      to: "/settings",
      cta: "Open settings",
    },
    {
      done: state.hasClients,
      title: "Add your first client",
      body: "Clients hold contact details, currency and payment terms for everything you bill.",
      to: "/clients/new",
      cta: "Add a client",
    },
    {
      done: state.hasInvoices,
      title: "Create an invoice",
      body: "Send it by email or share a secure link, then record payments as they come in.",
      to: "/invoices/new",
      cta: "Create an invoice",
    },
    {
      done: state.hasExpenses,
      title: "Record an expense",
      body: "Track spending by category so Profit and Loss and tax reports are complete.",
      to: "/expenses/new",
      cta: "Record an expense",
    },
  ];
  const remaining = steps.filter((s) => !s.done).length;

  return (
    <section className="card pad" aria-labelledby="getting-started-title">
      <h2 id="getting-started-title" style={{ margin: 0, fontSize: 20 }}>
        Welcome to {APP_NAME}
      </h2>
      <p style={{ margin: "6px 0 16px", color: "var(--text-muted)", fontSize: 14 }}>
        {remaining === steps.length
          ? "Your books are empty. Here is how to get started."
          : `${remaining} step${remaining === 1 ? "" : "s"} left to finish setting up.`}{" "}
        Moving from FreshBooks? <Link to={IMPORT_PAGE_PATH}>Import from FreshBooks</Link> instead.
      </p>
      <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 12 }}>
        {steps.map((s) => (
          <li key={s.title} style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
            {s.done ? (
              <CheckCircle2
                size={20}
                style={{ color: "var(--success, #16a34a)", flexShrink: 0, marginTop: 2 }}
                aria-label="Done"
              />
            ) : (
              <Circle
                size={20}
                style={{ color: "var(--text-muted)", flexShrink: 0, marginTop: 2 }}
                aria-label="To do"
              />
            )}
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, textDecoration: s.done ? "line-through" : undefined }}>
                {s.title}
              </div>
              <div style={{ fontSize: 13, color: "var(--text-muted)" }}>{s.body}</div>
            </div>
            {!s.done && (
              <Link to={s.to} className="btn sm">
                {s.cta}
              </Link>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
