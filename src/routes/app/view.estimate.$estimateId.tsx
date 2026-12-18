import { createFileRoute } from "@tanstack/react-router";
import { PublicEstimatePortalPage } from "../../client/pages/public-portal";

export const Route = createFileRoute("/view/estimate/$estimateId")({
  component: PublicEstimatePortalPage,
});
