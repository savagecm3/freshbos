import { createFileRoute } from "@tanstack/react-router";
import { validateInvoiceListSearch } from "../../client/lib/invoice-search";
import { InvoicesPage } from "../../client/pages/invoices";

export const Route = createFileRoute("/invoices")({
  staticData: { module: "invoices" },
  validateSearch: validateInvoiceListSearch,
  component: InvoicesPage,
});
