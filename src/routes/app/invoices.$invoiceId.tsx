import { createFileRoute } from "@tanstack/react-router";
import { InvoiceDetailPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/invoices/$invoiceId")({
  staticData: { module: "invoices" },
  component: InvoiceDetailPage,
});
