import { createFileRoute } from "@tanstack/react-router";
import { OnlinePaymentsPage } from "../../client/pages/payments";

export const Route = createFileRoute("/online-payments")({
  staticData: { module: "payments" },
  component: OnlinePaymentsPage,
});
