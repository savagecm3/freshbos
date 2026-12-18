import { createFileRoute } from "@tanstack/react-router";
import { BackupsSettingsPage } from "../../client/pages/backups-settings";

// Owners only: the page and the API (/api/backups) check the role.
export const Route = createFileRoute("/settings/backups")({
  staticData: { module: "settings" },
  component: BackupsSettingsPage,
});
