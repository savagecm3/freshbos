/**
 * Expenses → select expenses → Bulk Actions: change the category, merchant, client and project, or
 * taxes of up to 50 expenses at once (FreshBooks: "check off the boxes next to up to 50 expenses",
 * support.freshbooks.com/hc/en-us/articles/4404624622349). One request, all or nothing
 * (POST /api/expenses/bulk-update): the server checks scope, the lock date and invoiced expenses.
 */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiSend } from "../lib/api";
import type { ExpenseRow, GenericRow } from "../lib/api";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";
import { projectsForClient } from "./ops/projects";

/** Most expenses one bulk edit changes (the server's limit too). */
export const MAX_BULK_EXPENSES = 50;

export type BulkEditMode = "category" | "merchant" | "client" | "taxes";

const TITLES: Record<BulkEditMode, string> = {
  category: "Change Category",
  merchant: "Change Merchant",
  client: "Change Client/Project",
  taxes: "Change Taxes",
};

export type BulkTaxOption = { id: string; name: string; percent: number | null };

/** Sends one bulk change; resolves with how many expenses changed. */
export async function bulkUpdateExpenses(
  rows: ExpenseRow[],
  changes: Record<string, unknown>,
): Promise<number> {
  if (rows.length > MAX_BULK_EXPENSES)
    throw new Error(`Select up to ${MAX_BULK_EXPENSES} expenses at a time`);
  const res = await apiSend<{ updated: number }>("/api/expenses/bulk-update", "POST", {
    sourceIds: rows.map((r) => String(r.source_id ?? r.sourceId ?? "")),
    changes,
  });
  return res.updated;
}

export function BulkEditExpensesModal({
  mode,
  rows,
  categories,
  clients,
  projects,
  taxes,
  onClose,
  onDone,
}: {
  mode: BulkEditMode;
  rows: ExpenseRow[];
  categories: Array<{ id: string; name: string }>;
  /** Client id → name. */
  clients: Map<string, string>;
  projects: GenericRow[];
  taxes: BulkTaxOption[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState("");
  const [merchant, setMerchant] = useState("");
  const [clientId, setClientId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [tax1, setTax1] = useState("");
  const [tax2, setTax2] = useState("");

  function changes(): Record<string, unknown> | string {
    switch (mode) {
      case "category":
        return category ? { categorySourceId: category } : "Choose a category";
      case "merchant":
        // Empty removes the merchant, as in FreshBooks.
        return { vendor: merchant.trim() || null };
      case "client":
        return { clientSourceId: clientId || null, projectSourceId: projectId || null };
      case "taxes": {
        const pick = (id: string) => taxes.find((t) => t.id === id) ?? null;
        const a = pick(tax1);
        const b = pick(tax2);
        return {
          taxName1: a?.name ?? null,
          taxPercent1: a?.percent ?? null,
          taxName2: b?.name ?? null,
          taxPercent2: b?.percent ?? null,
        };
      }
    }
  }

  async function apply() {
    const body = changes();
    if (typeof body === "string") {
      toast(body, "error");
      return;
    }
    setBusy(true);
    try {
      const n = await bulkUpdateExpenses(rows, body);
      await qc.invalidateQueries({ queryKey: ["expenses"] });
      await qc.invalidateQueries({ queryKey: ["expense-detail"] });
      toast(`Updated ${n} expense${n === 1 ? "" : "s"}`, "success");
      onDone();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  const clientProjects = projectsForClient(projects, clientId);

  return (
    <Modal
      title={`${TITLES[mode]} (${rows.length} selected)`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn primary" disabled={busy} onClick={apply}>
            {busy ? "Saving…" : "Apply"}
          </button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 12 }}>
        {mode === "category" ? (
          <div className="field">
            <label htmlFor="bulk-category">New category</label>
            <select
              id="bulk-category"
              className="select"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">Choose category...</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {mode === "merchant" ? (
          <div className="field">
            <label htmlFor="bulk-merchant">Merchant</label>
            <input
              id="bulk-merchant"
              className="input"
              value={merchant}
              placeholder="Leave empty to remove the merchant"
              onChange={(e) => setMerchant(e.target.value)}
            />
          </div>
        ) : null}
        {mode === "client" ? (
          <>
            <div className="field">
              <label htmlFor="bulk-client">Client</label>
              <select
                id="bulk-client"
                className="select"
                value={clientId}
                onChange={(e) => {
                  setClientId(e.target.value);
                  setProjectId("");
                }}
              >
                <option value="">No client</option>
                {[...clients]
                  .sort((a, b) => a[1].localeCompare(b[1]))
                  .map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="bulk-project">Project</label>
              <select
                id="bulk-project"
                className="select"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
              >
                <option value="">No project</option>
                {clientProjects.map((p) => (
                  <option key={String(p.sourceId)} value={String(p.sourceId)}>
                    {String(p.title ?? p.sourceId)}
                  </option>
                ))}
              </select>
            </div>
            <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
              Expenses already on an invoice keep their client.
            </p>
          </>
        ) : null}
        {mode === "taxes" ? (
          <>
            {[
              { id: "bulk-tax1", label: "Tax 1", value: tax1, set: setTax1 },
              { id: "bulk-tax2", label: "Tax 2", value: tax2, set: setTax2 },
            ].map((t) => (
              <div className="field" key={t.id}>
                <label htmlFor={t.id}>{t.label}</label>
                <select
                  id={t.id}
                  className="select"
                  value={t.value}
                  onChange={(e) => t.set(e.target.value)}
                >
                  <option value="">No tax</option>
                  {taxes.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                      {x.percent !== null ? ` (${x.percent}%)` : ""}
                    </option>
                  ))}
                </select>
              </div>
            ))}
            <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
              Replaces the taxes on each selected expense. Leave both on No tax to remove them. Each
              expense's tax is worked out again from its amount.
            </p>
          </>
        ) : null}
      </div>
    </Modal>
  );
}
