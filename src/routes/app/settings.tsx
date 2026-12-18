import { createFileRoute } from "@tanstack/react-router";
import { SettingsPage } from "../../client/pages/settings";

export const Route = createFileRoute("/settings")({
  staticData: { module: "settings" },
  component: SettingsPage,
});
