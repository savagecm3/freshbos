/**
 * Regression guard for issue #71: the brand blue was written inline (110× in
 * .tsx files) instead of using the theme variables in styles.css :root, so
 * changing --accent didn't re-theme the app. Use var(--accent),
 * var(--accent-hover) and var(--accent-soft) instead of their hex values.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** Hex values of --accent, --accent-hover and --accent-soft. */
const ACCENT_HEX = /#(0075dd|005bb5|e6f2ff)\b/i;

/**
 * Lines where the hex is a stored colour value, not page styling: the default
 * document accent, colour-picker swatches, and help text that shows the format.
 */
const ALLOWED_LINES = [
  /\bDEFAULT_ACCENT\s*=/,
  /^\s*"#[0-9a-f]{6}",(\s*\/\/.*)?$/i, // a swatch in a colour-picker list
  /placeholder="#[0-9a-f]{6}"/i,
  /hex (value|colour)/i,
];

function sources(dir: string, ext: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full, ext);
    return ext.test(entry.name) ? [full] : [];
  });
}

describe("theme colours", () => {
  const root = path.resolve(__dirname);

  it("does not hard-code the accent colours in .tsx files", () => {
    const hits = sources(root, /\.tsx$/).flatMap((file) =>
      readFileSync(file, "utf-8")
        .split("\n")
        .map((line, i) => ({ line, at: `${path.relative(root, file)}:${i + 1}` }))
        .filter(({ line }) => ACCENT_HEX.test(line) && !ALLOWED_LINES.some((r) => r.test(line)))
        .map(({ at, line }) => `${at}: ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });

  it("only defines the accent colours in the styles.css :root block", () => {
    const css = readFileSync(path.join(root, "styles.css"), "utf-8");
    const rootEnd = css.indexOf("\n}", css.indexOf(":root {"));
    const hits = css
      .slice(rootEnd)
      .split("\n")
      .filter((line) => ACCENT_HEX.test(line));
    expect(hits).toEqual([]);
  });
});
