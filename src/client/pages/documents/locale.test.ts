import { describe, expect, it } from "vite-plus/test";
import {
  addDaysISO,
  currencyOptions,
  daysBetween,
  daysPastDue,
  formatMoneyWhole,
  sumByCurrency,
} from "./locale";

describe("calendar-day helpers", () => {
  it("counts overdue days by calendar date, not timestamps", () => {
    expect(daysPastDue("2026-01-10", "2026-01-10")).toBe(0);
    expect(daysPastDue("2026-01-10", "2026-01-11")).toBe(1);
    expect(daysPastDue("2026-01-10", "2026-01-09")).toBe(0);
    expect(daysPastDue("", "2026-01-09")).toBe(0);
  });
  it("adds days across month and year ends", () => {
    expect(addDaysISO("2026-12-25", 10)).toBe("2027-01-04");
    expect(addDaysISO("2028-02-28", 1)).toBe("2028-02-29");
  });
  it("measures the gap between dates", () => {
    expect(daysBetween("2026-01-01", "2026-01-31")).toBe(30);
    expect(daysBetween(null, "2026-01-31")).toBeNull();
  });
});

describe("currency helpers", () => {
  it("lists far more than five currencies and keeps unusual saved codes", () => {
    const opts = currencyOptions(["XYZ"]);
    const codes = opts.map((o) => o.value);
    expect(codes).toContain("JPY");
    expect(codes).toContain("INR");
    expect(codes).toContain("XYZ");
    expect(opts.length).toBeGreaterThan(40);
  });
  it("formats whole-unit KPIs with the right symbol", () => {
    expect(formatMoneyWhole(1234.4, "EUR", "en-US")).toBe("€1,234");
    expect(formatMoneyWhole(1234.4, "JPY", "en-US")).toBe("¥1,234");
  });
  it("sums per currency without merging", () => {
    const m = sumByCurrency(
      [
        { c: "usd", a: 1.1 },
        { c: "USD", a: 2.2 },
        { c: "INR", a: 5 },
      ],
      (r) => r.c,
      (r) => r.a,
    );
    expect(m.get("USD")).toBe(3.3);
    expect(m.get("INR")).toBe(5);
  });
});
