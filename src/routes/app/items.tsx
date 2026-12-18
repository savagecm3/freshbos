import { createFileRoute } from "@tanstack/react-router";
import { ItemsPage } from "../../client/pages/misc";

export const Route = createFileRoute("/items")({
  staticData: { module: "itemsAndServices" },
  component: ItemsPage,
});
