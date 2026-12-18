import { createFileRoute } from "@tanstack/react-router";
import { UploadsPage } from "../../client/pages/expenses";

export const Route = createFileRoute("/uploads")({
  staticData: { module: "expenses" },
  component: UploadsPage,
});
