import { describe, expect, it, vi } from "vite-plus/test";
import {
  emptySchedule,
  frequencyLabel,
  refreshNowAndSoon,
  REFRESH_AFTER_SAVE_MS,
  schedulePayload,
} from "./recurring-schedule";

describe("refreshing after a recurring expense is saved", () => {
  it("refreshes now and again shortly after, so the alarm's run shows without a reload", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      refreshNowAndSoon(refresh);
      expect(refresh).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(REFRESH_AFTER_SAVE_MS[0]);
      expect(refresh).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(REFRESH_AFTER_SAVE_MS[1]);
      expect(refresh).toHaveBeenCalledTimes(1 + REFRESH_AFTER_SAVE_MS.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can cancel the refreshes still to come", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const cancel = refreshNowAndSoon(refresh, [1_000, 2_000]);
      vi.advanceTimersByTime(1_000);
      cancel();
      vi.advanceTimersByTime(5_000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("schedule fields", () => {
  it("label FreshBooks frequencies and send what's left of How Many?", () => {
    expect(frequencyLabel("m")).toBe("Monthly");
    expect(frequencyLabel("3m")).toBe("Every 3 months");
    const s = {
      ...emptySchedule("2027-01-01"),
      preset: "custom",
      customCount: "2",
      customUnit: "w" as const,
      howMany: "count" as const,
      count: "3",
    };
    expect(schedulePayload(s, 4)).toEqual({
      frequency: "2w",
      nextDate: "2027-01-01",
      totalOccurrences: 7,
      endDate: null,
    });
  });
});
