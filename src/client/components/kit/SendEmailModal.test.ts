import { describe, expect, it } from "vite-plus/test";
import { clientEmailContacts, hasAddress, toggleAddress } from "./SendEmailModal";

describe("choosing the client's contacts for To and Cc", () => {
  it("lists the primary contact first, then the others, once each", () => {
    expect(
      clientEmailContacts({
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@example.com",
        contacts: [
          { firstName: "Sam", email: "sam@example.com", isPrimary: false },
          { firstName: "Jane", lastName: "Doe", email: "JANE@example.com", isPrimary: true },
          { firstName: "No", email: "" },
        ],
      }),
    ).toEqual([
      { name: "Jane Doe", email: "jane@example.com" },
      { name: "Sam", email: "sam@example.com" },
    ]);
    expect(clientEmailContacts(null)).toEqual([]);
  });

  it("adds and removes an address in a comma-separated list", () => {
    expect(toggleAddress("jane@example.com", "sam@example.com", true)).toBe(
      "jane@example.com, sam@example.com",
    );
    expect(toggleAddress("jane@example.com, SAM@example.com", "sam@example.com", false)).toBe(
      "jane@example.com",
    );
    expect(hasAddress("a@example.com; b@example.com", "B@example.com")).toBe(true);
  });
});
