import { createFileRoute } from "@tanstack/react-router";
import { EstimatesPage } from "../../client/pages/estimates";

export const Route = createFileRoute("/estimates")({
  staticData: { module: "estimates" },
  component: EstimatesPage,
});
