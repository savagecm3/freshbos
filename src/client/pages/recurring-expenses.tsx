/**
 * RECURRING EXPENSES PAGE (/recurring-expenses): FreshBooks' Expenses → Recurring Expenses tab.
 * Templates create an expense on each date of their schedule (src/server/recurring/recurring-expenses.ts).
 */
import { useNavigate } from "@tanstack/react-router";
import { Pause, Play, Plus } from "lucide-react";
import { FolderSubTabs, ListTable as DataTable } from "../components/kit";
import type { BulkAction, ListColumn } from "../components/kit";
import { PageHeader, StatusBadge } from "../components/ui";
import { useToast } from "../components/toast";
import { errorMessage } from "../lib/api";
import { defaultCurrency, formatDate, money } from "../lib/format";
import {
  frequencyLabel,
  useDeleteRecurringExpense,
  useRecurringExpenses,
  useUpdateRecurringExpense,
} from "./recurring-schedule";
import type { RecurringExpense } from "./recurring-schedule";

const STATUS_LABELS: Record<string, string> = {
  active: "Active",
  paused: "Paused",
  completed: "Completed",
};

/** Sub-tabs shared with the Expenses page, like FreshBooks' All Expenses | Recurring Expenses. */
export function ExpensesSubTabs({ value }: { value: "all" | "recurring" | "mileage" }) {
  const navigate = useNavigate();
  return (
    <FolderSubTabs<"all" | "recurring" | "mileage">
      tabs={[
        { value: "all", label: "All Expenses" },
        { value: "recurring", label: "Recurring Expenses" },
        { value: "mileage", label: "Mileage" },
      ]}
      value={value}
      onChange={(v) =>
        navigate({
          to: v === "all" ? "/expenses" : v === "recurring" ? "/recurring-expenses" : "/mileage",
        })
      }
    />
  );
}

function howManyLabel(r: RecurringExpense): string {
  if (r.totalOccurrences > 0) {
    const left = Math.max(r.totalOccurrences - r.occurrences, 0);
    return `${left} remaining of ${r.totalOccurrences}`;
  }
  if (r.endDate) return `Until ${formatDate(r.endDate)}`;
  return "Infinite";
}

export function RecurringExpensesPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const list = useRecurringExpenses();
  const update = useUpdateRecurringExpense();
  const remove = useDeleteRecurringExpense();
  const rows = list.data ?? [];

  const edit = (r: RecurringExpense) =>
    navigate({
      to: "/recurring-expenses/$recurringExpenseId/edit",
      params: { recurringExpenseId: r.sourceId },
    });

  const setStatus = async (r: RecurringExpense, status: "active" | "paused") => {
    if (status === "active" && !r.nextDate) {
      toast("Set the next expense date first", "error");
      edit(r);
      return;
    }
    try {
      await update.mutateAsync({ sourceId: r.sourceId, body: { status } });
      toast(
        status === "active" ? "Recurring expense resumed" : "Recurring expense paused",
        "success",
      );
    } catch (err) {
      toast(errorMessage(err, "Couldn't change the recurring expense"), "error");
    }
  };

  const columns: ListColumn<RecurringExpense>[] = [
    {
      key: "vendor",
      header: "Merchant / Category",
      width: "28%",
      sortable: true,
      sortValue: (r) => String(r.vendor ?? "").toLowerCase(),
      render: (r) => (
        <div style={{ minWidth: 0 }}>
          <div className="ui-cell-primary">{r.vendor || "—"}</div>
          <div className="ui-cell-sub">{r.categoryName || "Uncategorized"}</div>
          {r.staffName ? <div className="ui-cell-sub">{r.staffName}</div> : null}
        </div>
      ),
    },
    {
      key: "next",
      header: "Next Expense Date",
      width: "20%",
      sortable: true,
      sortValue: (r) => r.nextDate ?? "9999",
      render: (r) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {r.nextDate ? formatDate(r.nextDate) : "—"}
          </div>
          <div className="ui-cell-sub">
            {r.lastExpenseDate ? `Last: ${formatDate(r.lastExpenseDate)}` : "None created yet"}
          </div>
        </div>
      ),
    },
    {
      key: "freq",
      header: "How Often / How Many",
      width: "22%",
      render: (r) => (
        <div>
          <div className="ui-cell-primary" style={{ fontWeight: 500 }}>
            {frequencyLabel(r.frequency)}
          </div>
          <div className="ui-cell-sub">{howManyLabel(r)}</div>
          <div className="ui-cell-sub">
            {r.expenseCount} expense{r.expenseCount === 1 ? "" : "s"} created
          </div>
        </div>
      ),
    },
    {
      key: "amount",
      header: "Amount / Status",
      width: "18%",
      num: true,
      sortable: true,
      sortValue: (r) => Number(r.amount ?? 0),
      render: (r) => {
        const currency = r.currencyCode ?? defaultCurrency();
        return (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2 }}>
            <div className="ui-cell-amount">
              {money(r.amount ?? 0, currency)} {currency}
            </div>
            <StatusBadge status={STATUS_LABELS[r.status] ?? r.status} />
            {r.lastError ? (
              <div className="ui-cell-sub" style={{ color: "#b91c1c", maxWidth: 220 }}>
                {r.lastError}
              </div>
            ) : null}
          </div>
        );
      },
    },
  ];

  const bulkActions: BulkAction<RecurringExpense>[] = [
    {
      label: "Delete",
      danger: true,
      onClick: async (selected, clear) => {
        if (
          !window.confirm(
            `Delete ${selected.length} recurring expense${selected.length === 1 ? "" : "s"}? Expenses already created stay.`,
          )
        )
          return;
        try {
          for (const r of selected) await remove.mutateAsync(r.sourceId);
          clear();
          toast("Recurring expenses deleted", "success");
        } catch (err) {
          toast(errorMessage(err, "Couldn't delete"), "error");
        }
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="Expenses"
        actions={
          <button
            type="button"
            className="btn primary"
            onClick={() => navigate({ to: "/expenses/new", search: { recurring: "1" } as never })}
          >
            <Plus size={15} /> New Recurring Expense
          </button>
        }
      />
      <ExpensesSubTabs value="recurring" />
      <p className="muted" style={{ fontSize: 12.5, margin: "12px 0" }}>
        Each recurring expense is created early on its next expense date (business time zone) and
        then repeats. Editing one changes only the expenses still to come. Recurring expenses
        imported from FreshBooks arrive Paused: resume one after you stop it in FreshBooks, so the
        expense isn't recorded twice.
      </p>
      <DataTable<RecurringExpense>
        title="Recurring Expenses"
        rows={rows}
        columns={columns}
        rowKey={(r) => r.sourceId}
        loading={list.isLoading}
        onRowClick={edit}
        onEditRow={edit}
        onQuickAdd={() => navigate({ to: "/expenses/new", search: { recurring: "1" } as never })}
        quickAddTitle="New Recurring Expense"
        searchPlaceholder="Search recurring expenses"
        filterPredicate={(r, q) =>
          [r.vendor, r.categoryName, r.staffName, r.amount, frequencyLabel(r.frequency)].some((v) =>
            String(v ?? "")
              .toLowerCase()
              .includes(q.toLowerCase()),
          )
        }
        emptyMessage="No recurring expenses yet. Make an expense recurring from the New Expense form."
        bulkActions={bulkActions}
        showArchivedToggle={false}
        confirmDelete={false}
        onDeleteRow={async (r) => {
          if (!window.confirm("Delete this recurring expense? Expenses already created stay."))
            return;
          try {
            await remove.mutateAsync(r.sourceId);
            toast("Recurring expense deleted", "success");
          } catch (err) {
            toast(errorMessage(err, "Couldn't delete"), "error");
          }
        }}
        moreRowActions={[
          {
            label: "Pause",
            icon: <Pause size={14} />,
            isVisible: (r) => r.status === "active",
            onClick: (r) => void setStatus(r, "paused"),
          },
          {
            label: "Resume",
            icon: <Play size={14} />,
            isVisible: (r) => r.status === "paused",
            onClick: (r) => void setStatus(r, "active"),
          },
        ]}
      />
    </>
  );
}
