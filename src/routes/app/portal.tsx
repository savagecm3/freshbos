import { createFileRoute } from "@tanstack/react-router";
import { ClientPortalPage } from "../../client/pages/client-portal";

export const Route = createFileRoute("/portal")({
  component: ClientPortalPage,
});
