import { createFileRoute } from "@tanstack/react-router";
import { AiSettingsPage } from "../../client/pages/ai-settings";

export const Route = createFileRoute("/settings/ai")({
  staticData: { module: "settings" },
  component: AiSettingsPage,
});
