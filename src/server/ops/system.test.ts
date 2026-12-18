import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { REPO_URL } from "../../shared/app-info";
import { compareVersions } from "../../shared/version";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { resetReleaseCache, updateLinks } from "./system";

afterEach(() => resetReleaseCache());

describe("versions", () => {
  it("compares semver", () => {
    expect(compareVersions("0.1.0", "0.0.10")).toBeGreaterThan(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.9.0", "1.10.0")).toBeLessThan(0);
  });
});

describe("update check", () => {
  async function owner(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {
    const t = createTestApp({}, { fetch: fetchImpl });
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    return t;
  }

  it("health reports the running version", async () => {
    const t = createTestApp();
    const res = await t.request("GET", "/api/health");
    expect(res.json).toMatchObject({
      ok: true,
      version: expect.any(String),
      commit: expect.any(String),
    });
    t.close();
  });

  it("tells owners about a newer release, asking GitHub once", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        tag_name: "v999.0.0",
        html_url: `${REPO_URL}/releases/tag/v999.0.0`,
        published_at: "2026-12-17T00:00:00Z",
      }),
    );
    const t = await owner(fetchMock);
    const first = await t.request("GET", "/api/system/update");
    expect(first.json).toMatchObject({ updateAvailable: true, latest: { version: "999.0.0" } });
    await t.request("GET", "/api/system/update");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.github.com/repos${new URL(REPO_URL).pathname}/releases/latest`);
    expect(JSON.stringify(init.headers)).not.toMatch(/example\.com|Acme/);
    t.close();
  });

  it("is quiet when GitHub is unreachable or the release is older", async () => {
    const t = await owner(async () => {
      throw new Error("offline");
    });
    expect((await t.request("GET", "/api/system/update")).json).toMatchObject({
      updateAvailable: false,
      latest: null,
    });
    t.close();
    resetReleaseCache();
    const t2 = await owner(async () => Response.json({ tag_name: "v0.0.1" }));
    expect((await t2.request("GET", "/api/system/update")).json).toMatchObject({
      updateAvailable: false,
    });
    t2.close();
  });
});

describe("update links", () => {
  it("links to the copy's update pull request and workflow, never the upstream repository", () => {
    expect(updateLinks({ FRESHBOS_REPOSITORY: "jane/freshbos" })).toEqual({
      pullRequest:
        "https://github.com/jane/freshbos/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update",
      runWorkflow: "https://github.com/jane/freshbos/actions/workflows/update-freshbos.yml",
    });
    const upstream = new URL(REPO_URL).pathname.slice(1);
    expect(updateLinks({ FRESHBOS_REPOSITORY: upstream })).toBeNull();
    // Only owner/name: never a URL (which could hold a token).
    expect(updateLinks({ FRESHBOS_REPOSITORY: "https://github.com/jane/freshbos" })).toBeNull();
  });
});
