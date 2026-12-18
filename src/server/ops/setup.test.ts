import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { createServices } from "../app-context";
import { readSettings } from "../settings-store";
import { ensureAuthTables } from "../services/auth-store";
import { createMemoryStorage, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { executeOp } from "./execute";

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

describe("first-run setup", () => {
  it("uses the owner's email when the business email is blank", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    ensureAuthTables(database.sqlite);
    closers.push(() => database.sqlite.close());
    const services = createServices({
      db: database.db,
      sqlite: database.sqlite,
      storage: createMemoryStorage(),
      env: {
        runtime: "worker",
        appUrl: "https://books.example.com",
        production: true,
        allowedOrigins: [],
        stripeSecretKey: null,
        stripeWebhookSecret: null,
      },
    });
    const done = await executeOp(
      { services, adminToken: null },
      "setup.complete",
      { business: { ...TEST_BUSINESS, email: "" }, owner: TEST_OWNER },
      {
        method: "POST",
        url: "https://books.example.com/api/setup",
        cookie: null,
        authorization: null,
        userAgent: "vitest",
        forwardedProto: null,
        clientIp: "10.9.0.1",
      },
    );
    expect(done.ok).toBe(true);
    const business = (readSettings(database.db) as Record<string, Record<string, unknown>>)
      .business;
    expect(business.email).toBe(TEST_OWNER.email.toLowerCase());
  });
});
