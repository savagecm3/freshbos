import { createFileRoute } from "@tanstack/react-router";
import { RecurringExpenseEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/recurring-expenses/$recurringExpenseId/edit")({
  staticData: { module: "expenses" },
  component: RecurringExpenseEditPage,
});
