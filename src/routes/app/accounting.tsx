import { createFileRoute } from "@tanstack/react-router";
import { AccountingPage } from "../../client/pages/accounting";

export const Route = createFileRoute("/accounting")({
  staticData: { module: "accounting" },
  component: AccountingPage,
});
