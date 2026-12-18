/**
 * Guards against personal data coming back into the repository (issue #33): the original author's,
 * team's and clients' names, emails, business names and FreshBooks account ids, and any email
 * address outside the reserved example domains.
 *
 * The denylist is stored as SHA-256 hashes of lowercase words and two-word phrases, so this file
 * doesn't itself contain the data it guards against. To add a term:
 *   printf '%s' 'term in lowercase' | shasum -a 256
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const DENYLIST = new Set([
  "5e73fe01bf023978a513161c48e2f2648dd419eecaca0a0df884fe4e191983d1",
  "397606612f99a4e93e5a7df70505c9ff5343b3ee5bffda82dfc523d550ec8e72",
  "3839ab0b238f0d5c06329e6b042a613e1ab32f39adda176c6f395464e6cb46c0",
  "4bf2e4f057fed366605ef5c27cd6598cd801609bb1000051a069725170f263c9",
  "cbed367f1eb0b597f5e2fbfd010cdcb2410698283be4118d53d7d271d90b1212",
  "f425f6a0683685f4a4a0d67e5db40db729b802d5ed8c6bd3bdf181583cdf3306",
  "897aecf674d7ff2bbd2c16222074615eec1426bbba716df4f8a030839a220108",
  "08c56c76d5c1f2eef174327e80b0f43935ba0510b44b6165a3f4c2e53ee8f636",
  "5144485eae1e555bf6efadd5f309d98f30ed8df4690dca3fa0dff06219244e2f",
  "5f897de0491b0de4060c58cec1663dd3ce3131ecd3c6f57d9fdfcaf08033db22",
  "e75f38dab00aadaf912e911617ee34b4b784b5c06133e26cb121f2b42208f0cb",
  "67316c0865728122c14599c1f93ad83a63726ce637bc49e7fd1a8ecbc492f62b",
  "df0aa9cb28ada904035783d65edc225aa52dbf98cb348616f5bb46b31784795a",
  "858f862a30b9e6a4b0576d5c8700e844ec74354c0aeb6e2918056973f2576cfb",
  "2ec5bbb1bc364fb6e983d4bd70b88d65b1ae3a221c4583ed6fe4071a65d687d6",
  "682bb2ac6491a63cc64f89e3cd63583d152f5094eea5262070cfc619e2569652",
  "6656e18db0c4b2c166909d36139660e735cc2c60e17131268b1bf0321a26b534",
  "7d663712a2bebbc82217ec6c5e152832e439cc7f1bee3ccae09f98de1652a01b",
]);

/** Email domains allowed in the repository (RFC 2606 examples, plus SimpleFIN's documented bridge host). */
const ALLOWED_EMAIL_DOMAIN = /(^|\.)(example\.(com|org|net)|bridge\.simplefin\.org)$/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const SKIP = [
  /^pnpm-lock\.yaml$/,
  /\.(png|jpe?g|gif|mp4|webm|ico|webp|pdf|woff2?|ttf|otf|sqlite)$/i,
];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function trackedFiles(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf-8" })
    .split("\0")
    .filter((f) => f && !SKIP.some((re) => re.test(f)));
}

describe("no personal data in tracked files", () => {
  const root = path.resolve(__dirname, "../..");
  let files: string[] = [];
  try {
    files = trackedFiles(root);
  } catch {
    files = []; // not a git checkout (e.g. a source tarball): nothing to scan
  }

  it.skipIf(files.length === 0)(
    "contains no denylisted names, businesses or account ids",
    () => {
      const hits: string[] = [];
      for (const file of files) {
        let text: string;
        try {
          text = readFileSync(path.join(root, file), "utf-8");
        } catch {
          continue; // deleted in the working tree
        }
        // The project's own repository URL (Feedback link, clone instructions) is public and allowed.
        text = text.replaceAll(
          /github\.com\/[A-Za-z0-9-]+\/freshbos\b/gi,
          "github.com/OWNER/freshbos",
        );
        const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
        for (let i = 0; i < words.length; i++) {
          if (
            DENYLIST.has(sha(words[i])) ||
            (i + 1 < words.length && DENYLIST.has(sha(`${words[i]} ${words[i + 1]}`)))
          ) {
            const line = text.slice(0, text.toLowerCase().indexOf(words[i])).split("\n").length;
            hits.push(`${file}:${line}`);
            break;
          }
        }
      }
      expect(
        hits,
        "Personal data found. Replace it with neutral placeholders (Acme Inc., jane@example.com).",
      ).toEqual([]);
      // Hashes every word of every tracked file: it can take over 5s on a slower machine under load.
    },
    60_000,
  );

  it.skipIf(files.length === 0)("only uses example email addresses", () => {
    const hits: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(path.join(root, file), "utf-8");
      } catch {
        continue;
      }
      for (const m of text.matchAll(EMAIL_RE)) {
        if (!ALLOWED_EMAIL_DOMAIN.test(m[1])) hits.push(`${file}: ${m[0]}`);
      }
    }
    expect(hits, "Use addresses at example.com / example.org.").toEqual([]);
  });
});
