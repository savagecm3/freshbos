import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import {
  fromStripeAmount,
  stripeCheckoutLocale,
  toStripeAmount,
  verifyStripeSignature,
} from "./stripe";

describe("stripe amounts", () => {
  it("converts to the smallest unit exactly", () => {
    expect(toStripeAmount(0.29, "usd")).toBe(29);
    expect(toStripeAmount(1.005, "USD")).toBe(101);
    expect(toStripeAmount("19.99", "EUR")).toBe(1999);
    expect(toStripeAmount(1500, "JPY")).toBe(1500);
    expect(fromStripeAmount(1999, "usd")).toBe(19.99);
    expect(fromStripeAmount(1500, "jpy")).toBe(1500);
  });
});

describe("verifyStripeSignature", () => {
  const secret = "whsec_test_only";
  const body = JSON.stringify({ id: "evt_1" });
  const sign = (t: number, payload = body) =>
    createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");

  it("accepts a valid signature and rejects tampering, wrong secrets and stale timestamps", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(now)}`, secret)).toBe(true);
    expect(await verifyStripeSignature(body, `t=${now},v1=00,v1=${sign(now)}`, secret)).toBe(true);
    expect(await verifyStripeSignature(`${body} `, `t=${now},v1=${sign(now)}`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(now)}`, "whsec_other")).toBe(
      false,
    );
    expect(await verifyStripeSignature(body, `t=${now - 600},v1=${sign(now - 600)}`, secret)).toBe(
      false,
    );
    expect(await verifyStripeSignature(body, `t=${now},v1=zz`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, null, secret)).toBe(false);
  });
});

describe("stripeCheckoutLocale", () => {
  it("opens Checkout in the client's document language, with Stripe's regional variants", () => {
    expect(stripeCheckoutLocale({ language: "fr", locale: "fr-FR" })).toBe("fr");
    expect(stripeCheckoutLocale({ language: "fr", locale: "fr-CA" })).toBe("fr-CA");
    expect(stripeCheckoutLocale({ language: "en", locale: "en-GB" })).toBe("en-GB");
    expect(stripeCheckoutLocale({ language: "en", locale: "en-US" })).toBe("en");
    expect(stripeCheckoutLocale({ language: "es", locale: "es-MX" })).toBe("es-419");
    expect(stripeCheckoutLocale({ language: "es", locale: "es-ES" })).toBe("es");
    expect(stripeCheckoutLocale({ language: "pt", locale: "pt-BR" })).toBe("pt-BR");
    expect(stripeCheckoutLocale({ language: "nb", locale: "nb-NO" })).toBe("nb");
    expect(stripeCheckoutLocale({ language: "hr", locale: "hr-HR" })).toBe("hr");
  });

  it("leaves anything else to Stripe", () => {
    expect(stripeCheckoutLocale(null)).toBeNull();
    expect(stripeCheckoutLocale({ language: "xx", locale: "xx" })).toBeNull();
  });
});
