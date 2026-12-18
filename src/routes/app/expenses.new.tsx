import { createFileRoute } from "@tanstack/react-router";
import { ExpenseFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/expenses/new")({
  staticData: { module: "expenses" },
  component: ExpenseFormPage,
});
