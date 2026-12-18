/**
 * The client's own team in the client portal (client-portal-team.ts) and downloading several
 * documents at once (client-portal-download.ts).
 */
import { describe, expect, it } from "vite-plus/test";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { resolveMemberPermissions } from "../services/auth-service";
import type { RoleName } from "../services/auth-service";
import { resetRateLimit } from "../services/auth-store";
import { readStoredZip } from "../services/zip";
import { setup } from "./client-portal-test-setup";

type Setup = Awaited<ReturnType<typeof setup>>;

/** The holder (ap@acme) invites lee@acme; Lee signs in from the invite email. */
async function inviteLee(s: Setup) {
  const holder = await s.signIn("ap@acme.example.com");
  const before = s.sent.length;
  const res = await holder.call("POST", "/api/portal/team", {
    email: " Lee@Acme.example.com ",
    name: "Lee",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  expect(res.json.data).toMatchObject({ name: "Lee", email: "lee@acme.example.com" });
  expect(s.sent.length).toBe(before + 1);
  const mail = s.sent.at(-1)!;
  expect(mail.to).toEqual(["lee@acme.example.com"]);
  expect(mail.subject).toContain("Acme Inc.");
  expect(mail.text).toContain("ap@acme.example.com invited you");
  const [token] = s.tokensIn(mail);
  const lee = s.browser();
  const verify = await lee.call("POST", "/api/portal/verify", { token });
  expect(verify.status, JSON.stringify(verify.json)).toBe(200);
  expect(verify.json).toMatchObject({ authenticated: true, canManageTeam: false });
  return { holder, lee, memberId: res.json.data.id as string, token };
}

describe("client portal team", () => {
  it("an invited team member signs in with their own email and sees only that client's documents", async () => {
    const s = await setup();
    const { lee } = await inviteLee(s);
    const docs = await lee.call("GET", "/api/portal/documents");
    expect(docs.status).toBe(200);
    expect(docs.json.data.client.name).toBe("Acme Inc.");
    expect(docs.json.data.invoices.map((i: any) => i.invoiceNumber).sort()).toEqual([
      "A-001",
      "A-002",
    ]);

    // The invite link is not kept in the email history.
    const logged = s.t.sqlite
      .prepare("SELECT body FROM sent_emails WHERE entity_type = 'client_portal_team_invite'")
      .all() as Array<{ body: string }>;
    expect(logged).toHaveLength(1);
    expect(logged[0].body).not.toMatch(/#token=/);

    // They can ask for a new sign-in link later, like any client address.
    resetRateLimit("portal-link-email:lee@acme.example.com");
    const again = await s.signIn("lee@acme.example.com");
    expect((await again.call("GET", "/api/portal/session")).json.client.email).toBe(
      "lee@acme.example.com",
    );

    // The team list records the sign-in.
    const team = await lee.call("GET", "/api/portal/team");
    expect(team.json.canManage).toBe(false);
    expect(team.json.data[0].lastSignInAt).toBeTruthy();
  });

  it("only the account holder invites and removes; members can't, nor remove the saved card", async () => {
    const s = await setup();
    const { lee, memberId } = await inviteLee(s);
    expect(
      (await lee.call("POST", "/api/portal/team", { email: "kim@acme.example.com" })).status,
    ).toBe(403);
    expect((await lee.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(403);
    expect((await lee.call("DELETE", "/api/portal/saved-card")).status).toBe(403);
    // A contact the business added is an account holder too.
    const sam = await s.signIn("sam@acme.example.com");
    expect((await sam.call("GET", "/api/portal/team")).json.canManage).toBe(true);
  });

  it("refuses addresses that already have access, and bad addresses", async () => {
    const s = await setup();
    const { holder } = await inviteLee(s);
    for (const email of ["lee@acme.example.com", "ap@acme.example.com", "sam@acme.example.com"]) {
      const res = await holder.call("POST", "/api/portal/team", { email });
      expect(res.status, email).toBe(409);
      expect(res.json.code).toBe("already_member");
    }
    expect((await holder.call("POST", "/api/portal/team", { email: "nope" })).status).toBe(400);
  });

  it("removing a member ends their session at once", async () => {
    const s = await setup();
    const { holder, lee, memberId } = await inviteLee(s);
    expect((await holder.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(200);
    expect((await lee.call("GET", "/api/portal/documents")).status).toBe(401);
    expect((await holder.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });

  it("a member of one client never reaches another client's team or documents", async () => {
    const s = await setup();
    const { memberId } = await inviteLee(s);
    const globex = await s.signIn("billing@globex.example.com");
    expect((await globex.call("DELETE", `/api/portal/team/${memberId}`)).status).toBe(404);
    expect((await globex.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });

  it("staff see the client's team, and owners and admins can remove a member", async () => {
    const s = await setup();
    const { lee, memberId } = await inviteLee(s);
    s.t.setCookie(s.staffCookie);
    const list = await s.t.request("GET", "/api/clients/c-acme/portal-team");
    expect(list.status).toBe(200);
    expect(list.json.data.map((m: any) => m.email)).toEqual(["lee@acme.example.com"]);
    const removed = await s.t.request("DELETE", `/api/clients/c-acme/portal-team/${memberId}`);
    expect(removed.status).toBe(200);
    expect((await lee.call("GET", "/api/portal/session")).json.authenticated).toBe(false);

    const allowed = (role: RoleName, method: string) =>
      checkApiEndpointPermission(method, `/api/clients/c-acme/portal-team/${memberId}`, {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("admin", "DELETE")).toBe(true);
    expect(allowed("manager", "DELETE")).toBe(false);
    expect(allowed("employee", "DELETE")).toBe(false);
  });

  it("a failed invite email takes the invite back", async () => {
    const s = await setup();
    const holder = await s.signIn("ap@acme.example.com");
    s.gate.hold = Promise.reject(new Error("mail down"));
    s.gate.hold.catch(() => undefined);
    const res = await holder.call("POST", "/api/portal/team", { email: "kim@acme.example.com" });
    s.gate.hold = null;
    expect(res.status).toBe(502);
    expect((await holder.call("GET", "/api/portal/team")).json.data).toEqual([]);
  });
});

describe("client portal: download several documents", () => {
  it("sends the selected invoices and estimates as one ZIP of PDFs", async () => {
    const s = await setup();
    const b = await s.signIn("ap@acme.example.com");
    const docs = (await b.call("GET", "/api/portal/documents")).json.data;
    const tokens = docs.invoices.map((i: any) => i.token);
    const res = await s.t.app.request("https://books.example.com/api/portal/download", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: b.cookie,
        "CF-Connecting-IP": "10.8.0.1",
      },
      body: JSON.stringify({ invoices: tokens, estimates: [docs.estimates[0].token] }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="Documents-/);
    const entries = readStoredZip(new Uint8Array(await res.arrayBuffer()));
    expect(entries.map((e) => e.name).sort()).toEqual([
      "Estimate-E-A1.pdf",
      "Invoice-A-001.pdf",
      "Invoice-A-002.pdf",
    ]);
    for (const e of entries) expect(new TextDecoder().decode(e.data.subarray(0, 5))).toBe("%PDF-");
  });

  it("refuses another client's documents, drafts, and anyone not signed in", async () => {
    const s = await setup();
    const globex = await s.signIn("billing@globex.example.com");
    const globexToken = (await globex.call("GET", "/api/portal/documents")).json.data.invoices[0]
      .token;
    const b = await s.signIn("ap@acme.example.com");
    const own = (await b.call("GET", "/api/portal/documents")).json.data.invoices[0].token;

    const other = await b.call("POST", "/api/portal/download", { invoices: [own, globexToken] });
    expect(other.status).toBe(404);
    const none = await b.call("POST", "/api/portal/download", { invoices: [] });
    expect(none.status).toBe(400);
    const anon = await s.browser().call("POST", "/api/portal/download", { invoices: [own] });
    expect(anon.status).toBe(401);
  });
});
