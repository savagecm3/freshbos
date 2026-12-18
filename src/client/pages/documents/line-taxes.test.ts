import { describe, expect, it } from "vite-plus/test";
import { copiedDocumentFields, invoiceDeposit } from "./line-taxes";

describe("copiedDocumentFields", () => {
  it("keeps the deposit for a duplicate: a percent from the editor or a FreshBooks import, else a fixed amount", () => {
    expect(copiedDocumentFields({}, { depositPercent: 25, depositAmount: 50 })).toMatchObject({
      depositPercent: 25,
    });
    expect(copiedDocumentFields({}, { deposit_percentage: "40" })).toMatchObject({
      depositPercent: 40,
    });
    expect(
      copiedDocumentFields({}, { deposit_amount: { amount: "75.00", code: "USD" } }),
    ).toMatchObject({ depositAmount: 75 });
    expect(copiedDocumentFields({}, {})).not.toHaveProperty("depositPercent");
  });
});

describe("invoiceDeposit", () => {
  it("adds the deposit's status from what has been paid", () => {
    expect(invoiceDeposit({}, 200, 0)).toEqual({});
    expect(invoiceDeposit({ depositPercent: 25 }, 200, 0)).toEqual({
      depositPercent: 25,
      depositAmount: 50,
      depositStatus: "due",
    });
    expect(invoiceDeposit({ depositAmount: 50 }, 200, 20).depositStatus).toBe("partial");
    expect(invoiceDeposit({ depositAmount: 50 }, 200, 50).depositStatus).toBe("paid");
  });
});
