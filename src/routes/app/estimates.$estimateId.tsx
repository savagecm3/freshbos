import { createFileRoute } from "@tanstack/react-router";
import { EstimateDetailPage } from "../../client/pages/estimates";

export const Route = createFileRoute("/estimates/$estimateId")({
  staticData: { module: "estimates" },
  component: EstimateDetailPage,
});
