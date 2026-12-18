import { createFileRoute } from "@tanstack/react-router";
import { PublicCheckoutPage } from "../../client/pages/public-portal";

export const Route = createFileRoute("/checkout/$slug")({ component: PublicCheckoutPage });
