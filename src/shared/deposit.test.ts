import { describe, expect, it } from "vite-plus/test";
import {
  chosenAmountError,
  depositProgress,
  partialPaymentsAllowed,
  paymentChoices,
  requestedDepositMinor,
} from "./deposit";

describe("requestedDepositMinor", () => {
  it("reads a percent or a flat deposit, never more than the total", () => {
    expect(requestedDepositMinor({ depositPercent: 25 }, 8000)).toEqual({
      percent: 25,
      amountMinor: 2000,
    });
    expect(requestedDepositMinor({ depositAmount: 30 }, 8000).amountMinor).toBe(3000);
    expect(
      requestedDepositMinor({ deposit_amount: { amount: "12.50", code: "USD" } }, 8000).amountMinor,
    ).toBe(1250);
    expect(requestedDepositMinor({}, 8000, { depositPercentage: "10" }).amountMinor).toBe(800);
    expect(requestedDepositMinor({ depositAmount: 500 }, 8000).amountMinor).toBe(8000);
    expect(requestedDepositMinor({}, 8000).amountMinor).toBe(0);
  });
});

describe("depositProgress", () => {
  it("counts payments toward the deposit first", () => {
    expect(depositProgress(0, 0)).toEqual({ dueMinor: 0, status: "none" });
    expect(depositProgress(2000, 0)).toEqual({ dueMinor: 2000, status: "due" });
    expect(depositProgress(2000, 500)).toEqual({ dueMinor: 1500, status: "partial" });
    expect(depositProgress(2000, 2500)).toEqual({ dueMinor: 0, status: "paid" });
  });
});

describe("partialPaymentsAllowed", () => {
  it("prefers the invoice's own setting, then an import's, then the default", () => {
    expect(partialPaymentsAllowed({}, true)).toBe(true);
    expect(partialPaymentsAllowed({}, undefined)).toBe(false);
    expect(partialPaymentsAllowed({ allowPartialPayments: false }, true)).toBe(false);
    expect(partialPaymentsAllowed({ allowPartialPayments: true }, false)).toBe(true);
    expect(partialPaymentsAllowed({}, false, true)).toBe(true);
  });
});

describe("chosenAmountError", () => {
  const choices = (allowPartial: boolean, paidMinor = 0) =>
    paymentChoices({
      outstandingMinor: 8000 - paidMinor,
      paidMinor,
      depositMinor: 2000,
      allowPartial,
    });

  it("allows the balance and the deposit due, and partial amounts only when on", () => {
    expect(chosenAmountError(choices(false), 8000)).toBeNull();
    expect(chosenAmountError(choices(false), 2000)).toBeNull();
    expect(chosenAmountError(choices(false), 1000)).toMatch(/in full/);
    expect(chosenAmountError(choices(false, 500), 1500)).toBeNull();
    expect(chosenAmountError(choices(true), 1000)).toBeNull();
    expect(chosenAmountError(choices(true), 49)).toMatch(/between 0.50 and 80.00/);
    expect(chosenAmountError(choices(true), 8001)).not.toBeNull();
    expect(chosenAmountError(choices(true), 0)).not.toBeNull();
  });
});
