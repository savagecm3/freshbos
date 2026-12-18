import { createFileRoute } from "@tanstack/react-router";
import { EstimateEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/estimates/$estimateId/edit")({
  staticData: { module: "estimates" },
  component: EstimateEditPage,
});
