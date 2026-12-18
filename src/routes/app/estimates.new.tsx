import { createFileRoute } from "@tanstack/react-router";
import { EstimateFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/estimates/new")({
  staticData: { module: "estimates" },
  component: EstimateFormPage,
});
