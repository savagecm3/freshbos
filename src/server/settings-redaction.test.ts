import { describe, expect, it } from "vite-plus/test";
import { isSecretKey, redactSettings } from "./settings-store";

describe("isSecretKey", () => {
  it("matches every kind of credential field, in any case", () => {
    for (const k of [
      "smtpPassword",
      "smtpPass",
      "apiKey",
      "api_key",
      "stripeSecretKey",
      "stripeWebhookSecret",
      "plaidSecret",
      "clientSecret",
      "accessToken",
      "postmarkServerToken",
      "simplefinAccessUrl",
      "access_url",
      "privateKey",
      "APIKEY",
    ]) {
      expect(isSecretKey(k), k).toBe(true);
    }
  });

  it("does not treat ordinary fields or the derived *Set flags as secrets", () => {
    for (const k of [
      "smtpHost",
      "smtpUser",
      "smtpFrom",
      "provider",
      "stripePublishableKey",
      "apiKeySet",
      "smtpPasswordSet",
      "logoUrl",
      "tokenCount",
    ]) {
      expect(isSecretKey(k), k).toBe(false);
    }
  });
});

describe("redactSettings", () => {
  it("blanks secrets at any depth and in arrays, and reports whether each was set", () => {
    const input = {
      emails: { smtpHost: "smtp.example.com", smtpPassword: "hunter2", apiKey: "" },
      payments: {
        stripe: true,
        stripeSecretKey: "sk_test_123",
        nested: { webhookSecret: "whsec_abc" },
      },
      banking: { connections: [{ name: "Example Bank", accessToken: "access-sandbox-1" }] },
      ai: { apiKey: null },
    };
    const out = redactSettings(input);
    expect(out).toEqual({
      emails: {
        smtpHost: "smtp.example.com",
        smtpPassword: "",
        smtpPasswordSet: true,
        apiKey: "",
        apiKeySet: false,
      },
      payments: {
        stripe: true,
        stripeSecretKey: "",
        stripeSecretKeySet: true,
        nested: { webhookSecret: "", webhookSecretSet: true },
      },
      banking: { connections: [{ name: "Example Bank", accessToken: "", accessTokenSet: true }] },
      ai: { apiKey: "", apiKeySet: false },
    });
    expect(JSON.stringify(out)).not.toMatch(/hunter2|sk_test_123|whsec_abc|access-sandbox-1/);
    // The input is not modified.
    expect(input.emails.smtpPassword).toBe("hunter2");
  });
});
