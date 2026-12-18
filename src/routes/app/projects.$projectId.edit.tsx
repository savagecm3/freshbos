import { createFileRoute } from "@tanstack/react-router";
import { ProjectEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/projects/$projectId/edit")({
  staticData: { module: "projects" },
  component: ProjectEditPage,
});
