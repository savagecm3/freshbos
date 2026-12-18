import { describe, expect, it } from "vite-plus/test";
import { csvCell, parseCsv, toCsv } from "./csv";

describe("csvCell", () => {
  it("neutralises spreadsheet formulas", () => {
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell("+1+1")).toBe("'+1+1");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("\tx")).toBe("'\tx");
  });
  it("keeps plain numbers", () => {
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell("+1,000.00")).toBe('"+1,000.00"');
  });
  it("quotes CR, LF, commas and quotes", () => {
    expect(csvCell("a\rb")).toBe('"a\rb"');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    expect(csvCell("a,b")).toBe('"a,b"');
  });
});

describe("toCsv", () => {
  it("writes only headers when there are no rows", () => {
    expect(toCsv([], ["name", "amount"])).toBe("name,amount");
    expect(toCsv([])).toBe("");
  });
});

describe("parseCsv", () => {
  it("strips a UTF-8 BOM from the first header", () => {
    expect(parseCsv("﻿name,amount\nAcme,10")).toEqual([{ name: "Acme", amount: "10" }]);
  });
  it("rejects oversized input", () => {
    expect(() => parseCsv("a,b\n1,2", { maxChars: 3 })).toThrow(/too large/);
  });
  it("round-trips exported text", () => {
    const rows = [{ name: "Acme, Inc.", note: "line1\nline2" }];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});
