/**
 * The op registry: every operation the Durable Object can run, by name. Route handlers call them
 * with `callDb(request, "<name>", input)`. Add new ops here (one module per domain).
 */
import * as admin from "./admin";
import * as adminRestore from "./admin-restore";
import { authOps } from "./auth-registry";
import * as backups from "./backups";
import * as business from "./business";
import { clientPortalOps } from "./client-portal";
import { clientMergeOps } from "./client-merge";
import { clientPortalDownloadOps } from "./client-portal-download";
import { clientPortalPayOps } from "./client-portal-pay";
import { clientPortalTeamOps } from "./client-portal-team";
import { documentCommentOps } from "./document-comments";
import { domainOps } from "./domain";
import { freshbooksImportOps } from "./freshbooks-import";
import * as mcp from "./mcp";
import * as connectedApps from "./connected-apps";
import { publicOps } from "./public-registry";
import * as setup from "./setup";
import * as system from "./system";
import { webhookOps } from "./webhooks";
import type { OpDefinition } from "./types";

export const ops = {
  "system.health": system.health,
  "system.updateCheck": system.updateCheck,
  "system.notFound": system.notFound,
  "setup.status": setup.setupStatus,
  "setup.complete": setup.completeSetup,
  "business.getProfile": business.getProfile,
  "admin.status": admin.status,
  "admin.seedSql": admin.seedSql,
  "admin.seedFile": admin.seedFile,
  "admin.exportTables": admin.exportTables,
  "admin.exportTable": admin.exportTable,
  "admin.restore": adminRestore.restore,
  "backups.status": backups.status,
  "backups.authorize": backups.authorize,
  "backups.downloadStart": backups.downloadStart,
  "backups.downloadPage": backups.downloadPage,
  "backups.restore": backups.restore,
  "backups.restorePoint": backups.restorePoint,
  "mcp.handle": mcp.handle,
  ...publicOps,
  ...clientPortalOps,
  ...clientPortalPayOps,
  ...clientPortalTeamOps,
  ...clientPortalDownloadOps,
  ...clientMergeOps,
  ...documentCommentOps,
  ...authOps,
  "oauth.apps.list": connectedApps.list,
  "oauth.apps.revoke": connectedApps.revoke,
  ...domainOps,
  ...freshbooksImportOps,
  ...webhookOps,
} satisfies Record<string, OpDefinition<any, any>>;

export type Ops = typeof ops;
export type OpName = keyof Ops;
/** The op's input (as parsed by its schema; route handlers validate with the same schema). */
export type OpInput<K extends OpName> = Ops[K] extends OpDefinition<infer I, any> ? I : never;
export type OpOutput<K extends OpName> =
  Ops[K] extends OpDefinition<any, infer O> ? Awaited<O> : never;
