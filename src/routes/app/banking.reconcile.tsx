import { createFileRoute } from "@tanstack/react-router";
import { ReconciliationsPage } from "../../client/pages/misc/reconciliation";

/** /banking/reconcile: bank accounts to reconcile and past reconciliations. */
export const Route = createFileRoute("/banking/reconcile")({
  staticData: { module: "banking" },
  component: ReconciliationsPage,
});
