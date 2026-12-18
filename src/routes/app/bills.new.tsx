import { createFileRoute } from "@tanstack/react-router";
import { BillFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/bills/new")({
  staticData: { module: "bills" },
  component: BillFormPage,
});
