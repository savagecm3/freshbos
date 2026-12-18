import { describe, expect, it } from "vite-plus/test";
import { emailGreetingName, resourceListUrl } from "./api";
import { mapClientRowToPaperClient } from "../pages/forms";
import { defaultDocumentEmail } from "../../shared/document-i18n";

describe("resourceListUrl", () => {
  it("returns the bare list path with no filters", () => {
    expect(resourceListUrl("clients")).toBe("/api/resources/clients");
  });
  it("encodes the search query and list filters", () => {
    expect(
      resourceListUrl("invoices", "a&b", {
        includeArchived: true,
        visibilityState: 0,
        clientSourceId: "c 1",
      }),
    ).toBe(
      "/api/resources/invoices?q=a%26b&includeArchived=true&visibilityState=0&clientSourceId=c+1",
    );
  });
});

describe("emailGreetingName (send dialog greeting)", () => {
  it("greets the contact's first name, else the organisation", () => {
    expect(
      emailGreetingName({ firstName: "Jane", contactName: "Jane Doe", organization: "Acme Inc." }),
    ).toBe("Jane");
    expect(emailGreetingName({ contactName: "Jane Doe", organization: "Acme Inc." })).toBe("Jane");
    expect(emailGreetingName({ organization: "Acme Inc." })).toBe("Acme Inc.");
    expect(emailGreetingName(undefined)).toBe("");
  });

  it("reads the first name from a client record, and the built-in email uses it", () => {
    const client = mapClientRowToPaperClient({
      sourceId: "c1",
      organization: "Acme Inc.",
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
    } as never);
    expect(client?.firstName).toBe("Jane");
    const email = defaultDocumentEmail({
      kind: "invoice",
      number: "0001",
      recipientName: emailGreetingName(client),
    });
    expect(email.message.startsWith("Hi Jane,")).toBe(true);
  });
});
