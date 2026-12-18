import { describe, expect, it } from "vite-plus/test";
import { newClientValues } from "./forms";

describe("new client form", () => {
  it("starts in the business currency and language (FreshBooks parity)", () => {
    expect(newClientValues({ currency: "EUR", locale: "fr-FR" })).toMatchObject({
      currencyCode: "EUR",
      language: "fr",
    });
    expect(newClientValues({ currency: "cad", locale: "en-CA" })).toMatchObject({
      currencyCode: "CAD",
      language: "en",
    });
  });
});
