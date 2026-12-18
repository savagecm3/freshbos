import { describe, expect, it } from "vite-plus/test";
import { memberDisplayName, timeEntryRights } from "./shared";

describe("memberDisplayName", () => {
  const me = { id: "user-me", name: "Carl Contractor" };

  it("uses the team list when it has the member", () => {
    const names = new Map([["user-owner", "Alex Rivera"]]);
    expect(memberDisplayName(names, me, "user-owner")).toBe("Alex Rivera");
  });

  it("shows your own name on your records and on records with no owner", () => {
    expect(memberDisplayName(new Map(), me, "user-me")).toBe("Carl Contractor");
    expect(memberDisplayName(new Map(), me, null)).toBe("Carl Contractor");
    expect(memberDisplayName(new Map(), { id: "", name: "" }, "")).toBe("—");
  });

  it("uses the name the server sent with the record", () => {
    expect(memberDisplayName(new Map(), me, "user-owner", "Alex Rivera")).toBe("Alex Rivera");
    expect(memberDisplayName(new Map([["user-owner", "Alex R."]]), me, "user-owner", "x")).toBe(
      "Alex R.",
    );
  });

  it("never puts your name on someone else's record when the team list isn't readable", () => {
    // A contractor managing a project sees the owner's time but can't read Team Members.
    expect(memberDisplayName(new Map(), me, "user-owner")).toBe("Team member");
  });
});

describe("timeEntryRights", () => {
  const roleCan = (allowed: string[]) => (method: string) => allowed.includes(method);

  it("offers delete only to roles that may delete records", () => {
    // A contractor or employee: edits time, can't delete records.
    expect(timeEntryRights(roleCan(["PUT"]), false)).toEqual({ canEdit: true, canDelete: false });
    expect(timeEntryRights(roleCan(["PUT", "DELETE"]), false)).toEqual({
      canEdit: true,
      canDelete: true,
    });
  });

  it("offers nothing on time that's on an invoice", () => {
    expect(timeEntryRights(roleCan(["PUT", "DELETE"]), true)).toEqual({
      canEdit: false,
      canDelete: false,
    });
  });
});
