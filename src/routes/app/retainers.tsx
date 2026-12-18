import { createFileRoute } from "@tanstack/react-router";
import { RetainersPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/retainers")({
  staticData: { module: "invoices" },
  component: RetainersPage,
});
