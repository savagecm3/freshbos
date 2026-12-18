import { createFileRoute } from "@tanstack/react-router";
import { ReconciliationDetailPage } from "../../client/pages/misc/reconciliation";

/** /banking/reconcile/:id: one statement period (in progress, or its reconciliation report). */
function ReconciliationRoute() {
  const { reconciliationId } = Route.useParams();
  return <ReconciliationDetailPage reconciliationId={reconciliationId} />;
}

export const Route = createFileRoute("/banking/reconcile/$reconciliationId")({
  staticData: { module: "banking" },
  component: ReconciliationRoute,
});
