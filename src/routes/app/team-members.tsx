import { createFileRoute } from "@tanstack/react-router";
import { TeamMembersPage } from "../../client/pages/misc";

export const Route = createFileRoute("/team-members")({
  staticData: { module: "teamMembers" },
  component: TeamMembersPage,
});
