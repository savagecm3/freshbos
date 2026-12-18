import { describe, expect, it } from "vite-plus/test";
import {
  addMoney,
  EMPTY_BUSINESS_PROFILE,
  fromMinor,
  localDateTimeISO,
  todayISO,
  toMinor,
} from "./business";

describe("toMinor / fromMinor", () => {
  it("converts decimal amounts to whole cents, rounding to the nearest cent", () => {
    expect(toMinor(0)).toBe(0);
    expect(toMinor(12.34)).toBe(1234);
    expect(toMinor("12.34")).toBe(1234);
    expect(toMinor("0.1")).toBe(10);
    // 0.1 + 0.2 is 0.30000000000000004 in floating point: still 30 cents.
    expect(toMinor(0.1 + 0.2)).toBe(30);
    expect(toMinor(19.999)).toBe(2000);
    expect(toMinor(-5.25)).toBe(-525);
  });

  it("treats missing and non-numeric input as zero instead of NaN", () => {
    expect(toMinor(null)).toBe(0);
    expect(toMinor(undefined)).toBe(0);
    expect(toMinor("")).toBe(0);
    expect(toMinor("abc")).toBe(0);
    expect(toMinor(Number.NaN)).toBe(0);
    expect(toMinor(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("supports currencies with other numbers of decimals", () => {
    // JPY has no minor unit, KWD/BHD have three.
    expect(toMinor(1234, 0)).toBe(1234);
    expect(toMinor(1234.6, 0)).toBe(1235);
    expect(toMinor("1.234", 3)).toBe(1234);
    expect(fromMinor(1234, 3)).toBe(1.234);
    expect(fromMinor(1234, 0)).toBe(1234);
  });

  it("round-trips every cent value from 0.00 to 99.99 exactly", () => {
    for (let cents = 0; cents < 10_000; cents++) {
      expect(toMinor(fromMinor(cents))).toBe(cents);
      expect(toMinor((cents / 100).toFixed(2))).toBe(cents);
    }
  });
});

describe("addMoney", () => {
  it("adds without floating point drift", () => {
    expect(addMoney(0.1, 0.2)).toBe(0.3);
    expect(addMoney("10.10", "20.20", 30.3)).toBe(60.6);
    // Ten 0.1 additions are 0.9999999999999999 in plain floating point.
    expect(addMoney(...new Array(10).fill(0.1))).toBe(1);
    expect(addMoney(100, -33.33, -33.33, -33.34)).toBe(0);
  });

  it("ignores empty values and returns 0 for no input", () => {
    expect(addMoney()).toBe(0);
    expect(addMoney(null, undefined, "", 5)).toBe(5);
  });
});

describe("todayISO", () => {
  it("uses the business's timezone, not UTC", () => {
    // 2024-03-01 03:30 UTC is still Feb 29 in New York and already Mar 1 in Tokyo.
    const now = new Date("2024-03-01T03:30:00Z");
    expect(todayISO("UTC", now)).toBe("2024-03-01");
    expect(todayISO("America/New_York", now)).toBe("2024-02-29");
    expect(todayISO("Asia/Tokyo", now)).toBe("2024-03-01");
    // Late in the UTC day: Pacific/Kiritimati (UTC+14) is already on the next day.
    expect(todayISO("Pacific/Kiritimati", new Date("2024-12-31T12:00:00Z"))).toBe("2025-01-01");
  });

  it("falls back to the UTC date for an unknown timezone", () => {
    const now = new Date("2024-07-04T23:00:00Z");
    expect(todayISO("Not/AZone", now)).toBe("2024-07-04");
  });
});

describe("EMPTY_BUSINESS_PROFILE", () => {
  it("is neutral: no business data baked in", () => {
    expect(EMPTY_BUSINESS_PROFILE.name).toBe("");
    expect(EMPTY_BUSINESS_PROFILE.email).toBe("");
    expect(EMPTY_BUSINESS_PROFILE.taxNumber).toBe("");
    expect(EMPTY_BUSINESS_PROFILE.currency).toBe("USD");
  });
});

describe("localDateTimeISO", () => {
  it("shows a moment in the business's timezone (#171)", () => {
    expect(localDateTimeISO("2026-12-18T17:20:15.271Z", "America/Toronto")).toBe(
      "2026-12-18 12:20",
    );
    // Across midnight and a date line.
    expect(localDateTimeISO("2026-12-18T23:30:00.000Z", "Asia/Tokyo")).toBe("2026-12-19 08:30");
    expect(localDateTimeISO("2026-07-01T00:05:00.000Z", "UTC")).toBe("2026-07-01 00:05");
  });

  it("falls back to UTC for an unknown timezone", () => {
    expect(localDateTimeISO("2026-12-18T17:20:15.271Z", "Not/AZone")).toBe("2026-12-18 17:20");
  });
});
