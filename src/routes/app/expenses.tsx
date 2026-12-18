import { createFileRoute } from "@tanstack/react-router";
import { ExpensesPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/expenses")({
  staticData: { module: "expenses" },
  component: ExpensesPage,
});
