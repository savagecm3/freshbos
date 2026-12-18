import { describe, expect, it } from "vite-plus/test";
import {
  clockString,
  entryStartMinutes,
  parseClockTime,
  startEndToEntry,
  timeEntryFormat,
  timeInvoiceFormat,
} from "./time-entry-times";

describe("parseClockTime", () => {
  it("reads 24-hour and AM/PM times", () => {
    expect(parseClockTime("09:30")).toBe(570);
    expect(parseClockTime("9:30")).toBe(570);
    expect(parseClockTime("930")).toBe(570);
    expect(parseClockTime("13:05")).toBe(785);
    expect(parseClockTime("9")).toBe(540);
    expect(parseClockTime("9am")).toBe(540);
    expect(parseClockTime("5:30 PM")).toBe(1050);
    expect(parseClockTime("12 AM")).toBe(0);
    expect(parseClockTime("12:15 p.m.")).toBe(735);
  });
  it("rejects anything else", () => {
    for (const v of ["", "25:00", "9:75", "13pm", "noon", null, undefined])
      expect(parseClockTime(v)).toBeNull();
  });
});

describe("startEndToEntry", () => {
  it("gives a local start and the seconds between", () => {
    expect(startEndToEntry("2026-03-02", "9:15", "11:45")).toEqual({
      startedAt: "2026-03-02T09:15:00",
      duration: 9000,
    });
  });
  it("needs an end after the start", () => {
    expect(startEndToEntry("2026-03-02", "10:00", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("2026-03-02", "", "10:00")).toHaveProperty("error");
    expect(startEndToEntry("March 2", "9:00", "10:00")).toHaveProperty("error");
  });
});

describe("entryStartMinutes", () => {
  it("reads a local start as is, and converts a UTC timer start to the business timezone", () => {
    expect(entryStartMinutes("2026-03-02T09:15:00")).toBe(555);
    expect(entryStartMinutes("2026-03-02T14:15:00Z", "America/New_York")).toBe(555);
    expect(entryStartMinutes("2026-03-02")).toBeNull();
  });
  it("clockString wraps past midnight", () => {
    expect(clockString(555)).toBe("09:15");
    expect(clockString(1440 + 30)).toBe("00:30");
  });
});

it("formats default safely", () => {
  expect(timeEntryFormat("startEnd")).toBe("startEnd");
  expect(timeEntryFormat("x")).toBe("duration");
  expect(timeInvoiceFormat(undefined)).toBe("detailed");
  expect(timeInvoiceFormat("grouped")).toBe("grouped");
  expect(timeInvoiceFormat("summary")).toBeNull();
});
