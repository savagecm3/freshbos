import { createFileRoute } from "@tanstack/react-router";
import { TimeTrackingPage } from "../../client/pages/time-tracking";

export const Route = createFileRoute("/time-tracking")({
  staticData: { module: "timeTracking" },
  component: TimeTrackingPage,
});
