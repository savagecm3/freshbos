// The read-only document sheet the client portal shows, in the client's language.
import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PaperDocumentEditor, PaperDocumentSheet } from "./PaperDocument";
import { mapClientRowToPaperClient } from "../../pages/forms";
import { defaultLateFee } from "../../../shared/late-payments";
import type { PaperDocumentData } from "./PaperDocument";
import type { DocumentLocale } from "../../../shared/document-i18n";

const data: PaperDocumentData = {
  type: "invoice",
  documentNumber: "0041",
  issueDate: "2026-03-05",
  dueDate: "2026-04-04",
  currencyCode: "EUR",
  client: { organization: "Client Co" },
  company: { name: "Acme Inc.", street: "", cityProvincePostal: "", country: "" },
  lines: [{ name: "Consulting", rate: 1234.5, qty: 1 }],
  notes: "Merci",
};

function render(documentLocale?: DocumentLocale) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <PaperDocumentSheet data={data} documentLocale={documentLocale} />
    </QueryClientProvider>,
  );
}

describe("PaperDocumentSheet language", () => {
  it("shows a French client's invoice in French, with French dates and numbers", () => {
    const html = render({ language: "fr", locale: "fr-FR" });
    expect(html).toContain("Facturé à");
    expect(html).toContain("Date d&#x27;échéance");
    expect(html).toContain("Numéro de facture");
    expect(html).toContain("Montant dû (EUR)");
    expect(html).toContain("Sous-total");
    expect(html).toContain("4 avr. 2026");
    expect(html).toMatch(/1\s234,50\s€/u);
    expect(html).not.toContain("Billed To");
  });

  it("keeps English labels without a client language", () => {
    const html = render();
    expect(html).toContain("Billed To");
    expect(html).toContain("Amount Due (EUR)");
  });
});

describe("PaperDocumentSheet taxes", () => {
  it("prints the client's tax ID and each tax's registration number (FreshBooks)", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentSheet
          data={{
            ...data,
            client: { organization: "Client Co", vatName: "VAT", vatNumber: "VAT-CLIENT-1" },
            taxes: [{ name: "GST", percent: 5, registrationNumber: "GST-0001", amount: 61.73 }],
          }}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("<div>VAT: VAT-CLIENT-1</div>");
    expect(html).toContain("GST (5% #GST-0001)");
  });

  it("reads the client's tax ID from the document, with its name", () => {
    const client = mapClientRowToPaperClient(undefined, {
      organization: "Client Co",
      vat_name: "GST",
      vat_number: "GST-CLIENT-2",
    });
    expect([client?.vatName, client?.vatNumber]).toEqual(["GST", "GST-CLIENT-2"]);
  });
});

describe("PaperDocumentEditor late-payment settings", () => {
  const renderEditor = (client: PaperDocumentData["client"]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <PaperDocumentEditor
          type="invoice"
          initialData={{ client }}
          onCancel={() => {}}
          onSaveDraft={() => {}}
          onSend={() => {}}
        />
      </QueryClientProvider>,
    );

  it("shows the client's own reminders and late fee as On when the invoice doesn't set them", () => {
    const html = renderEditor({
      organization: "Client Co",
      lateReminders: [{ position: 1, enabled: true, delay: 3, when: "after", body: "" }],
      lateFee: { ...defaultLateFee(), enabled: true, value: "5" },
    });
    expect(html).toContain("Client&#x27;s settings: ");
    expect(html).not.toContain(">Off<");
  });
});

describe("mapClientRowToPaperClient", () => {
  it("carries the client's currency and late-payment settings to the editor", () => {
    const c = mapClientRowToPaperClient({
      id: 1,
      sourceId: "1",
      organization: "Client Co",
      firstName: null,
      lastName: null,
      email: null,
      phone: null,
      currencyCode: "EUR",
      visibilityState: 0,
      updatedAt: null,
      lateRemindersJson: [{ enabled: true, delay: 1, when: "after" }],
      lateFeeJson: null,
    });
    expect(c?.currencyCode).toBe("EUR");
    expect(c?.lateReminders?.[0]).toMatchObject({ enabled: true, delay: 1 });
    expect(c?.lateFee).toBeNull();
  });
});
