import { createFileRoute } from "@tanstack/react-router";
import { ClientDetailPage } from "../../client/pages/clients";

export const Route = createFileRoute("/clients/$clientId")({
  staticData: { module: "clients" },
  component: ClientDetailPage,
});
