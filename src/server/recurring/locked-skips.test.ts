import { describe, expect, it } from "vite-plus/test";
import {
  addLockedSkip,
  LOCKED_SKIP_EVENT,
  lockedSkipsNotification,
  recordLockedSkips,
} from "./locked-skips";
import type { LockedSkip } from "./locked-skips";

describe("catch-up dates skipped in locked books", () => {
  it("records one event listing every skipped date, grouped by template", () => {
    const skips: LockedSkip[] = [];
    addLockedSkip(
      skips,
      { kind: "recurring_invoice", sourceId: "rp1", label: "Acme Inc." },
      "2027-01-15",
    );
    addLockedSkip(
      skips,
      { kind: "recurring_invoice", sourceId: "rp1", label: "Acme Inc." },
      "2027-02-15",
    );
    addLockedSkip(
      skips,
      { kind: "recurring_expense", sourceId: "re1", label: "Hosting Co" },
      "2027-01-05",
    );
    addLockedSkip(
      skips,
      { kind: "retainer", sourceId: "rt1", label: "Monthly support" },
      "2027-01-01",
    );

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    recordLockedSkips((type, _source, payload) => events.push({ type, payload }), skips);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(LOCKED_SKIP_EVENT);
    expect(events[0].payload.dates).toBe(4);

    const { title, message } = lockedSkipsNotification(events[0].payload);
    expect(title).toBe("4 missed dates were skipped: the books are locked");
    expect(message).toContain('Recurring invoice "Acme Inc.": 2027-01-15, 2027-02-15');
    expect(message).toContain('Recurring expense "Hosting Co": 2027-01-05');
    expect(message).toContain('Retainer "Monthly support": 2027-01-01');
  });

  it("records nothing when nothing was skipped", () => {
    const events: string[] = [];
    recordLockedSkips((type) => events.push(type), []);
    expect(events).toEqual([]);
  });

  it("ignores skips when no one is collecting them", () => {
    expect(() =>
      addLockedSkip(undefined, { kind: "retainer", sourceId: "rt1", label: "x" }, "2027-01-01"),
    ).not.toThrow();
  });
});
