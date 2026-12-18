import { createFileRoute } from "@tanstack/react-router";
import { ImportFreshBooksPage } from "../../client/pages/import-freshbooks";

export const Route = createFileRoute("/settings/import")({
  staticData: { module: "settings" },
  component: ImportFreshBooksPage,
});
