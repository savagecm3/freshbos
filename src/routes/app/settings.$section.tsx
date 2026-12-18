import { createFileRoute } from "@tanstack/react-router";
import { SettingsDetailPage } from "../../client/pages/settings";

export const Route = createFileRoute("/settings/$section")({
  staticData: { module: "settings" },
  component: SettingsDetailPage,
});
