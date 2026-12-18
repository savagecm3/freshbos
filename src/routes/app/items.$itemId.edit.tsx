import { createFileRoute } from "@tanstack/react-router";
import { ItemEditPage } from "../../client/pages/forms";

export const Route = createFileRoute("/items/$itemId/edit")({
  staticData: { module: "itemsAndServices" },
  component: ItemEditPage,
});
