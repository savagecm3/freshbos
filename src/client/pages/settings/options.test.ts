import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_ACCENT, isValidHex } from "./options";

describe("Brand accent colour", () => {
  it("defaults to a hex colour the form accepts and PDFs can draw (not a CSS variable)", () => {
    expect(isValidHex(DEFAULT_ACCENT)).toBe(true);
  });
});
