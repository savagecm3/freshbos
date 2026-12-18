/**
 * Import from FreshBooks inside the app (/api/import/freshbooks/*). Owners and admins only.
 *
 *   status      GET  /api/import/freshbooks            connection, redirect URI, latest job (never secrets)
 *   connect     POST /api/import/freshbooks/connect     save the FreshBooks app, return the authorize URL
 *   callback    GET  /api/import/freshbooks/callback    OAuth redirect target: state check, token exchange, users/me
 *   business    POST /api/import/freshbooks/business    choose the business when there are several
 *   start       POST /api/import/freshbooks/start       new import job (runs on Durable Object alarms)
 *   retry       POST /api/import/freshbooks/retry       resume the last failed/cancelled job
 *   cancel      POST /api/import/freshbooks/cancel
 *   disconnect  POST /api/import/freshbooks/disconnect  delete the stored secret and tokens
 *
 * The job itself is in src/server/freshbooks/import-job.ts.
 */
import { z } from "zod";
import {
  FRESHBOOKS_USERS_ME_PATH,
  FreshBooksApiError,
  FreshBooksClient,
  buildAuthorizeUrl,
  freshbooksHosts,
  listBusinesses,
  requestTokens,
  usersMeIdentityId,
} from "../freshbooks/client";
import {
  ImportJobError,
  cancelImport,
  getLatestJob,
  pendingAlarmAt,
  retryImport,
  startImport,
} from "../freshbooks/import-job";
import type { ImportJobDeps } from "../freshbooks/import-job";
import {
  CredentialsUnavailableError,
  completeConnection,
  consumeOAuthState,
  createOAuthState,
  deleteConnection,
  encryptionStatus,
  loadCredentials,
  publicConnection,
  saveApp,
  selectBusiness as storeSelectBusiness,
} from "../freshbooks/store";
import { ROLE_DEFINITIONS } from "../services/auth-service";
import { sessionOf } from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const CALLBACK_PATH = "/api/import/freshbooks/callback";
export const FRESHBOOKS_DEVELOPER_DOCS_URL = "https://www.freshbooks.com/api/authentication";
export const FRESHBOOKS_APPS_URL = "https://my.freshbooks.com/#/developer";

function requireImportAccess(ctx: OpContext) {
  const session = sessionOf(ctx);
  if (session.member.level < ROLE_DEFINITIONS.admin.level) {
    throw new OpError(403, "Only owners and admins can import from FreshBooks");
  }
  return session;
}

/** The redirect URI to register in the FreshBooks app: APP_URL, or this request's origin. */
export function callbackUrl(ctx: Pick<OpContext, "env" | "request">): string {
  const base = ctx.env.appUrl ?? new URL(ctx.request.url).origin;
  return `${base.replace(/\/$/, "")}${CALLBACK_PATH}`;
}

function jobDeps(ctx: OpContext): ImportJobDeps {
  return {
    sqlite: ctx.sqlite,
    storage: ctx.storage,
    fetch: ctx.services.fetch,
    hosts: freshbooksHosts(ctx.env),
  };
}

async function scheduleWork(ctx: OpContext) {
  const at = pendingAlarmAt(ctx.sqlite);
  if (at !== null) await ctx.services.scheduleAlarm?.(at);
}

function requireEncryption(ctx: OpContext) {
  if (!encryptionStatus(ctx.env.production).canStore) {
    throw new OpError(
      503,
      "Set the SETTINGS_ENCRYPTION_KEY secret before connecting FreshBooks: the client secret and tokens are only stored encrypted. Run `pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text` (32+ characters), then try again.",
    );
  }
}

function mapErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ImportJobError) throw new OpError(error.status, error.message);
    if (error instanceof CredentialsUnavailableError)
      throw new OpError(error.status, error.message);
    throw error;
  }
}

function statusPayload(ctx: OpContext) {
  const redirectUri = callbackUrl(ctx);
  return {
    redirectUri,
    redirectUriIsHttps: redirectUri.startsWith("https://"),
    encryption: encryptionStatus(ctx.env.production),
    docs: { developerApps: FRESHBOOKS_APPS_URL, authentication: FRESHBOOKS_DEVELOPER_DOCS_URL },
    connection: publicConnection(ctx.sqlite),
    job: getLatestJob(ctx.sqlite),
  };
}

export const status = defineOp({
  access: "session",
  run: (ctx) => {
    requireImportAccess(ctx);
    return statusPayload(ctx);
  },
});

export const ConnectInput = z.object({
  clientId: z.string().trim().min(1, "Enter the Client ID").max(200),
  /** Omit to keep the stored secret (reconnecting the same app). */
  clientSecret: z.string().trim().max(500).optional(),
});

export const connect = defineOp({
  access: "session",
  input: ConnectInput,
  run: (ctx, input) => {
    const session = requireImportAccess(ctx);
    requireEncryption(ctx);
    const redirectUri = callbackUrl(ctx);
    mapErrors(() =>
      saveApp(ctx.sqlite, {
        clientId: input.clientId,
        clientSecret: input.clientSecret || null,
        redirectUri,
      }),
    );
    const state = createOAuthState(ctx.sqlite, session);
    return {
      authorizeUrl: buildAuthorizeUrl({
        clientId: input.clientId,
        redirectUri,
        state,
        hosts: freshbooksHosts(ctx.env),
      }),
    };
  },
});

export const CallbackInput = z.object({
  code: z.string().max(2000).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(500).optional(),
});

export const callback = defineOp({
  access: "session",
  input: CallbackInput,
  run: async (ctx, input) => {
    const session = requireImportAccess(ctx);
    // Checked (and consumed) first, so a forged or replayed callback never reaches FreshBooks.
    if (!input.state || !consumeOAuthState(ctx.sqlite, input.state, session)) {
      throw new OpError(
        400,
        "This FreshBooks sign-in has expired or was not started from this browser session. Click Connect FreshBooks again.",
      );
    }
    if (input.error || !input.code) {
      throw new OpError(
        400,
        input.error === "access_denied"
          ? "FreshBooks access was not granted."
          : "FreshBooks did not return an authorization code.",
      );
    }
    requireEncryption(ctx);
    const credentials = mapErrors(() => loadCredentials(ctx.sqlite));
    if (!credentials)
      throw new OpError(409, "Enter your FreshBooks app's Client ID and Secret first.");

    try {
      const hosts = freshbooksHosts(ctx.env);
      const tokens = await requestTokens(
        credentials,
        { code: input.code },
        { fetch: ctx.services.fetch, hosts },
      );
      const me = await new FreshBooksClient({
        accessToken: tokens.accessToken,
        ids: {},
        fetch: ctx.services.fetch,
        hosts,
        maxAttempts: 3,
        maxInlineWaitMs: 5_000,
      }).requestJson({
        endpoint: { base: "auth" },
        path: FRESHBOOKS_USERS_ME_PATH,
      });
      const businesses = listBusinesses(me);
      completeConnection(ctx.sqlite, {
        tokens,
        identityId: usersMeIdentityId(me),
        businesses,
        connectedBy: session.userSourceId,
      });
      ctx.services.recordEvent("freshbooks.connected", "freshbooks-import", {
        userSourceId: session.userSourceId,
        businesses: businesses.length,
      });
      return { connected: true, businesses: businesses.length };
    } catch (error) {
      if (error instanceof FreshBooksApiError)
        throw new OpError(502, error.message.split("\n")[0]!);
      throw error;
    }
  },
});

export const SelectBusinessInput = z.object({ businessId: z.string().trim().min(1).max(100) });

export const selectBusiness = defineOp({
  access: "session",
  input: SelectBusinessInput,
  run: (ctx, input) => {
    requireImportAccess(ctx);
    const job = getLatestJob(ctx.sqlite);
    if (job && ["queued", "running", "waiting"].includes(job.status))
      throw new OpError(
        409,
        "Wait for the running import to finish, or cancel it, before choosing another business.",
      );
    if (!storeSelectBusiness(ctx.sqlite, input.businessId))
      throw new OpError(404, "That business is not in this FreshBooks account");
    return statusPayload(ctx);
  },
});

export const StartInput = z.object({ mode: z.enum(["merge", "refresh"]).default("merge") });

export const start = defineOp({
  access: "session",
  input: StartInput,
  run: async (ctx, input) => {
    const session = requireImportAccess(ctx);
    const credentials = mapErrors(() => loadCredentials(ctx.sqlite));
    if (!credentials) throw new OpError(409, "Connect FreshBooks first.");
    const job = mapErrors(() =>
      startImport(jobDeps(ctx), { mode: input.mode, startedBy: session.userSourceId, credentials }),
    );
    await scheduleWork(ctx);
    ctx.services.recordEvent("freshbooks.import.started", "freshbooks-import", {
      jobId: job.id,
      mode: input.mode,
      userSourceId: session.userSourceId,
    });
    ctx.setStatus(202);
    return { job };
  },
});

export const retry = defineOp({
  access: "session",
  run: async (ctx) => {
    requireImportAccess(ctx);
    const job = mapErrors(() => retryImport(jobDeps(ctx)));
    await scheduleWork(ctx);
    ctx.setStatus(202);
    return { job };
  },
});

export const cancel = defineOp({
  access: "session",
  run: (ctx) => {
    requireImportAccess(ctx);
    return { job: cancelImport(jobDeps(ctx)) };
  },
});

export const disconnect = defineOp({
  access: "session",
  run: (ctx) => {
    const session = requireImportAccess(ctx);
    cancelImport(jobDeps(ctx));
    const removed = deleteConnection(ctx.sqlite);
    if (removed)
      ctx.services.recordEvent("freshbooks.disconnected", "freshbooks-import", {
        userSourceId: session.userSourceId,
      });
    return statusPayload(ctx);
  },
});

export const freshbooksImportOps = {
  "import.freshbooks.status": status,
  "import.freshbooks.connect": connect,
  "import.freshbooks.callback": callback,
  "import.freshbooks.selectBusiness": selectBusiness,
  "import.freshbooks.start": start,
  "import.freshbooks.retry": retry,
  "import.freshbooks.cancel": cancel,
  "import.freshbooks.disconnect": disconnect,
};
