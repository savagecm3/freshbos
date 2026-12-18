import { createFileRoute } from "@tanstack/react-router";
import { ReportsPage } from "../../client/pages/reports";

export const Route = createFileRoute("/reports")({
  staticData: { module: "reports" },
  component: ReportsPage,
});
