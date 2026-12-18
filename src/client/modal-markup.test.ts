/**
 * Regression guard for issue #69: invoice modals used bare <h2> titles and an
 * unstyled .modal-actions row, so their content sat flush against the card
 * edges (.modal itself has no padding; spacing comes from the
 * .modal-head / .modal-body / .modal-foot wrappers).
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

function clientSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return clientSources(full);
    return /\.(tsx|css)$/.test(entry.name) ? [full] : [];
  });
}

describe("modal markup", () => {
  const root = path.resolve(__dirname);
  const sources = clientSources(root).map((file) => ({
    file: path.relative(root, file),
    text: readFileSync(file, "utf-8"),
  }));

  it("does not use the legacy .modal-actions row anywhere", () => {
    const hits = sources
      .filter(({ text }) => text.includes("modal-actions"))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });

  it("does not render a bare <h2> as a modal title", () => {
    const hits = sources
      .filter(({ text }) => /className="modal"[^>]*>\s*<h2>/.test(text))
      .map(({ file }) => file);
    expect(hits).toEqual([]);
  });
});
