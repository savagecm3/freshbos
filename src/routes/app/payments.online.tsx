import { createFileRoute } from "@tanstack/react-router";
import { OnlinePaymentsPage } from "../../client/pages/payments";

export const Route = createFileRoute("/payments/online")({
  staticData: { module: "payments" },
  component: OnlinePaymentsPage,
});
