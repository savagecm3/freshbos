import { createFileRoute } from "@tanstack/react-router";
import { VendorFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/vendors/new")({
  staticData: { module: "vendors" },
  component: VendorFormPage,
});
