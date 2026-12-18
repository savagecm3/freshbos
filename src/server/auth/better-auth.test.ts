/**
 * Better Auth running on the Durable Object's database layer: the Drizzle adapter over the same
 * SQLite handle the ops use, driven through the serialised request path the Worker route uses.
 */
import { describe, expect, it } from "vite-plus/test";
import { createTestApp } from "../test-utils";
import { hashPassword } from "../security/passwords";
import { authFor, handleAuthRequest } from "./handler";
import type { SerializedRequest } from "./handler";

const ORIGIN = "https://books.example.com";

function req(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): SerializedRequest {
  return {
    method,
    url: `${ORIGIN}/api/auth${path}`,
    headers: Object.entries({
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      origin: ORIGIN,
      ...headers,
    }),
    body: body !== undefined ? JSON.stringify(body) : null,
  };
}

describe("Better Auth in the Durable Object", () => {
  it("signs up, signs in and reads the session through the Drizzle adapter", async () => {
    const t = createTestApp();
    try {
      // Team members are created by Freshbos (setup, invites), not by public sign-up.
      const closed = await handleAuthRequest(
        t.services,
        req("POST", "/sign-up/email", {
          name: "Mallory",
          email: "mallory@example.com",
          password: "correct-horse-battery",
        }),
      );
      expect(closed.status).not.toBe(200);

      const ctx = await authFor(t.services, ORIGIN).$context;
      const user = await ctx.internalAdapter.createUser(
        {
          name: "Jane Doe",
          email: "jane@example.com",
          emailVerified: true,
        },
        { method: "admin" },
      );
      await ctx.internalAdapter.linkAccount({
        userId: user.id,
        providerId: "credential",
        accountId: user.id,
        password: hashPassword("correct-horse-battery"),
      });

      const signIn = await handleAuthRequest(
        t.services,
        req("POST", "/sign-in/email", {
          email: "jane@example.com",
          password: "correct-horse-battery",
        }),
      );
      expect(signIn.status, signIn.body).toBe(200);
      const cookie = signIn.headers
        .filter(([k]) => k === "set-cookie")
        .map(([, v]) => v.split(";")[0])
        .join("; ");
      expect(cookie).toContain("freshbos_session=");

      const session = await handleAuthRequest(
        t.services,
        req("GET", "/get-session", undefined, { cookie }),
      );
      expect(session.status).toBe(200);
      expect(JSON.parse(session.body).user.email).toBe("jane@example.com");

      // Password stored with our scrypt format, in our tables.
      const row = t.sqlite.prepare("SELECT password FROM auth_account").get() as {
        password: string;
      };
      expect(row.password).toMatch(/^scrypt/);

      const wrong = await handleAuthRequest(
        t.services,
        req("POST", "/sign-in/email", { email: "jane@example.com", password: "nope-nope-nope" }),
      );
      expect(wrong.status).toBe(401);

      const meta = await handleAuthRequest(t.services, {
        method: "GET",
        url: `${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`,
        headers: [],
        body: null,
      });
      expect(JSON.parse(meta.body)).toMatchObject({
        resource: `${ORIGIN}/api/mcp`,
        authorization_servers: [`${ORIGIN}/api/auth`],
      });
    } finally {
      t.close();
    }
  });
});
