import { createFileRoute } from "@tanstack/react-router";
import { validateReportSearch } from "../../client/lib/report-search";
import { ReportDetailPage } from "../../client/pages/reports";

export const Route = createFileRoute("/reports/$reportId")({
  staticData: { module: "reports" },
  validateSearch: validateReportSearch,
  component: ReportDetailPage,
});
