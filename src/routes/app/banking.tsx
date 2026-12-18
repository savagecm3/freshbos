import { createFileRoute } from "@tanstack/react-router";
import { BankingPage } from "../../client/pages/misc";

export const Route = createFileRoute("/banking")({
  staticData: { module: "banking" },
  component: BankingPage,
});
