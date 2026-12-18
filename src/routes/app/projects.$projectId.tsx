import { createFileRoute } from "@tanstack/react-router";
import { ProjectDetailPage } from "../../client/pages/projects";

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { module: "projects" },
  component: ProjectDetailPage,
});
