import { describe, expect, it } from "vite-plus/test";
import { agingRangeFor, validateInvoiceListSearch } from "./invoice-search";

describe("validateInvoiceListSearch", () => {
  it("keeps well-formed filters", () => {
    expect(
      validateInvoiceListSearch({
        bucket: "overdue",
        currency: "eur",
        status: "Partially Paid",
        client: "c1",
        from: "2026-01-01",
        to: "2026-03-31",
      }),
    ).toEqual({
      bucket: "overdue",
      currency: "EUR",
      status: "partially paid",
      client: "c1",
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(validateInvoiceListSearch({ aging: "91+" })).toEqual({ aging: "91+" });
  });

  it("drops unknown or malformed values", () => {
    expect(
      validateInvoiceListSearch({
        bucket: "all",
        aging: "7",
        currency: "dollars",
        from: "yesterday",
        to: 5,
        client: "",
        extra: "x",
      }),
    ).toEqual({});
  });
});

describe("agingRangeFor", () => {
  it("maps days overdue to the dashboard's ranges", () => {
    expect(agingRangeFor(0)).toBeNull();
    expect(agingRangeFor(1)).toBe("1-30");
    expect(agingRangeFor(30)).toBe("1-30");
    expect(agingRangeFor(31)).toBe("31-60");
    expect(agingRangeFor(90)).toBe("61-90");
    expect(agingRangeFor(400)).toBe("91+");
  });
});
