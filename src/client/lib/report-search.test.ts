import { describe, expect, it } from "vite-plus/test";
import { reportRangeError, validateReportSearch } from "./report-search";

describe("validateReportSearch", () => {
  it("keeps well-formed params", () => {
    expect(validateReportSearch({ preset: "lastYear", method: "cash", currency: "eur" })).toEqual({
      preset: "lastYear",
      method: "cash",
      currency: "EUR",
    });
    expect(validateReportSearch({ start: "2026-03-15", end: "2026-08-20" })).toEqual({
      start: "2026-03-15",
      end: "2026-08-20",
    });
    expect(validateReportSearch({ asOf: "2026-03-25", preset: "2023" })).toEqual({
      asOf: "2026-03-25",
      preset: "2023",
    });
  });

  it("drops garbage, impossible dates and reversed ranges", () => {
    expect(
      validateReportSearch({
        start: "garbage",
        end: "2026-13-45",
        method: "weird",
        currency: "dollars",
        preset: "x",
      }),
    ).toEqual({});
    expect(validateReportSearch({ start: "2026-11-01", end: "2026-03-01" })).toEqual({});
    expect(validateReportSearch({ asOf: "2026-02-30" })).toEqual({});
  });
});

describe("reportRangeError", () => {
  it("explains what is wrong with a custom range", () => {
    expect(reportRangeError("2026-01-01", "2026-12-31")).toBeNull();
    expect(reportRangeError("2026-11-01", "2026-03-01")).toMatch(/start date must be on or before/);
    expect(reportRangeError("", "2026-03-01")).toMatch(/valid start date/);
  });
});
