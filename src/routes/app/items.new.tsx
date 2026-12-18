import { createFileRoute } from "@tanstack/react-router";
import { ItemFormPage } from "../../client/pages/forms";

export const Route = createFileRoute("/items/new")({
  staticData: { module: "itemsAndServices" },
  component: ItemFormPage,
});
