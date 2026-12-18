import { describe, expect, it } from "vite-plus/test";
import { paymentHistoryEntries, refundReasonLabel } from "./payment-history";

describe("paymentHistoryEntries", () => {
  it("keeps the payment at what was charged and lists each refund on its own", () => {
    const entries = paymentHistoryEntries({
      date: "2026-12-17",
      amount: "475.00",
      type: "Credit Card",
      rawJson: {
        original_amount: "522.50",
        refunded_amount: "47.50",
        stripe_refunds: [
          {
            id: "re_1",
            amount: "47.50",
            status: "succeeded",
            reason: "requested_by_customer",
            date: "2026-12-18",
            source: "freshbos",
          },
          // Not refunded (yet): no money went back.
          { id: "re_2", amount: "10.00", status: "pending", reason: null, date: "2026-12-18" },
        ],
      },
    });
    expect(entries).toEqual([
      { kind: "payment", date: "2026-12-17", amount: 522.5, detail: "Credit Card" },
      { kind: "refund", date: "2026-12-18", amount: 47.5, detail: "Requested by customer" },
    ]);
  });

  it("shows a payment without refunds as it is", () => {
    expect(paymentHistoryEntries({ date: "2026-12-01", amount: "100.00", type: "Cash" })).toEqual([
      { kind: "payment", date: "2026-12-01", amount: 100, detail: "Cash" },
    ]);
  });

  it("labels Stripe's refund reasons", () => {
    expect(refundReasonLabel("duplicate")).toBe("Duplicate");
    expect(refundReasonLabel("fraudulent")).toBe("Fraudulent");
    expect(refundReasonLabel(null)).toBeNull();
  });
});
