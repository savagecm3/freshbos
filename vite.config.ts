/// <reference types="vite-plus" />
import cloudflareLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { routeConfig } from "./src/routes/route-config";

/**
 * One config for everything: `vp dev` runs the real Worker (API + Durable Object) in workerd
 * through the Cloudflare plugin (configured by cloudflare.config.ts), and `vp build` produces the
 * Worker plus the client assets that `cf deploy` uploads. See docs/api-architecture.md.
 */
/** The release version (package.json) and the commit this build came from, shown in the app and /api/health. */
const APP_VERSION = (
  JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8")) as {
    version: string;
  }
).version;
function buildCommit(): string {
  // Workers Builds and GitHub Actions say which commit they build; locally, ask git.
  const fromCi = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  if (fromCi) return fromCi.slice(0, 7);
  try {
    return (
      execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim() || "dev"
    );
  } catch {
    return "dev";
  }
}

/**
 * The GitHub repository this copy is built from ("owner/name"), so the update banner can link to
 * its Update Freshbos pull request. Only the owner and name: a remote URL can hold a token.
 */
function buildRepository(): string {
  const fromActions = process.env.GITHUB_REPOSITORY;
  if (fromActions && /^[\w.-]+\/[\w.-]+$/.test(fromActions)) return fromActions;
  try {
    const remote = execSync("git remote get-url origin", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
    const match = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote);
    return match ? `${match[1]}/${match[2]}` : "";
  } catch {
    return "";
  }
}

export default defineConfig(({ mode }) => ({
  define: {
    __FRESHBOS_VERSION__: JSON.stringify(APP_VERSION),
    __FRESHBOS_COMMIT__: JSON.stringify(buildCommit()),
    __FRESHBOS_REPOSITORY__: JSON.stringify(buildRepository()),
  },
  // Agent worktrees (.claude/worktrees) hold whole copies of the repo: watching them makes the dev
  // server reload whenever an agent edits its copy.
  // Only this project's own .claude folder: a dev server running inside a worktree (whose path
  // contains .claude/worktrees/...) must still watch its own files.
  server: { watch: { ignored: [`${fileURLToPath(new URL("./.claude", import.meta.url))}/**`] } },
  staged: {
    "*": "vp check --fix",
  },
  fmt: { ignorePatterns: ["pnpm-lock.yaml", "src/routeTree.gen.ts"] },
  lint: {
    extends: [cloudflareLint],
    env: cloudflareLint.env,
    ignorePatterns: [...cloudflareLint.ignorePatterns, "src/routeTree.gen.ts"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      // Correctness rules oxlint ran by default before; the preset turns that category off.
      "no-caller": "error",
      "no-iterator": "error",
      "no-unassigned-vars": "error",
      "oxc/bad-array-method-on-arguments": "error",
      "oxc/bad-match-all-arg": "error",
      "oxc/erasing-op": "error",
      "oxc/only-used-in-recursion": "error",
      "typescript/no-implied-eval": "error",
      "typescript/no-meaningless-void-operator": "error",
      "typescript/no-this-alias": "error",
      "typescript/no-useless-default-assignment": "error",
      "typescript/no-useless-empty-export": "error",
      "unicorn/no-await-in-promise-methods": "error",
      "unicorn/no-empty-file": "error",
      "unicorn/no-single-promise-in-promise-methods": "error",
      "unicorn/no-thenable": "error",
      "unicorn/no-unnecessary-await": "error",
      "unicorn/no-useless-length-check": "error",
      "unicorn/text-encoding-identifier-case": ["error", { withDash: true }],
      // Temporarily off while adopting @cloudflare/oxlint-config.
      // Off again: code added on main since these were turned on has cases --fix can't clear.
      "preserve-caught-error": "off",
      "typescript/array-type": "off",
      "unicorn/catch-error-name": "off",
      "unicorn/numeric-separators-style": "off",
      "@nkzw/no-instanceof": "off",
      curly: "off",
      eqeqeq: "off",
      "import/no-namespace": "off",
      "no-console": "off",
      "no-control-regex": "off",
      "no-promise-executor-return": "off",
      "no-unused-vars": "off",
      "no-useless-assignment": "off",
      "no-useless-escape": "off",
      "quality/no-array-filter-map": "off",
      "quality/no-chained-type-assertions": "off",
      "quality/no-conditional-empty-object-spread": "off",
      "quality/no-unknown-returns": "off",
      "quality/no-unsafe-dictionary-type": "off",
      "react/button-has-type": "off",
      "react/exhaustive-deps": "off",
      "react/immutability": "off",
      "react/no-unescaped-entities": "off",
      "react/preserve-manual-memoization": "off",
      "react/purity": "off",
      "react/set-state-in-effect": "off",
      "typescript/await-thenable": "off",
      "typescript/consistent-type-imports": "off",
      "typescript/no-empty-object-type": "off",
      "typescript/no-explicit-any": "off",
      "typescript/no-misused-promises": "off",
      "typescript/no-non-null-assertion": "off",
      "typescript/no-unnecessary-type-assertion": "off",
      "typescript/no-unsafe-argument": "off",
      "typescript/no-unsafe-assignment": "off",
      "typescript/no-unsafe-call": "off",
      "typescript/no-unsafe-member-access": "off",
      "typescript/no-unsafe-return": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "typescript/triple-slash-reference": "off",
      "typescript/unbound-method": "off",
      "typescript/use-unknown-in-catch-callback-variable": "off",
      "unicorn/consistent-function-scoping": "off",
      "unicorn/no-invalid-fetch-options": "off",
      "unicorn/prefer-array-some": "off",
      "unicorn/prefer-at": "off",
      "unicorn/prefer-dom-node-append": "off",
      "unicorn/prefer-set-has": "off",
      "unicorn/prefer-single-call": "off",
      "unicorn/prefer-structured-clone": "off",
    },
    overrides: [
      {
        // Temporarily off while adopting @cloudflare/oxlint-config.
        files: ["**/*.{ts,tsx,mts,cts}"],
        rules: { "typescript/no-floating-promises": "off", "typescript/only-throw-error": "off" },
      },
    ],
    // Temporarily relaxed until react/exhaustive-deps is back on.
    options: { typeAware: true, typeCheck: true, reportUnusedDisableDirectives: "off" },
  },
  // Vitest runs plain unit tests in Node; it must not start workerd or generate routes.
  plugins:
    mode === "test"
      ? [react()]
      : [
          cloudflare({
            viteEnvironment: { name: "ssr" },
            // Workers AI has no local simulator: with remote bindings on, `cf dev` needs a Cloudflare
            // login. Off by default so dev and CI work without one; set FRESHBOS_REMOTE_BINDINGS=1 (and
            // run `pnpm exec cf auth login`) to try AI categorization against real Workers AI locally.
            remoteBindings: process.env.FRESHBOS_REMOTE_BINDINGS === "1",
            // Several dev servers at once (tests, worktrees) would fight over the default debugger port
            // 9229: FRESHBOS_INSPECTOR_PORT=<port> moves it, FRESHBOS_INSPECTOR_PORT=off turns it off.
            ...(process.env.FRESHBOS_INSPECTOR_PORT
              ? {
                  inspectorPort:
                    process.env.FRESHBOS_INSPECTOR_PORT === "off"
                      ? (false as const)
                      : Number(process.env.FRESHBOS_INSPECTOR_PORT),
                }
              : {}),
            // Local Durable Object/R2 data lives in .cloudflare/state. Set FRESHBOS_PERSIST_DIR to use a
            // throwaway directory instead (the smoke test does).
            ...(process.env.FRESHBOS_PERSIST_DIR
              ? { persistState: { path: process.env.FRESHBOS_PERSIST_DIR } }
              : {}),
          }),
          tanstackStart({
            srcDirectory: "src",
            router: {
              // The UI route list is declared in code (src/routes/route-config.ts) so route ids
              // stay equal to their URL paths; API routes are plain files under src/routes/api.
              virtualRouteConfig: routeConfig,
              routesDirectory: "routes",
              generatedRouteTree: "routeTree.gen.ts",
              quoteStyle: "double",
            },
          }),
          react(),
        ],
  // `cf deploy` uploads the Worker source maps that are in the build output (Wrangler's
  // `upload_source_maps`), so stack traces in Workers Logs point at the original source.
  ...(mode === "test" ? {} : { environments: { ssr: { build: { sourcemap: true } } } }),
  test: {
    // Unit tests only. They must not need a running server, network access or
    // an existing database: use in-memory SQLite and neutral fixtures.
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    exclude: ["node_modules", "dist", "data", ".cloudflare", ".wrangler"],
    environment: "node",
    env: {
      // Make sure a developer's local .env never points tests at a real database.
      DATABASE_URL: ":memory:",
    },
  },
}));
