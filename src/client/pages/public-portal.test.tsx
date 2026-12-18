// The client portal's own words (footer) follow the client's language, like the document.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { documentTranslator } from "../../shared/document-i18n";
import { PortalShell } from "./public-portal";

describe("PortalShell", () => {
  it("writes the footer in the client's language", () => {
    const html = renderToStaticMarkup(
      <PortalShell t={documentTranslator("fr")}>
        <p>Facture</p>
      </PortalShell>,
    );
    expect(html).toContain("Connectez-vous pour voir tous vos documents");
    expect(html).toContain("Propulsé par Freshbos");
    expect(html).not.toContain("Sign in to see all your documents");
  });

  it("stays in English without a translator", () => {
    const html = renderToStaticMarkup(
      <PortalShell>
        <p>Invoice</p>
      </PortalShell>,
    );
    expect(html).toContain("Sign in to see all your documents");
    expect(html).toContain("Powered by Freshbos");
  });
});
