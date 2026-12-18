/**
 * Exports a read-only FreshBooks snapshot to <FRESHBOS_DATA_DIR>/freshbooks/raw/<id> (the
 * advanced/offline import path; the in-app import is Settings → Import from FreshBooks). See
 * docs/importing-from-freshbooks.md.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "./lib/config";
import { createChecksum, FreshBooksClient } from "./lib/freshbooks-client";
import { FRESHBOOKS_USERS_ME_PATH } from "../server/freshbooks/client";
import { allFreshBooksEndpoints } from "../shared/freshbooks-endpoints";
import type { EndpointDefinition, SnapshotManifest, SnapshotManifestEntry } from "../shared/types";

const args = new Set(process.argv.slice(2));
const selected = process.argv
  .slice(2)
  .filter((arg) => arg.startsWith("--only="))
  .flatMap((arg) =>
    arg
      .slice("--only=".length)
      .split(",")
      .map((item) => item.trim()),
  );

const config = await getConfig();
const accessToken = config.freshBooksAccessToken;
if (!accessToken) {
  console.error(
    "Missing FreshBooks access token. Run `pnpm run freshbooks:auth-url`, then `pnpm run freshbooks:token --code=...` first.",
  );
  process.exit(1);
}

const client = new FreshBooksClient({ ...config, freshBooksAccessToken: accessToken });
// The account id, business id and UUID are discovered from /users/me; set
// FRESHBOOKS_BUSINESS_ID to choose a business when the login has several.
const businessIdentity = await discoverBusinessIdentity();
config.freshBooksBusinessId ??= businessIdentity.businessId;
config.freshBooksBusinessUuid ??= businessIdentity.businessUuid;
config.freshBooksAccountId ??= businessIdentity.accountId;
if (!config.freshBooksAccountId) {
  console.error("Could not determine the FreshBooks account id. Set FRESHBOOKS_ACCOUNT_ID.");
  process.exit(1);
}
const exportId = new Date().toISOString().replaceAll(/[:.]/g, "-");
const exportDir = path.join(config.importDir, "raw", exportId);
await mkdir(exportDir, { recursive: true });

const endpoints = allFreshBooksEndpoints.filter((endpoint) => {
  if (!endpoint.exportable) return false;
  if (selected.length === 0) return true;
  return selected.includes(endpoint.id);
});

const manifest: SnapshotManifest = {
  id: exportId,
  createdAt: new Date().toISOString(),
  accountId: config.freshBooksAccountId,
  businessId: config.freshBooksBusinessId,
  entries: [],
};
const exportedRecords = new Map<string, unknown[]>();

for (const endpoint of endpoints) {
  manifest.entries.push(await exportEndpoint(endpoint));
}

await writeFile(path.join(exportDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`FreshBooks snapshot written to ${exportDir}`);

async function exportEndpoint(endpoint: EndpointDefinition): Promise<SnapshotManifestEntry> {
  const endpointDir = path.join(exportDir, endpoint.id.replaceAll(/[:/]/g, "_"));
  await mkdir(endpointDir, { recursive: true });

  if (endpoint.id === "serviceRates")
    return exportDependentEndpoint(endpoint, "services", "service/{id}/rate");
  if (endpoint.id === "invoicePaymentOptions")
    return exportDependentEndpoint(endpoint, "invoices", "invoice/{id}/payment_options");

  const files: string[] = [];
  const allRecords: unknown[] = [];
  let page = 1;
  let totalPages = 1;
  let total = 0;

  try {
    do {
      const pageData = await fetchEndpointPage(endpoint, page);
      totalPages = pageData.pages || 1;
      total = pageData.total;
      allRecords.push(...pageData.data);

      const filename = `page-${String(page).padStart(4, "0")}.json`;
      const filePath = path.join(endpointDir, filename);
      await writeFile(filePath, `${JSON.stringify(pageData.raw, null, 2)}\n`);
      files.push(path.relative(exportDir, filePath));

      page += 1;
    } while (endpoint.supportsPagination && page <= totalPages);

    const recordsPath = path.join(endpointDir, "records.json");
    await writeFile(recordsPath, `${JSON.stringify(allRecords, null, 2)}\n`);
    files.push(path.relative(exportDir, recordsPath));
    exportedRecords.set(endpoint.id, allRecords);

    console.log(`${endpoint.id}: exported ${allRecords.length} records`);

    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: totalPages,
      total,
      records: allRecords.length,
      files,
      checksum: createChecksum(allRecords),
      status: "ok",
    };
  } catch (error) {
    if (!args.has("--strict")) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`${endpoint.id}: skipped (${message.split("\n")[0]})`);

      return {
        endpointId: endpoint.id,
        label: endpoint.label,
        path: endpoint.path,
        exportedAt: new Date().toISOString(),
        pages: 0,
        total: 0,
        records: 0,
        files,
        checksum: createChecksum([]),
        status: "skipped",
        error: message,
      };
    }

    throw error;
  }
}

async function exportDependentEndpoint(
  endpoint: EndpointDefinition,
  parentEndpointId: string,
  pathTemplate: string,
): Promise<SnapshotManifestEntry> {
  const endpointDir = path.join(exportDir, endpoint.id.replaceAll(/[:/]/g, "_"));
  await mkdir(endpointDir, { recursive: true });
  const parents = exportedRecords.get(parentEndpointId) ?? [];
  const files: string[] = [];
  const allRecords: unknown[] = [];
  const errors: string[] = [];

  try {
    for (const parent of parents.filter(isRecord)) {
      const id = sourceId(parent);
      const pathForParent = `/${pathTemplate.replace("{id}", encodeURIComponent(id))}`;
      const filename = `${parentEndpointId}-${id}.json`;
      const filePath = path.join(endpointDir, filename);
      try {
        const raw = await client.requestJson({ endpoint, path: pathForParent });
        await writeFile(filePath, `${JSON.stringify(raw, null, 2)}\n`);
        files.push(path.relative(exportDir, filePath));
        allRecords.push({ parentEndpointId, parentSourceId: id, response: raw });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("404 Not Found")) {
          continue;
        }
        errors.push(`${parentEndpointId}:${id}: ${message}`);
        allRecords.push({ parentEndpointId, parentSourceId: id, error: message });
      }
    }

    const recordsPath = path.join(endpointDir, "records.json");
    await writeFile(recordsPath, `${JSON.stringify(allRecords, null, 2)}\n`);
    files.push(path.relative(exportDir, recordsPath));
    exportedRecords.set(endpoint.id, allRecords);

    console.log(`${endpoint.id}: exported ${allRecords.length} dependent records`);

    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: 1,
      total: allRecords.length,
      records: allRecords.length,
      files,
      checksum: createChecksum(allRecords),
      status: errors.length === 0 ? "ok" : "failed",
      error: errors.length ? errors.join("\n") : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`${endpoint.id}: skipped (${message.split("\n")[0]})`);
    return {
      endpointId: endpoint.id,
      label: endpoint.label,
      path: endpoint.path,
      exportedAt: new Date().toISOString(),
      pages: 0,
      total: 0,
      records: 0,
      files,
      checksum: createChecksum([]),
      status: "skipped",
      error: message,
    };
  }
}

async function discoverBusinessIdentity(): Promise<{
  businessId?: string;
  businessUuid?: string;
  accountId?: string;
}> {
  try {
    const raw = await client.requestJson({
      path: FRESHBOOKS_USERS_ME_PATH,
      endpoint: { base: "auth" },
    });
    const memberships = (
      deepFindArray(raw, "business_memberships") ??
      deepFindArray(raw, "businessMemberships") ??
      []
    ).filter(isRecord);
    const businesses = memberships.map((m) => (isRecord(m.business) ? m.business : m));
    const wanted = config.freshBooksBusinessId;
    const business = wanted
      ? businesses.find((b) => String(b.id ?? b.business_id ?? b.businessid) === wanted)
      : businesses.length === 1
        ? businesses[0]
        : undefined;
    if (!business) {
      if (businesses.length > 1) {
        const list = businesses
          .map((b) => `${String(b.id)} (${String(b.name ?? "unnamed")})`)
          .join(", ");
        console.error(
          `This FreshBooks login has several businesses: ${list}. Set FRESHBOOKS_BUSINESS_ID to pick one.`,
        );
        process.exit(1);
      }
      return {};
    }
    const id = business.id ?? business.business_id ?? business.businessid;
    const uuid = business.business_uuid ?? business.uuid;
    const accountId = business.account_id;
    if (id) console.log(`Discovered FreshBooks business id ${String(id)}`);
    if (accountId) console.log(`Discovered FreshBooks account id ${String(accountId)}`);
    return {
      businessId: id ? String(id) : undefined,
      businessUuid: uuid ? String(uuid) : undefined,
      accountId: accountId ? String(accountId) : undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Could not discover business id: ${message.split("\n")[0]}`);
  }

  return {};
}

async function fetchEndpointPage(endpoint: EndpointDefinition, page: number) {
  try {
    return await client.fetchPage(endpoint, page, 100);
  } catch (error) {
    if ((endpoint.includes?.length ?? 0) === 0) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `${endpoint.id}: retrying page ${page} without includes after ${message.split("\n")[0]}`,
    );
    return client.fetchPageWithoutIncludes(endpoint, page, 100);
  }
}

function deepFindArray(value: unknown, key: string): unknown[] | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value[key];
  if (Array.isArray(direct)) return direct;

  for (const child of Object.values(value)) {
    if (isRecord(child)) {
      const found = deepFindArray(child, key);
      if (found) return found;
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sourceId(raw: Record<string, unknown>): string {
  return String(
    raw.id ??
      raw.userid ??
      raw.invoiceid ??
      raw.estimateid ??
      raw.expenseid ??
      raw.logid ??
      raw.itemid ??
      raw.taxid ??
      raw.projectid ??
      raw.serviceid ??
      raw.callbackid ??
      raw.billid ??
      raw.bill_paymentid ??
      raw.vendorid ??
      raw.creditid,
  );
}
