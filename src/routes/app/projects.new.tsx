import { createFileRoute } from "@tanstack/react-router";
import { ProjectFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/projects/new")({
  staticData: { module: "projects" },
  component: ProjectFormPage,
});
