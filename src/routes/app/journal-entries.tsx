import { createFileRoute } from "@tanstack/react-router";
import { JournalEntriesPage } from "../../client/pages/accounting";

export const Route = createFileRoute("/journal-entries")({
  staticData: { module: "accounting" },
  component: JournalEntriesPage,
});
