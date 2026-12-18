import { createFileRoute } from "@tanstack/react-router";
import { BillsPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/bills")({
  staticData: { module: "bills" },
  component: BillsPage,
});
