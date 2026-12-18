import { createFileRoute } from "@tanstack/react-router";
import { ExpensesPage } from "../../client/pages/expenses";

/** /expenses/:id (global search links here): the expenses list with that expense's drawer open. */
function ExpenseDetailRoute() {
  const { expenseId } = Route.useParams();
  return <ExpensesPage openExpenseId={expenseId} />;
}

export const Route = createFileRoute("/expenses/$expenseId")({
  staticData: { module: "expenses" },
  component: ExpenseDetailRoute,
});
