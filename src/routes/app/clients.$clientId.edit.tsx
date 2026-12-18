import { createFileRoute } from "@tanstack/react-router";
import { ClientEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/clients/$clientId/edit")({
  staticData: { module: "clients" },
  component: ClientEditPage,
});
