import { createFileRoute } from "@tanstack/react-router";
import { CheckoutLinksPage } from "../../client/pages/payments";

export const Route = createFileRoute("/checkout-links")({
  staticData: { module: "payments" },
  component: CheckoutLinksPage,
});
