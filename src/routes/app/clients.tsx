import { createFileRoute } from "@tanstack/react-router";
import { ClientsPage } from "../../client/pages/clients";

export const Route = createFileRoute("/clients")({
  staticData: { module: "clients" },
  component: ClientsPage,
});
