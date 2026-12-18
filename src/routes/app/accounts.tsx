import { createFileRoute } from "@tanstack/react-router";
import { ChartOfAccountsPage } from "../../client/pages/accounting";

export const Route = createFileRoute("/accounts")({
  staticData: { module: "accounting" },
  component: ChartOfAccountsPage,
});
