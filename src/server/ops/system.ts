import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_COMMIT, APP_REPOSITORY, APP_VERSION, compareVersions } from "../../shared/version";
import { defineOp, OpError } from "./types";

/** GET /api/health. Never returns secrets, paths or counts. */
export const health = defineOp({
  access: "public",
  run: () => ({
    ok: true as const,
    runtime: "worker" as const,
    version: APP_VERSION,
    commit: APP_COMMIT,
  }),
});

type LatestRelease = {
  version: string;
  url: string;
  publishedAt: string | null;
  name: string | null;
};
let releaseCache: { at: number; release: LatestRelease | null } | null = null;
const RELEASE_TTL_MS = 12 * 60 * 60 * 1000;

/** The newest published Freshbos release on GitHub (cached 12h; null when unreachable). */
async function latestRelease(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<LatestRelease | null> {
  if (releaseCache && Date.now() - releaseCache.at < RELEASE_TTL_MS) return releaseCache.release;
  let release: LatestRelease | null = null;
  try {
    const repo = new URL(REPO_URL).pathname.replaceAll(/^\/|\/$/g, "");
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      // Only the app name: no install, business or user details leave the Worker.
      headers: { Accept: "application/vnd.github+json", "User-Agent": APP_NAME },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        tag_name?: string;
        html_url?: string;
        published_at?: string;
        name?: string;
      };
      if (json.tag_name) {
        release = {
          version: json.tag_name.replace(/^v/i, ""),
          url: json.html_url ?? `${REPO_URL}/releases`,
          publishedAt: json.published_at ?? null,
          name: json.name ?? null,
        };
      }
    }
  } catch {
    release = null;
  }
  releaseCache = { at: Date.now(), release };
  return release;
}

/** Test hook: forget the cached release. */
export function resetReleaseCache() {
  releaseCache = null;
}

const REPOSITORY_NAME = /^[\w.-]+\/[\w.-]+$/;

/**
 * Links straight to this copy's Update Freshbos pull request and workflow, when the repository is
 * known: the FRESHBOS_REPOSITORY variable ("owner/name"), else the repository the build came from.
 * No GitHub token: the pull request link is the list of open pull requests from the update branch
 * (the one the Action opens), and the workflow page has the "Run workflow" button.
 */
export function updateLinks(
  vars: Record<string, unknown> | undefined,
): { pullRequest: string; runWorkflow: string } | null {
  const configured = String(vars?.FRESHBOS_REPOSITORY ?? "").trim();
  const repo = REPOSITORY_NAME.test(configured) ? configured : APP_REPOSITORY;
  const upstream = new URL(REPO_URL).pathname.replaceAll(/^\/|\/$/g, "");
  if (!REPOSITORY_NAME.test(repo) || repo.toLowerCase() === upstream.toLowerCase()) return null;
  const base = `https://github.com/${repo}`;
  return {
    pullRequest: `${base}/pulls?q=${encodeURIComponent("is:pr is:open head:freshbos-update")}`,
    runWorkflow: `${base}/actions/workflows/update-freshbos.yml`,
  };
}

/**
 * GET /api/system/update: is a newer release out? Owners and admins only (they're the ones who can
 * update). The Worker asks GitHub, not the browser, at most every 12 hours. UPDATE_CHECK=off turns it off.
 */
export const updateCheck = defineOp({
  access: "session",
  run: async (ctx) => {
    const current = { version: APP_VERSION, commit: APP_COMMIT };
    const role = ctx.session?.member.role;
    const off = String(ctx.env.vars?.UPDATE_CHECK ?? "").toLowerCase() === "off";
    if (off || (role !== "owner" && role !== "admin"))
      return { current, latest: null, updateAvailable: false };
    const latest = await latestRelease(ctx.services.fetch ?? fetch);
    return {
      current,
      latest,
      updateAvailable: Boolean(latest && compareVersions(latest.version, APP_VERSION) > 0),
      howToUpdateUrl: `${REPO_URL}/blob/main/docs/updating.md`,
      updateLinks: updateLinks(ctx.env.vars),
    };
  },
});

/**
 * Unknown /api paths (src/routes/api/$.ts). Runs the session and RBAC checks first, so a caller
 * without a session gets 401 as on every other private path, and a signed-in one gets 404.
 */
export const notFound = defineOp({
  access: "session",
  run: () => {
    throw new OpError(404, "Not found");
  },
});
