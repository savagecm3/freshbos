import { createFileRoute } from "@tanstack/react-router";
import { ExpenseEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/expenses/$expenseId/edit")({
  staticData: { module: "expenses" },
  component: ExpenseEditPage,
});
