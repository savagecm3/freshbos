import { createFileRoute } from "@tanstack/react-router";
import { WebhooksSettingsPage } from "../../client/pages/webhooks-settings";

// Owners and admins only: the page and the API (/api/integrations/webhooks) check the role.
export const Route = createFileRoute("/settings/webhooks")({
  staticData: { module: "settings" },
  component: WebhooksSettingsPage,
});
