import { describe, expect, it } from "vite-plus/test";
import { dayAfter, lockedSettingsText } from "./locked-settings-note";

describe("locked settings note (#170)", () => {
  it("says changes apply from the day after the lock date", () => {
    expect(lockedSettingsText("2026-11-30", (d) => d)).toBe(
      "Changes apply from 2026-12-01. Locked periods keep the settings they were closed with.",
    );
  });
  it("crosses month and year ends", () => {
    expect(dayAfter("2026-12-31")).toBe("2027-01-01");
    expect(dayAfter("2028-02-28")).toBe("2028-02-29");
  });
  it("shows nothing when the books aren't locked", () => {
    expect(lockedSettingsText("")).toBeNull();
    expect(lockedSettingsText(null)).toBeNull();
    expect(lockedSettingsText("not a date")).toBeNull();
  });
});
