/** Mileage rate math (#135): FreshBooks values trips at the country's official rate. */
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_MILEAGE_RATES,
  mileageAmount,
  periodFor,
  rateIdForCountry,
  resolveMileageSettings,
  validateRatePeriods,
  yearStartFor,
} from "./mileage";

const table = (id: string) => DEFAULT_MILEAGE_RATES.find((r) => r.id === id)!;

describe("built-in rates", () => {
  it("uses the rate in effect on the trip's date", () => {
    expect(periodFor(table("US"), "2026-03-01")?.rate).toBe("0.725");
    expect(periodFor(table("US"), "2026-07-01")?.rate).toBe("0.76");
    expect(periodFor(table("US"), "2025-12-31")?.rate).toBe("0.70");
    expect(periodFor(table("US"), "2020-01-01")).toBeNull();
    expect(periodFor(table("UK"), "2026-04-05")?.rate).toBe("0.45");
    expect(periodFor(table("UK"), "2026-04-06")?.rate).toBe("0.55");
    expect(periodFor(table("CA"), "2026-05-01")).toMatchObject({
      rate: "0.73",
      threshold: 5000,
      rateAfter: "0.67",
    });
  });

  it("are in km for Canada and miles for the UK and US", () => {
    expect(table("CA").unit).toBe("km");
    expect(table("UK").unit).toBe("mi");
    expect(table("US").unit).toBe("mi");
  });

  it("starts the UK year on 6 April", () => {
    expect(yearStartFor("04-06", "2026-04-05")).toBe("2025-04-06");
    expect(yearStartFor("04-06", "2026-04-06")).toBe("2026-04-06");
    expect(yearStartFor("01-01", "2026-12-31")).toBe("2026-01-01");
  });
});

describe("mileageAmount", () => {
  it("multiplies exactly and rounds to the cent once", () => {
    expect(mileageAmount({ rate: "0.725", threshold: null, rateAfter: null }, 33, 0, "mi")).toEqual(
      { amount: "23.93", rate: "0.725", breakdown: "33 mi × 0.725" },
    );
    expect(
      mileageAmount({ rate: "0.73", threshold: 5000, rateAfter: "0.67" }, 120.5, 0, "km").amount,
    ).toBe("87.97");
  });

  it("splits a trip that crosses the yearly threshold", () => {
    const ca = { rate: "0.73", threshold: 5000, rateAfter: "0.67" };
    expect(mileageAmount(ca, 100, 4950, "km")).toEqual({
      amount: "70.00",
      rate: "0.73",
      breakdown: "50 km × 0.73 + 50 km × 0.67",
    });
    expect(mileageAmount(ca, 100, 6000, "km")).toMatchObject({ amount: "67.00", rate: "0.67" });
  });
});

describe("settings", () => {
  it("fills in the built-in tables and keeps valid edits", () => {
    const s = resolveMileageSettings({
      defaultRateId: "CA",
      rates: [{ id: "US", periods: [{ from: "2027-01-01", rate: "0.8" }] }],
    });
    expect(s.defaultRateId).toBe("CA");
    expect(s.rates.find((r) => r.id === "US")?.periods).toEqual([
      { from: "2027-01-01", rate: "0.8", threshold: null, rateAfter: null },
    ]);
    expect(s.rates.find((r) => r.id === "CA")).toEqual(table("CA"));
    // A broken saved table falls back to the built-in one.
    expect(
      resolveMileageSettings({ rates: [{ id: "UK", periods: [{ from: "x" }] }] }).rates.find(
        (r) => r.id === "UK",
      ),
    ).toEqual(table("UK"));
  });

  it("refuses bad periods with a readable reason", () => {
    expect(() => validateRatePeriods([], "IRS")).toThrow(/at least one/);
    expect(() => validateRatePeriods([{ from: "2027-01-01", rate: "abc" }], "IRS")).toThrow(
      /rate must be a number/,
    );
    expect(() =>
      validateRatePeriods([{ from: "2027-01-01", rate: "0.7", threshold: 5000 }], "CRA"),
    ).toThrow(/rate after/);
    expect(() =>
      validateRatePeriods(
        [
          { from: "2027-01-01", rate: "0.7" },
          { from: "2027-01-01", rate: "0.8" },
        ],
        "IRS",
      ),
    ).toThrow(/two periods/);
  });

  it("picks the table for the business's country", () => {
    expect(rateIdForCountry("Canada")).toBe("CA");
    expect(rateIdForCountry("GB")).toBe("UK");
    expect(rateIdForCountry("United States")).toBe("US");
    expect(rateIdForCountry("France")).toBeNull();
  });
});
