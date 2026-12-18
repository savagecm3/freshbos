import { createFileRoute } from "@tanstack/react-router";
import { PaymentsPage } from "../../client/pages/payments";

export const Route = createFileRoute("/payments")({
  staticData: { module: "payments" },
  component: PaymentsPage,
});
