import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  BackupFormatError,
  buildBackupSql,
  IncompleteBackupError,
  parseBackupSql,
  restoreBackup,
} from "../scripts/lib/backup-file";
import type { ParsedBackup, Row } from "../scripts/lib/backup-file";
import { appTables, exportTablePage, listExportTables, MAX_SQL_STATEMENT_BYTES } from "./ops/admin";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const TOKEN = "a-very-long-admin-seed-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

function app(options: Parameters<typeof createTestApp>[1] = {}): TestApp {
  const t = createTestApp({}, { adminToken: TOKEN, ...options });
  apps.push(t);
  return t;
}

async function setUp(t: TestApp) {
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
}

async function signIn(t: TestApp) {
  const login = await t.request("POST", "/api/auth/login", {
    identifier: TEST_OWNER.email,
    password: TEST_OWNER.password,
  });
  expect(login.status).toBe(200);
}

/** Backs up `t` the way `pnpm run backup` does (small pages to exercise paging). */
async function backUp(t: TestApp, limit = 2) {
  const call = async (method: string, body?: unknown) => {
    const res = await t.request(method, "/api/admin/export", body, auth);
    expect(res.status, JSON.stringify(res.json).slice(0, 300)).toBe(200);
    return res.json;
  };
  return buildBackupSql(
    {
      list: () => call("GET"),
      page: (table, afterRowid) => call("POST", { table, afterRowid, limit }),
    },
    { source: "https://books.example.com" },
  );
}

/** Restores into `t` the way `pnpm run restore` does; also records every SQL statement run. */
async function restoreInto(t: TestApp, backup: string | ParsedBackup) {
  const executed: string[] = [];
  const { prepare, exec } = t.sqlite;
  t.sqlite.prepare = ((source: string) => {
    executed.push(source);
    return prepare.call(t.sqlite, source);
  }) as typeof prepare;
  t.sqlite.exec = ((source: string) => {
    executed.push(source);
    return exec.call(t.sqlite, source);
  }) as typeof exec;
  try {
    const parsed = typeof backup === "string" ? parseBackupSql(backup) : backup;
    const result = await restoreBackup(parsed, async (body) => {
      const res = await t.request("POST", "/api/admin/restore", body, auth);
      if (res.status !== 200) throw new Error(`${res.status}: ${res.json.error}`);
      return res.json;
    });
    return { result, executed };
  } finally {
    t.sqlite.prepare = prepare;
    t.sqlite.exec = exec;
  }
}

const longestStatement = (statements: string[]) =>
  Math.max(...statements.map((s) => new TextEncoder().encode(s).byteLength));

function stagingTables(t: TestApp): string[] {
  return (
    t.sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 9) = '_restore_'",
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

/** A synthetic PDF: the header the upload sniffer wants, then a fixed byte pattern. */
function syntheticPdf(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + 7) % 251;
  out.set(new TextEncoder().encode("%PDF-1.4\n"));
  return out;
}

describe("backup export and restore", () => {
  it("exports every table through the admin endpoints and restores it into a fresh database", async () => {
    const source = app();
    await setUp(source);
    expect(
      (
        await source.request("POST", "/api/resources/clients", {
          organization: "O'Brien & Co; Ltd",
        })
      ).status,
    ).toBe(201);

    source.setCookie("");
    expect((await source.request("GET", "/api/admin/export")).status).toBe(401);
    const listing = await source.request("GET", "/api/admin/export", undefined, auth);
    expect(listing.status).toBe(200);
    const names = listing.json.tables.map((t: { name: string }) => t.name);
    expect(names).toContain("clients");
    expect(names).toContain("auth_credentials");
    expect(names).not.toContain("auth_sessions");
    expect(
      (await source.request("POST", "/api/admin/export", { table: "auth_sessions" }, auth)).status,
    ).toBe(404);

    const backup = await backUp(source);
    const target = app();
    expect((await target.request("POST", "/api/admin/restore", { step: "abort" })).status).toBe(
      401,
    );
    await restoreInto(target, backup.sql);
    expect(stagingTables(target)).toEqual([]);
    await signIn(target);
    const list = await target.request("GET", "/api/resources/clients");
    expect(JSON.stringify(list.json)).toContain("O'Brien & Co; Ltd");
  });

  it(
    "round-trips a large receipt stored in the database (no R2) byte for byte",
    { timeout: 60_000 },
    async () => {
      const source = app({ fileStorage: "database" });
      await setUp(source);
      const expense = await source.request("POST", "/api/expenses", {
        vendor: "Acme Inc.",
        amount: "1234.56",
        date: "2026-01-15",
      });
      expect(expense.status, JSON.stringify(expense.json)).toBe(201);
      const expenseId = expense.json.data.sourceId as string;
      // Over 128 KiB, and over one 1 MB chunk so the receipt spans two file_blobs rows.
      const receipt = syntheticPdf(1_300_000);
      const form = new FormData();
      form.append(
        "file",
        new File([receipt.slice().buffer], "receipt.pdf", { type: "application/pdf" }),
      );
      form.append("expenseSourceId", expenseId);
      const upload = await source.app.request("https://books.example.com/api/files/upload", {
        method: "POST",
        headers: { Cookie: source.getCookie() },
        body: form,
      });
      const uploaded = (await upload.json()) as any;
      expect(upload.status, JSON.stringify(uploaded)).toBe(201);
      const fileId = uploaded.data.sourceId as string;
      const chunks = source.sqlite.prepare("SELECT COUNT(*) AS n FROM file_blobs").get() as {
        n: number;
      };
      expect(chunks.n).toBe(2);

      // Paged by size: never more than one 1 MB chunk per export page here.
      const backup = await backUp(source, 1000);
      expect(backup.databaseFiles).toBe(1);
      expect(backup.r2FileKeys).toEqual([]);
      // The backup file itself has rows far over the statement limit: the restore must not run them.
      expect(longestStatement(backup.sql.split("\n"))).toBeGreaterThan(MAX_SQL_STATEMENT_BYTES);

      const target = app({ fileStorage: "database" });
      const { executed } = await restoreInto(target, backup.sql);
      expect(executed.length).toBeGreaterThan(0);
      expect(longestStatement(executed)).toBeLessThanOrEqual(MAX_SQL_STATEMENT_BYTES);
      expect(stagingTables(target)).toEqual([]);

      await signIn(target);
      const restored = await target.request("GET", `/api/expenses/${expenseId}`);
      expect(restored.status).toBe(200);
      expect(restored.json.data).toMatchObject(
        (await source.request("GET", `/api/expenses/${expenseId}`)).json.data,
      );
      expect(restored.json.data.expense.amount).toBe("1234.56");
      expect(restored.json.data.attachments).toHaveLength(1);
      const content = await target.app.request(
        `https://books.example.com/api/files/${encodeURIComponent(fileId)}/content`,
        { headers: { Cookie: target.getCookie() } },
      );
      expect(content.status).toBe(200);
      const got = Buffer.from(await content.arrayBuffer());
      expect(got.byteLength).toBe(receipt.byteLength);
      expect(got.equals(Buffer.from(receipt))).toBe(true);
    },
  );

  // Regression tests for #116 (bug 1), reported with a failing test by @tommyent: a page cut
  // short by its 8 MB budget ended the table, so the backup silently left out rows.
  describe("pages cut short by size", () => {
    function tenMegabyteFile(t: TestApp) {
      const chunk = Buffer.alloc(1024 * 1024, 7);
      const insert = t.sqlite.prepare(
        "INSERT INTO file_blobs (key, chunk, data, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (let i = 0; i < 10; i++)
        insert.run(
          "files/big.pdf",
          i,
          chunk,
          "application/pdf",
          10 * 1024 * 1024,
          "2026-12-17T00:00:00Z",
        );
    }
    const blobRows = (sql: string) =>
      sql.split("\n").filter((l) => l.startsWith('INSERT OR REPLACE INTO "file_blobs"')).length;

    it("backs up all 10 chunks of a 10 MB file stored in the database (Settings → Backups)", async () => {
      const t = app();
      tenMegabyteFile(t);
      // The calls Settings → Backups' download makes (PAGE_ROWS = 500).
      const backup = await buildBackupSql(
        {
          list: async () => listExportTables(t.sqlite),
          page: async (table, afterRowid) => {
            const page = exportTablePage(t.sqlite, { table, afterRowid, limit: 500 });
            return { ...page, rows: page.rows as Row[] };
          },
        },
        { source: "test" },
      );
      expect(blobRows(backup.sql)).toBe(10);
    });

    it(
      "backs up all 10 chunks through the admin export (pnpm run backup)",
      { timeout: 60_000 },
      async () => {
        const t = app();
        tenMegabyteFile(t);
        const backup = await backUp(t, 1000);
        expect(blobRows(backup.sql)).toBe(10);
      },
    );

    it("refuses to finish a backup that is missing rows", async () => {
      const t = app();
      await setUp(t);
      // An export that ends every table after its first page, as the bug did.
      const backup = buildBackupSql(
        {
          list: async () => listExportTables(t.sqlite),
          page: async (table, afterRowid) => {
            const page = exportTablePage(t.sqlite, { table, afterRowid, limit: 1 });
            return { rows: page.rows as Row[], nextAfterRowid: null };
          },
        },
        { source: "test" },
      );
      await expect(backup).rejects.toThrow(IncompleteBackupError);
      await expect(backup).rejects.toThrow(/The backup is incomplete: table "/);
    });
  });

  describe("a backup that can't be restored leaves the target as it was", () => {
    async function targetWithData() {
      const target = app();
      await setUp(target);
      expect(
        (await target.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
          .status,
      ).toBe(201);
      // Every table, sign-in sessions included: none of it may change.
      const snapshot = () =>
        JSON.stringify(
          appTables(target.sqlite).map((t) => [
            t,
            target.sqlite.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all(),
          ]),
        );
      return { target, before: snapshot(), snapshot };
    }

    async function sourceBackup() {
      const source = app();
      await setUp(source);
      await source.request("POST", "/api/resources/clients", { organization: "Globex Corp." });
      return (await backUp(source, 1000)).sql;
    }

    async function expectRejected(target: TestApp, backup: string | ParsedBackup, message: RegExp) {
      await expect(restoreInto(target, backup)).rejects.toThrow(message);
      expect(stagingTables(target)).toEqual([]);
    }

    it("rejects a damaged file before contacting the target", async () => {
      expect(() => parseBackupSql("DROP TABLE clients;")).toThrow(BackupFormatError);
      expect(() =>
        parseBackupSql(`INSERT INTO "clients" ("id", "organization") VALUES (1);`),
      ).toThrow(/Line 1: 2 columns but 1 values/);
      expect(() => parseBackupSql(`INSERT INTO "clients" ("id") VALUES (X'abc');`)).toThrow(
        /invalid hex/,
      );
      const sql = await sourceBackup();
      expect(() => parseBackupSql(sql.slice(0, sql.length - 40))).toThrow(BackupFormatError);
    });

    it("rejects tables and columns this database doesn't have", async () => {
      const { target, before, snapshot } = await targetWithData();
      const sql = await sourceBackup();
      // A column from a newer Freshbos.
      const newer = parseBackupSql(sql);
      const clients = newer.tables.find((t) => t.name === "clients")!;
      clients.columns.push("from_the_future");
      clients.rows[0]!.from_the_future = "x";
      await expectRejected(
        target,
        newer,
        /nothing was changed.*column 'clients\.from_the_future' doesn't exist here/,
      );
      await expectRejected(
        target,
        `${sql}INSERT INTO "invoices_v9" ("id") VALUES (1);\n`,
        /table 'invoices_v9' doesn't exist here/,
      );
      expect(snapshot()).toBe(before);
    });

    it("rolls back when a row is rejected while swapping the data in", async () => {
      const { target, before, snapshot } = await targetWithData();
      const sql = await sourceBackup();
      // A NOT NULL column set to NULL: staged fine, refused by the live table in the last step.
      const parsed = parseBackupSql(sql);
      const clients = parsed.tables.find((t) => t.name === "clients")!;
      const notNull = (
        target.sqlite.prepare(`PRAGMA table_info("clients")`).all() as Array<{
          name: string;
          notnull: number;
          pk: number;
        }>
      ).find((c) => c.notnull && !c.pk && clients.columns.includes(c.name))!;
      expect(notNull).toBeTruthy();
      (clients.rows[0] as Row)[notNull.name] = null;
      await expectRejected(target, parsed, /rolled back \(nothing was changed\)/);
      expect(snapshot()).toBe(before);
    });

    it("refuses to commit a restore whose rows didn't all arrive", async () => {
      const { target, before, snapshot } = await targetWithData();
      const parsed = parseBackupSql(await sourceBackup());
      const post = async (body: any) =>
        (await target.request("POST", "/api/admin/restore", body, auth)).json;
      const start = await post({
        step: "start",
        tables: parsed.tables.map((t) => ({
          name: t.name,
          columns: t.columns,
          rows: t.rows.length,
        })),
      });
      expect(start.restoreId).toEqual(expect.any(String));
      expect(stagingTables(target).length).toBeGreaterThan(0);
      const commit = await target.request(
        "POST",
        "/api/admin/restore",
        { step: "commit", restoreId: start.restoreId },
        auth,
      );
      expect(commit.status).toBe(400);
      expect(commit.json.error).toMatch(/didn't finish uploading \(nothing was changed\)/);
      expect(snapshot()).toBe(before);
      // The staging tables are internal: never listed for export.
      const listing = await target.request("GET", "/api/admin/export", undefined, auth);
      expect(JSON.stringify(listing.json)).not.toContain("_restore_");
      await post({ step: "abort" });
      expect(stagingTables(target)).toEqual([]);
    });
  });

  it("refuses raw seed SQL statements over the Durable Object limit", async () => {
    const t = app();
    const big = `INSERT INTO seed_check VALUES ('${"x".repeat(MAX_SQL_STATEMENT_BYTES)}')`;
    const res = await t.request(
      "POST",
      "/api/admin/seed-sql",
      { statements: ["CREATE TABLE seed_check (v TEXT)", big] },
      auth,
    );
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/longer than 100000 bytes/);
    expect(
      t.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'seed_check'").get(),
    ).toBeUndefined();
  });
});
