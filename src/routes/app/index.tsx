import { createFileRoute } from "@tanstack/react-router";
import { DashboardPage } from "../../client/pages/dashboard";

export const Route = createFileRoute("/")({
  staticData: { module: "dashboard" },
  component: DashboardPage,
});
