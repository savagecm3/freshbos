import { describe, expect, it } from "vite-plus/test";
import {
  fiscalMonthLabels,
  fiscalStartMonthFromEnd,
  fiscalYearLabel,
  fiscalYearOf,
  fiscalYearRange,
  parseFiscalYearEndDay,
  parseFiscalYearEndMonth,
} from "./fiscal-year";

describe("fiscal year", () => {
  it("reads every stored form of the fiscal year end", () => {
    expect(parseFiscalYearEndMonth("June 30")).toBe(6);
    expect(parseFiscalYearEndMonth("Jun 30")).toBe(6);
    expect(parseFiscalYearEndMonth("september")).toBe(9);
    expect(parseFiscalYearEndMonth("06")).toBe(6);
    expect(parseFiscalYearEndMonth("06-30")).toBe(6);
    expect(parseFiscalYearEndMonth("2026-03-31")).toBe(3);
    expect(parseFiscalYearEndMonth("13")).toBeNull();
    expect(parseFiscalYearEndMonth("Ju 30")).toBeNull();
    expect(parseFiscalYearEndMonth("")).toBeNull();
    expect(parseFiscalYearEndDay("June 30")).toBe(30);
    expect(parseFiscalYearEndDay("06-15")).toBe(15);
    expect(parseFiscalYearEndDay("June")).toBeNull();
  });

  it("derives the start month, ranges and labels", () => {
    expect(fiscalStartMonthFromEnd(6)).toBe(7);
    expect(fiscalStartMonthFromEnd(12)).toBe(1);
    expect(fiscalStartMonthFromEnd(null)).toBe(1);
    expect(fiscalYearOf("2026-12-16", 7)).toBe(2026);
    expect(fiscalYearOf("2026-03-01", 7)).toBe(2025);
    expect(fiscalYearOf("2026-03-01", 1)).toBe(2026);
    expect(fiscalYearRange(2026, 7)).toEqual({ start: "2026-07-01", end: "2027-06-30" });
    expect(fiscalYearRange(2024, 3)).toEqual({ start: "2024-03-01", end: "2025-02-28" });
    expect(fiscalYearRange(2026, 1)).toEqual({ start: "2026-01-01", end: "2026-12-31" });
    expect(fiscalMonthLabels(7)[0]).toBe("Jul");
    expect(fiscalMonthLabels(7)[11]).toBe("Jun");
    expect(fiscalYearLabel(2026, 7)).toBe("2026–27");
    expect(fiscalYearLabel(2026, 1)).toBe("2026");
  });
});
