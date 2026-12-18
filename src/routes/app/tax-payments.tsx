import { createFileRoute } from "@tanstack/react-router";
import { TaxPaymentsPage } from "../../client/pages/tax-payments";

export const Route = createFileRoute("/tax-payments")({
  staticData: { module: "accounting" },
  component: TaxPaymentsPage,
});
