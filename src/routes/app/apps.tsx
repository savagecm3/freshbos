import { createFileRoute } from "@tanstack/react-router";
import { AppsPage } from "../../client/pages/misc";

export const Route = createFileRoute("/apps")({
  staticData: { module: "apps" },
  component: AppsPage,
});
