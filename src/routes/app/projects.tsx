import { createFileRoute } from "@tanstack/react-router";
import { ProjectsPage } from "../../client/pages/projects";

export const Route = createFileRoute("/projects")({
  staticData: { module: "projects" },
  component: ProjectsPage,
});
