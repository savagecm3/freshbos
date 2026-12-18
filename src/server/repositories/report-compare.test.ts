import { describe, expect, it } from "vite-plus/test";
import {
  comparisonPeriod,
  mergeComparisonRows,
  parseCompareMode,
  percentChange,
} from "./report-compare";

describe("comparisonPeriod", () => {
  it("previous year: the same dates a year earlier, month ends stay month ends", () => {
    expect(comparisonPeriod("2026-01-01", "2026-12-31", "previous-year")).toEqual({
      start: "2025-01-01",
      end: "2025-12-31",
    });
    expect(comparisonPeriod("2024-02-01", "2024-02-29", "previous-year")).toEqual({
      start: "2023-02-01",
      end: "2023-02-28",
    });
    expect(comparisonPeriod("2025-02-01", "2025-02-28", "previous-year")).toEqual({
      start: "2024-02-01",
      end: "2024-02-29",
    });
  });

  it("previous period of whole months: the same number of months just before", () => {
    // Q2 -> Q1
    expect(comparisonPeriod("2026-04-01", "2026-06-30", "previous-period")).toEqual({
      start: "2026-01-01",
      end: "2026-03-31",
    });
    // March -> February (28 days)
    expect(comparisonPeriod("2026-03-01", "2026-03-31", "previous-period")).toEqual({
      start: "2026-02-01",
      end: "2026-02-28",
    });
    // A fiscal year across calendar years
    expect(comparisonPeriod("2025-07-01", "2026-06-30", "previous-period")).toEqual({
      start: "2024-07-01",
      end: "2025-06-30",
    });
  });

  it("previous period of other ranges: the same number of days just before", () => {
    expect(comparisonPeriod("2026-03-10", "2026-03-19", "previous-period")).toEqual({
      start: "2026-02-28",
      end: "2026-03-09",
    });
  });
});

describe("percentChange", () => {
  it("is the change as a share of the earlier amount, to one decimal", () => {
    expect(percentChange(150, 100)).toBe("+50%");
    expect(percentChange(50, 100)).toBe("-50%");
    expect(percentChange(100, 100)).toBe("0%");
    expect(percentChange(0.3, 0.9)).toBe("-66.7%");
    expect(percentChange(-50, -100)).toBe("+50%");
    expect(percentChange(10, 0)).toBe("—");
  });
});

describe("parseCompareMode", () => {
  it("accepts both spellings and rejects anything else", () => {
    expect(parseCompareMode("previous-year")).toBe("previous-year");
    expect(parseCompareMode("previousPeriod")).toBe("previous-period");
    expect(parseCompareMode("last-decade")).toBeNull();
    expect(parseCompareMode(undefined)).toBeNull();
  });
});

describe("mergeComparisonRows", () => {
  it("lines up rows by label and shows 0 for a line that is only in one period", () => {
    const cur = [
      { label: "Income", cells: ["", ""], kind: "section" as const },
      { label: "Sales", cells: [10, 100.1], kind: "line" as const, indentLevel: 1 as const },
      { label: "Less Expenses", cells: ["", ""], kind: "section" as const },
      { label: "Office", cells: [5, 20.2], kind: "line" as const, indentLevel: 1 as const },
      { label: "Total Expenses", cells: [5, 20.2], kind: "subtotal" as const },
      { label: "Net Profit (USD)", cells: [5, 79.9], kind: "total" as const },
    ];
    const prev = [
      { label: "Income", cells: ["", ""], kind: "section" as const },
      { label: "Sales", cells: [50], kind: "line" as const, indentLevel: 1 as const },
      { label: "Less Expenses", cells: ["", ""], kind: "section" as const },
      { label: "Advertising", cells: [10.1], kind: "line" as const, indentLevel: 1 as const },
      { label: "Total Expenses", cells: [10.1], kind: "subtotal" as const },
      { label: "Net Profit (USD)", cells: [39.9], kind: "total" as const },
    ];
    const out = mergeComparisonRows(cur, prev);
    expect(out.map((r) => [r.label, ...r.cells])).toEqual([
      ["Income", "", "", "", ""],
      ["Sales", 100.1, 50, 50.1, "+100.2%"],
      ["Less Expenses", "", "", "", ""],
      ["Advertising", 0, 10.1, -10.1, "-100%"],
      ["Office", 20.2, 0, 20.2, "—"],
      ["Total Expenses", 20.2, 10.1, 10.1, "+100%"],
      ["Net Profit (USD)", 79.9, 39.9, 40, "+100.3%"],
    ]);
  });
});
