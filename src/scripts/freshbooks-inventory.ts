import { allFreshBooksEndpoints } from "../shared/freshbooks-endpoints";

const rows = allFreshBooksEndpoints.map((endpoint) => ({
  id: endpoint.id,
  label: endpoint.label,
  base: endpoint.base,
  path: endpoint.path,
  collectionKey: endpoint.collectionKey ?? "",
  scopes: endpoint.scopes.join(", "),
  includes: endpoint.includes?.join(", ") ?? "",
  exportable: endpoint.exportable ? "yes" : "no",
}));

console.table(rows);
console.log(`Inventory contains ${rows.length} FreshBooks resources and reports.`);
