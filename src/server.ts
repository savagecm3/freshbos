/**
 * Worker entry (`entrypoint` in cloudflare.config.ts). TanStack Start serves the app shell and every API route
 * (src/routes/api/**). This module also exports the database Durable Object, which rpc.ts reaches through `exports`,
 * and handles receipts emailed in through Cloudflare Email Routing (docs/receipts.md).
 */
import handler from "@tanstack/react-start/server-entry";

import { withDocumentHeaders } from "./server/document-headers";
import { handleWellKnown } from "./server/auth/forward";
import { handleReceiptEmail } from "./server/receipts/email-handler";
import type { IncomingEmail } from "./server/receipts/email-handler";
import { databaseStub } from "./server/rpc";

export { FreshbosDatabaseDO } from "./server/runtime/database-do";

export default {
  async fetch(request: Request, ...rest: unknown[]): Promise<Response> {
    // OAuth discovery for the MCP endpoint lives at the site root, outside the /api routes.
    const wellKnown = handleWellKnown(request);
    if (wellKnown) return wellKnown;
    const response = await (
      handler.fetch as (req: Request, ...args: unknown[]) => Promise<Response>
    )(request, ...rest);
    return withDocumentHeaders(response);
  },

  /** Cloudflare Email Routing: a receipt sent to the inbox address becomes a draft expense. */
  async email(message: IncomingEmail, env: Cloudflare.Env): Promise<void> {
    await handleReceiptEmail(message, {
      deliver: (email) => databaseStub().receiveReceiptEmail(email),
      inboxAddress: env.RECEIPTS_EMAIL ?? null,
      // `cf dev` simulates incoming mail without Email Routing's Authentication-Results header.
      skipDmarc: env.ENVIRONMENT === "development",
    });
  },
};
