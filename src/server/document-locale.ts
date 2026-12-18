import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../db/client";
import { clients } from "../db/schema";
import { resolveDocumentLocale } from "../shared/document-i18n";
import type { DocumentLocale } from "../shared/document-i18n";
import { getBusinessProfile } from "./settings-store";

/** The language and formatting locale of documents sent to a client (see shared/document-i18n.ts). */
export function clientDocumentLocale(
  db: DatabaseClient,
  clientSourceId: string | null | undefined,
): DocumentLocale {
  const client = clientSourceId
    ? db
        .select({ language: clients.language, pCountry: clients.pCountry })
        .from(clients)
        .where(eq(clients.sourceId, clientSourceId))
        .get()
    : undefined;
  return resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: getBusinessProfile(db).locale,
  });
}
