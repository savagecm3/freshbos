import { describe, expect, it } from "vite-plus/test";
import {
  compoundTaxLookup,
  computeDocumentMath,
  documentLineBasesMinor,
  lineCompounding,
  taxesOnAmountMinor,
} from "./document-math";

describe("documentLineBasesMinor", () => {
  it("gives each line the base the document charged its tax on (#173)", () => {
    // Two $10.05 lines, 10% off: the document spreads the $2.01 discount as 100 + 101 cents.
    const doc = computeDocumentMath(
      [
        { qty: 1, unitCost: 10.05, taxRate1: 5 },
        { qty: 1, unitCost: 10.05, taxRate1: 5 },
      ],
      { discountPercent: 10 },
    );
    const preTax = doc.totalMinor - doc.taxMinor;
    const bases = documentLineBasesMinor(
      doc.lineMinor.map((amountMinor) => ({ amountMinor })),
      preTax,
    );
    expect(bases).toEqual(doc.lineBaseMinor);
    expect(bases.reduce((a, b) => a + b, 0)).toBe(1809);
  });

  it("leaves a line that isn't discountable (a late fee) at its amount", () => {
    const doc = computeDocumentMath(
      [
        { qty: 1, unitCost: 10.05 },
        { qty: 1, unitCost: 10.05 },
        { qty: 1, unitCost: 3.33, discountable: false },
      ],
      { discountPercent: 10 },
    );
    const bases = documentLineBasesMinor(
      [{ amountMinor: 1005 }, { amountMinor: 1005 }, { amountMinor: 333, discountable: false }],
      doc.totalMinor - doc.taxMinor,
    );
    expect(bases).toEqual(doc.lineBaseMinor);
    expect(bases[2]).toBe(333);
  });

  it("keeps the line amounts when the pre-tax amount isn't the lines less a discount", () => {
    expect(documentLineBasesMinor([{ amountMinor: 500 }, { amountMinor: 500 }], 1000)).toEqual([
      500, 500,
    ]);
    expect(documentLineBasesMinor([{ amountMinor: 500 }, { amountMinor: 500 }], 1001)).toEqual([
      500, 500,
    ]);
  });
});

describe("compound taxes", () => {
  const isCompound = compoundTaxLookup([
    { name: "GST", compound: false },
    { name: " PST ", compound: 1 },
    { name: "QST", compound: true },
  ]);

  it("looks up the Compound setting by name, ignoring case and spaces", () => {
    expect([isCompound("pst"), isCompound("GST"), isCompound("Other")]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("compounds only a compound tax beside a primary tax, moving it second", () => {
    expect(lineCompounding({ taxName1: "GST", taxName2: "PST" }, isCompound)).toEqual({
      swap: false,
      compounded: true,
    });
    expect(lineCompounding({ taxName1: "PST", taxName2: "GST" }, isCompound)).toEqual({
      swap: true,
      compounded: true,
    });
    for (const [a, b] of [
      ["PST", null],
      ["PST", "QST"],
      ["GST", "Other"],
    ])
      expect(lineCompounding({ taxName1: a, taxName2: b }, isCompound).compounded).toBe(false);
  });

  it("works out an expense's taxes on top of its amount", () => {
    const taxes = [
      { name: "GST", percent: "5" },
      { name: "PST", percent: "7" },
    ];
    expect(taxesOnAmountMinor(100000, taxes, isCompound)).toEqual([5000, 7350]);
    expect(taxesOnAmountMinor(100000, [...taxes].reverse(), isCompound)).toEqual([7350, 5000]);
    expect(taxesOnAmountMinor(100000, taxes)).toEqual([5000, 7000]);
  });
});
