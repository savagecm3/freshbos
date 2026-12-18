import { createFileRoute } from "@tanstack/react-router";
import { RecurringExpensesPage } from "../../client/pages/recurring-expenses";

export const Route = createFileRoute("/recurring-expenses")({
  staticData: { module: "expenses" },
  component: RecurringExpensesPage,
});
