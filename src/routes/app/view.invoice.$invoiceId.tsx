import { createFileRoute } from "@tanstack/react-router";
import { PublicInvoicePortalPage } from "../../client/pages/public-portal";

export const Route = createFileRoute("/view/invoice/$invoiceId")({
  component: PublicInvoicePortalPage,
});
