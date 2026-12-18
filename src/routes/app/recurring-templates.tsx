import { createFileRoute } from "@tanstack/react-router";
import { RecurringTemplatesPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/recurring-templates")({
  staticData: { module: "invoices" },
  component: RecurringTemplatesPage,
});
