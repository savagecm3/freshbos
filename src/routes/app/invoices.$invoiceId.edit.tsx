import { createFileRoute } from "@tanstack/react-router";
import { InvoiceEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/invoices/$invoiceId/edit")({
  staticData: { module: "invoices" },
  component: InvoiceEditPage,
});
