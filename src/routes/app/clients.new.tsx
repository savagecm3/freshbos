import { createFileRoute } from "@tanstack/react-router";
import { ClientFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/clients/new")({
  staticData: { module: "clients" },
  component: ClientFormPage,
});
