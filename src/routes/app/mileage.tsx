import { createFileRoute } from "@tanstack/react-router";
import { MileagePage } from "../../client/pages/mileage";

export const Route = createFileRoute("/mileage")({
  staticData: { module: "expenses" },
  component: MileagePage,
});
