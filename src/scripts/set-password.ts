/**
 * Set (or reset) a user's password from the command line, e.g. when the owner is locked out and
 * email is not configured. Signs the user out everywhere and activates an invited member.
 *
 *   ADMIN_SEED_TOKEN=... pnpm run auth:set-password --email jane@example.com [--url https://books.example.com]
 *
 * It calls POST /api/admin/set-password on the running Worker (or `vp dev`), which needs the
 * ADMIN_SEED_TOKEN secret to be configured there. The URL defaults to APP_URL, then
 * http://localhost:5173. The new password is read from FRESHBOS_NEW_PASSWORD or prompted for.
 * This script never touches a database file itself and is not part of the Worker bundle.
 */
import { createInterface } from "node:readline/promises";

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const identifier =
    arg(args, "--email") ?? (args[0] && !args[0].startsWith("--") ? args[0] : undefined);
  if (!identifier) {
    console.error(
      "Usage: ADMIN_SEED_TOKEN=... pnpm run auth:set-password --email <email-or-username> [--url <app url>]",
    );
    process.exit(1);
  }
  const token = process.env.ADMIN_SEED_TOKEN?.trim();
  if (!token) {
    console.error(
      "Set ADMIN_SEED_TOKEN to the admin token configured on the server (cf workers secrets / .dev.vars).",
    );
    process.exit(1);
  }
  const base = (arg(args, "--url") ?? process.env.APP_URL ?? "http://localhost:5173").replace(
    /\/$/,
    "",
  );

  let password = process.env.FRESHBOS_NEW_PASSWORD;
  if (!password) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    password = await rl.question(`New password for ${identifier}: `);
    rl.close();
  }

  const res = await fetch(`${base}/api/admin/set-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ identifier, password }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    error?: string;
    email?: string;
  };
  if (!res.ok || !body.ok) {
    const hint =
      res.status === 404 && !body.error?.startsWith("No user")
        ? " (is ADMIN_SEED_TOKEN configured on the server?)"
        : "";
    console.error(`Could not set the password: ${body.error ?? `HTTP ${res.status}`}${hint}`);
    process.exit(1);
  }
  console.log(
    `Password updated for ${body.email || identifier}. All of their sessions were signed out.`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
