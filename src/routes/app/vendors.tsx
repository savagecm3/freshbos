import { createFileRoute } from "@tanstack/react-router";
import { VendorsPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/vendors")({
  staticData: { module: "vendors" },
  component: VendorsPage,
});
