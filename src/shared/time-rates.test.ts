import { describe, expect, it } from "vite-plus/test";
import { entryHours, normalizeBillingMethod, rateForEntry, timeEntryValue } from "./time-rates";
import type { RateInputs } from "./time-rates";

const all = { serviceRate: 100, taskRate: 80, teamMemberRate: 90, businessRate: 50 };
const hourly = (billingMethod: string | null, rate: number | null = 130) => ({
  billingMethod,
  projectType: "hourly_rate",
  rate,
});

describe("rateForEntry", () => {
  const cases: Array<[string, RateInputs, number, string]> = [
    // [case, inputs, expected rate, expected source]
    [
      "project_rate uses the project rate",
      { project: hourly("project_rate"), ...all },
      130,
      "project",
    ],
    [
      "project_rate without a project rate falls back to the service",
      { project: hourly("project_rate", null), ...all },
      100,
      "service",
    ],
    [
      "project_rate falls back to the team member, then task",
      { project: hourly("project_rate", null), teamMemberRate: 90, taskRate: 80 },
      90,
      "team_member",
    ],
    [
      "service_rate uses the service rate",
      { project: hourly("service_rate"), ...all },
      100,
      "service",
    ],
    [
      "service_rate without a service rate uses the project",
      { project: hourly("service_rate"), teamMemberRate: 90 },
      130,
      "project",
    ],
    [
      "team_member_rate uses the member's billable rate",
      { project: hourly("team_member_rate"), ...all },
      90,
      "team_member",
    ],
    [
      "team_member_rate without a member rate uses the service",
      { project: hourly("team_member_rate"), serviceRate: 100 },
      100,
      "service",
    ],
    [
      "business_rate uses the business default",
      { project: hourly("business_rate"), ...all },
      50,
      "business",
    ],
    [
      "business_rate without a default uses the project",
      { project: hourly("business_rate"), serviceRate: 100 },
      130,
      "project",
    ],
    [
      "an unknown method behaves like project_rate",
      { project: hourly("hourly_rate"), ...all },
      130,
      "project",
    ],
    ["no method behaves like project_rate", { project: hourly(null), ...all }, 130, "project"],
    ["no project: service first", { project: null, ...all }, 100, "service"],
    [
      "no project: then team member",
      { project: null, teamMemberRate: 90, taskRate: 80, businessRate: 50 },
      90,
      "team_member",
    ],
    ["no project: then task", { project: null, taskRate: 80, businessRate: 50 }, 80, "task"],
    ["no project: then the business default", { project: null, businessRate: 50 }, 50, "business"],
    ["nothing set: no rate (never invented)", { project: hourly("project_rate", null) }, 0, "none"],
    [
      "an explicit rate overrides hourly rates",
      { project: hourly("project_rate"), ...all, explicitRate: 99 },
      99,
      "explicit",
    ],
    [
      "a flat-rate project has no hourly value",
      { project: { projectType: "fixed_price", rate: 130 }, ...all },
      0,
      "flat",
    ],
    [
      "an explicit rate doesn't value flat-rate time",
      { project: { projectType: "flat_rate" }, explicitRate: 99 },
      0,
      "flat",
    ],
    [
      "rates given as strings work",
      { project: hourly("service_rate", null), serviceRate: "120.00" },
      120,
      "service",
    ],
    [
      "zero and negative rates are skipped",
      { project: hourly("project_rate", 0), serviceRate: -5, businessRate: 50 },
      50,
      "business",
    ],
  ];
  it.each(cases)("%s", (_name, inputs, rate, source) => {
    expect(rateForEntry(inputs)).toEqual({ rate, source });
  });
});

describe("normalizeBillingMethod", () => {
  it.each([
    ["project_rate", "project_rate"],
    ["service_rate", "service_rate"],
    ["Team Member Rate", "team_member_rate"],
    ["team-member-rate", "team_member_rate"],
    ["business_rate", "business_rate"],
    ["fixed_price", "project_rate"],
    [null, "project_rate"],
  ])("%s -> %s", (input, out) => {
    expect(normalizeBillingMethod(input)).toBe(out);
  });
});

describe("entry value", () => {
  it.each([
    // [seconds, rate, hours, value]
    [3600, 130, 1, 130],
    [5400, 120, 1.5, 180],
    [1200, 120, 0.3333, 40], // 0.3333 × 120 = 39.996
    [28, 120, 0.0078, 0.94], // a 28-second entry is not rounded up to 0.01 h
    [1800, 99.99, 0.5, 50], // 49.995 rounds half up
    [3600, 0, 1, 0],
  ])("%is at %d/h", (seconds, rate, hours, value) => {
    expect(entryHours(seconds)).toBe(hours);
    expect(timeEntryValue(seconds, rate)).toBe(value);
  });
});
