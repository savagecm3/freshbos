/** The running release (package.json version) and build commit, set at build time in vite.config.ts. */
declare const __FRESHBOS_VERSION__: string;
declare const __FRESHBOS_COMMIT__: string;
declare const __FRESHBOS_REPOSITORY__: string;

export const APP_VERSION: string =
  typeof __FRESHBOS_VERSION__ === "string" ? __FRESHBOS_VERSION__ : "0.0.0";
export const APP_COMMIT: string =
  typeof __FRESHBOS_COMMIT__ === "string" ? __FRESHBOS_COMMIT__ : "dev";

/** The GitHub repository ("owner/name") this build came from, when known (vite.config.ts). */
export const APP_REPOSITORY: string =
  typeof __FRESHBOS_REPOSITORY__ === "string" ? __FRESHBOS_REPOSITORY__ : "";

/** Compares "1.2.3" style versions (a leading "v" is ignored). Negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((n) => Number.parseInt(n, 10) || 0);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
