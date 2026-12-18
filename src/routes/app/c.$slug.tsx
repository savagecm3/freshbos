import { createFileRoute } from "@tanstack/react-router";
import { PublicCheckoutPage } from "../../client/pages/public-portal";

export const Route = createFileRoute("/c/$slug")({ component: PublicCheckoutPage });
