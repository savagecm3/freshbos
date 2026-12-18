import { describe, expect, it } from "vite-plus/test";
import {
  parseLocalizedAmount,
  currencyDecimals,
  formatMinor,
  inclusiveTaxMinor,
  lineTaxesMinor,
  normalizeMoney,
  parseMinor,
  percentOfMinor,
  subtractMoney,
  sumMoney,
} from "./money";

describe("parseMinor / formatMinor", () => {
  it("parses decimal strings exactly, rounding half away from zero", () => {
    expect(parseMinor("1.005")).toBe(101);
    expect(parseMinor(1.005)).toBe(101);
    expect(parseMinor("-1.005")).toBe(-101);
    expect(parseMinor("1.004")).toBe(100);
    expect(parseMinor("0.1")).toBe(10);
    expect(parseMinor(".5")).toBe(50);
    expect(parseMinor("12")).toBe(1200);
    expect(parseMinor("1e2")).toBe(10000);
    expect(parseMinor("  3.10 ")).toBe(310);
  });

  it("treats empty and invalid input as zero", () => {
    expect(parseMinor(null)).toBe(0);
    expect(parseMinor("")).toBe(0);
    expect(parseMinor("abc")).toBe(0);
    expect(parseMinor("1,000.00")).toBe(0);
    expect(parseMinor(Number.NaN)).toBe(0);
  });

  it("supports zero- and three-decimal currencies", () => {
    expect(currencyDecimals("JPY")).toBe(0);
    expect(currencyDecimals("KWD")).toBe(3);
    expect(currencyDecimals("EUR")).toBe(2);
    expect(currencyDecimals("not-a-code")).toBe(2);
    expect(parseMinor("1234.5", 0)).toBe(1235);
    expect(formatMinor(1235, 0)).toBe("1235");
    expect(formatMinor(1005, 3)).toBe("1.005");
  });

  it("formats minor units as fixed decimals", () => {
    expect(formatMinor(1234)).toBe("12.34");
    expect(formatMinor(5)).toBe("0.05");
    expect(formatMinor(-5)).toBe("-0.05");
    expect(formatMinor(0)).toBe("0.00");
  });

  it("normalizes, sums and subtracts without float drift", () => {
    expect(normalizeMoney(1.005)).toBe("1.01");
    expect(normalizeMoney("2.675")).toBe("2.68");
    expect(sumMoney(["0.1", "0.2"])).toBe("0.30");
    expect(subtractMoney("100.10", "2.95")).toBe("97.15");
    expect(subtractMoney("0.3", "0.1")).toBe("0.20");
  });
});

describe("tax helpers", () => {
  it("computes percentage tax once, half away from zero", () => {
    // 0.15 * 10% = 0.015 → 0.02 (float math gives 0.01)
    expect(percentOfMinor(15, "10")).toBe(2);
    expect(percentOfMinor(10000, "13")).toBe(1300);
    expect(percentOfMinor(10000, "14.975")).toBe(1498);
    expect(percentOfMinor(10000, null)).toBe(0);
  });

  it("compounds the second tax on the rounded first tax", () => {
    expect(lineTaxesMinor(10000, "5", "9.975", true)).toEqual({ tax1: 500, tax2: 1047 });
    expect(lineTaxesMinor(10000, "5", "9.975", false)).toEqual({ tax1: 500, tax2: 998 });
  });

  it("extracts tax included in a gross amount", () => {
    expect(inclusiveTaxMinor(11300, "13")).toBe(1300);
    expect(inclusiveTaxMinor(10500, "5")).toBe(500);
    expect(inclusiveTaxMinor(100, "20")).toBe(17);
    expect(inclusiveTaxMinor(100, "0")).toBe(0);
  });
});

describe("parseLocalizedAmount", () => {
  it("reads amounts typed with the locale's thousands separator", () => {
    expect(parseLocalizedAmount("1,250.50", "en-US")).toBe("1250.50");
    expect(parseLocalizedAmount("$1,250,000", "en-US")).toBe("1250000");
    expect(parseLocalizedAmount("1.250,50", "de-DE")).toBe("1250.50");
    expect(parseLocalizedAmount("1 250,50", "fr-FR")).toBe("1250.50");
    expect(parseLocalizedAmount("12,5", "de-DE")).toBe("12.5");
    expect(parseLocalizedAmount(" 42 ", "en-US")).toBe("42");
    expect(parseLocalizedAmount("1250.50", "de-DE")).toBe("1250.50");
    expect(parseLocalizedAmount("-5.25", "en-US")).toBe("-5.25");
  });

  it("refuses ambiguous or malformed input instead of guessing", () => {
    expect(parseLocalizedAmount("1,25", "en-US")).toBeNull();
    expect(parseLocalizedAmount("12,50.00", "en-US")).toBeNull();
    expect(parseLocalizedAmount("abc", "en-US")).toBeNull();
    expect(parseLocalizedAmount("", "en-US")).toBeNull();
    expect(parseLocalizedAmount("1.2.3", "en-US")).toBeNull();
  });
});
