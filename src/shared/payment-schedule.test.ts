import { describe, expect, it } from "vite-plus/test";
import { chosenAmountError, paymentChoices } from "./deposit";
import {
  addMonths,
  evenSchedule,
  installmentAmountsMinor,
  invoicePaymentSchedule,
  nextInstallment,
  normalizePaymentSchedule,
  scheduleProgress,
  validatePaymentSchedule,
} from "./payment-schedule";
import type { PaymentSchedule } from "./payment-schedule";

const pct = (...rows: Array<[string, string]>): PaymentSchedule => ({
  mode: "percent",
  installments: rows.map(([dueDate, value]) => ({ dueDate, value })),
});
const amt = (...rows: Array<[string, string]>): PaymentSchedule => ({
  mode: "amount",
  installments: rows.map(([dueDate, value]) => ({ dueDate, value })),
});

describe("validatePaymentSchedule", () => {
  it("takes 2 to 12 installments, dated forward, adding up to the invoice", () => {
    expect(validatePaymentSchedule(pct(["2027-01-01", "50"], ["2027-02-01", "50"]), 10000)).toBe(
      null,
    );
    expect(validatePaymentSchedule(pct(["2027-01-01", "100"]), 10000)).toMatch(/2 to 12/);
    expect(validatePaymentSchedule(evenSchedule(12, "2027-01-01"), 10000)).toBe(null);
    const thirteen = evenSchedule(12, "2027-01-01");
    thirteen.installments.push({ dueDate: "2028-06-01", value: "1" });
    expect(validatePaymentSchedule(thirteen, 10000)).toMatch(/2 to 12/);
    expect(validatePaymentSchedule(pct(["2027-02-01", "50"], ["2027-01-01", "50"]), 1)).toMatch(
      /after installment 1/,
    );
    expect(validatePaymentSchedule(pct(["", "50"], ["2027-01-01", "50"]), 1)).toMatch(/due date/);
    expect(validatePaymentSchedule(pct(["2027-01-01", "60"], ["2027-02-01", "50"]), 1)).toMatch(
      /100%/,
    );
    expect(
      validatePaymentSchedule(
        pct(["2027-01-01", "33.33"], ["2027-02-01", "33.33"], ["2027-03-01", "33.34"]),
        1,
      ),
    ).toBe(null);
    expect(validatePaymentSchedule(amt(["2027-01-01", "40"], ["2027-02-01", "60"]), 10000)).toBe(
      null,
    );
    expect(validatePaymentSchedule(amt(["2027-01-01", "40"], ["2027-02-01", "50"]), 10000)).toMatch(
      /90.00, not the invoice total of 100.00/,
    );
    expect(validatePaymentSchedule(amt(["2027-01-01", "0"], ["2027-02-01", "100"]), 10000)).toMatch(
      /needs an amount/,
    );
  });
});

describe("installmentAmountsMinor", () => {
  it("rounds percents and gives the last installment what's left", () => {
    expect(installmentAmountsMinor(evenSchedule(3, "2027-01-01"), 10000)).toEqual([
      3333, 3333, 3334,
    ]);
    expect(installmentAmountsMinor(pct(["a", "25"], ["b", "75"]), 999)).toEqual([250, 749]);
  });

  it("fits fixed amounts that no longer add up, from the last installment back", () => {
    expect(installmentAmountsMinor(amt(["a", "40"], ["b", "60"]), 12000)).toEqual([4000, 8000]);
    expect(installmentAmountsMinor(amt(["a", "40"], ["b", "60"]), 3000)).toEqual([3000, 0]);
  });
});

describe("scheduleProgress", () => {
  const schedule = amt(["2027-01-01", "40"], ["2027-02-01", "60"]);

  it("pays installments in order and marks late ones overdue", () => {
    const rows = scheduleProgress({
      schedule,
      baseMinor: 10000,
      coveredMinor: 0,
      today: "2027-01-02",
    });
    expect(rows.map((r) => [r.status, r.dueMinor])).toEqual([
      ["overdue", 4000],
      ["due", 6000],
    ]);
    const after = scheduleProgress({
      schedule,
      baseMinor: 10000,
      coveredMinor: 5000,
      today: "2026-12-01",
    });
    expect(after.map((r) => [r.status, r.paidMinor, r.dueMinor])).toEqual([
      ["paid", 4000, 0],
      ["partial", 1000, 5000],
    ]);
    expect(nextInstallment(after)?.position).toBe(2);
    const paid = scheduleProgress({ schedule, baseMinor: 10000, coveredMinor: 10000, today: "x" });
    expect(nextInstallment(paid)).toBe(null);
  });

  it("adds a late fee to the installment that was late, else the last", () => {
    const base = { schedule, baseMinor: 10000, coveredMinor: 0, today: "2026-12-01" };
    expect(
      scheduleProgress({ ...base, lateFeeMinor: 500, lateFeeInstallment: 1 }).map(
        (r) => r.amountMinor,
      ),
    ).toEqual([4500, 6000]);
    expect(scheduleProgress({ ...base, lateFeeMinor: 500 }).map((r) => r.amountMinor)).toEqual([
      4000, 6500,
    ]);
  });
});

describe("reading a schedule", () => {
  it("reads the saved shape, or FreshBooks-style snake case, from raw JSON or a string", () => {
    expect(
      invoicePaymentSchedule({
        paymentSchedule: { mode: "amount", installments: [{ dueDate: "2027-01-01", value: 10 }] },
      }),
    ).toEqual({ mode: "amount", installments: [{ dueDate: "2027-01-01", value: "10" }] });
    expect(
      normalizePaymentSchedule(
        JSON.stringify({ installments: [{ due_date: "2027-01-01", percent: "50" }] }),
      ),
    ).toEqual({ mode: "percent", installments: [{ dueDate: "2027-01-01", value: "50" }] });
    expect(invoicePaymentSchedule({})).toBe(null);
    expect(normalizePaymentSchedule({ installments: [] })).toBe(null);
  });

  it("spaces an even split a month apart, keeping to the month's end", () => {
    expect(evenSchedule(2, "2027-01-31").installments).toEqual([
      { dueDate: "2027-01-31", value: "50" },
      { dueDate: "2027-02-28", value: "50" },
    ]);
    expect(addMonths("2027-11-15", 3)).toBe("2028-02-15");
  });
});

describe("paying an installment", () => {
  it("lets the client pay the next installment, the balance, or (partial payments on) an amount", () => {
    const choices = paymentChoices({
      outstandingMinor: 10000,
      paidMinor: 0,
      depositMinor: 0,
      allowPartial: false,
      installment: { dueMinor: 4000, position: 1, count: 2, dueDate: "2027-01-01" },
    });
    expect(chosenAmountError(choices, 4000)).toBe(null);
    expect(chosenAmountError(choices, 10000)).toBe(null);
    expect(chosenAmountError(choices, 3000)).toMatch(/next installment/);
    expect(chosenAmountError({ ...choices, allowPartial: true }, 3000)).toBe(null);
    expect(
      paymentChoices({
        outstandingMinor: 1000,
        paidMinor: 0,
        depositMinor: 0,
        allowPartial: false,
        installment: { dueMinor: 4000, position: 1, count: 2, dueDate: "2027-01-01" },
      }).installment?.dueMinor,
    ).toBe(1000);
  });
});
