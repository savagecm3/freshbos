import { createFileRoute } from "@tanstack/react-router";
import { InvoiceFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/invoices/new")({
  staticData: { module: "invoices" },
  component: InvoiceFormPage,
});
