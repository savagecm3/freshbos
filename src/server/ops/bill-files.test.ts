/**
 * Bill documents follow the Bills permission (#135 follow-up): a member with Bills but not Expenses
 * uploads, scans, views and removes a bill's document, and the bill's documents stay closed to
 * members without Bills, even through the generic /api/files endpoints.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import { createSession, resetRateLimit } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";
import type { OpName } from "./index";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let billsOnly = "";
let expensesOnly = "";
let billId = "";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function call(cookie: string, method: string, path: string, op: OpName, input?: unknown) {
  t.setCookie(cookie);
  return opCaller(t)(method, path, op, input);
}

function member(email: string, modules: Record<string, boolean>) {
  const m = createTeamMemberRecord(
    t.db,
    {
      email,
      firstName: "Sam",
      role: "manager",
      customPermissions: { modules, capabilities: { canDeleteRecords: true } },
    },
    { status: "Active" },
  );
  return `freshbos_session=${createSession(t.sqlite as never, m.userSourceId).token}`;
}

const uploadBill = (cookie: string) =>
  call(cookie, "POST", "/api/bills/uploads", "bills.uploadDocument", {
    filename: "bill.png",
    bytes: PNG,
  });

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  billsOnly = member("bills@example.com", {
    bills: true,
    vendors: true,
    expenses: false,
    invoices: false,
  });
  expensesOnly = member("receipts@example.com", { bills: false, expenses: true, invoices: false });
  t.setCookie(ownerCookie);
  billId = (await t.request("POST", "/api/resources/bills", { amount: "100.00" })).json.data
    .sourceId;
});

afterAll(() => t?.close());
afterEach(() => configureAiBinding(null));

describe("bill documents with the Bills permission only", () => {
  it("uploads, scans, attaches, views and removes a bill's document", async () => {
    // The generic upload belongs to Expenses, which this member doesn't have.
    const generic = await call(billsOnly, "POST", "/api/files/upload", "files.upload", {
      filename: "bill.png",
      bytes: PNG,
      entityType: "bill",
      entitySourceId: null,
      relation: "attachment",
    });
    expect(generic.status).toBe(403);

    const up = await uploadBill(billsOnly);
    expect(up.status).toBe(201);
    const fileSourceId = up.json.data.sourceId as string;

    const binding: WorkersAiBinding = {
      async run() {
        return { response: { vendor: "Acme Supplies", billNumber: "INV-7", total: 50 } };
      },
    };
    configureAiBinding(binding);
    writeSettingsSection(t.db, "ai", { provider: "cloudflare", receiptScanning: true });
    const scan = await call(billsOnly, "POST", "/api/bills/scan", "bills.scan", { fileSourceId });
    expect(scan.json).toMatchObject({
      scanned: true,
      fields: { vendor: "Acme Supplies", billNumber: "INV-7", total: "50.00" },
    });
    writeSettingsSection(t.db, "ai", { provider: null, receiptScanning: false });

    const path = `/api/bills/${billId}/files/${fileSourceId}`;
    const attach = await call(billsOnly, "POST", path, "bills.attachDocument", {
      sourceId: billId,
      fileSourceId,
    });
    expect(attach.status).toBe(201);
    const list = await call(billsOnly, "GET", `/api/bills/${billId}/files`, "attachments.list", {
      kind: "bill",
      sourceId: billId,
    });
    expect(list.json.data).toEqual([
      expect.objectContaining({ fileSourceId, filename: "bill.png" }),
    ]);
    const content = await call(billsOnly, "GET", path, "attachments.content", {
      kind: "bill",
      sourceId: billId,
      fileSourceId,
    });
    expect(content.status).toBe(200);
    expect(content.json.filename).toBe("bill.png");

    // Members without Bills can't open it, not even through /api/files.
    const ref = { kind: "bill", sourceId: billId, fileSourceId };
    expect((await call(expensesOnly, "GET", path, "attachments.content", ref)).status).toBe(403);
    expect(
      (
        await call(expensesOnly, "GET", `/api/files/${fileSourceId}/content`, "files.content", {
          sourceId: fileSourceId,
        })
      ).status,
    ).toBe(404);
    const files = await call(expensesOnly, "GET", "/api/files", "files.list");
    expect(files.json.data.some((f: any) => f.source_id === fileSourceId)).toBe(false);
    // Refused either by the role (403) or as not found (404); never deleted.
    expect([403, 404]).toContain(
      (
        await call(expensesOnly, "DELETE", `/api/files/${fileSourceId}`, "files.delete", {
          sourceId: fileSourceId,
        })
      ).status,
    );
    expect(
      t.sqlite.prepare("SELECT 1 FROM files WHERE source_id = ?").get(fileSourceId),
    ).toBeTruthy();

    const del = await call(billsOnly, "DELETE", path, "attachments.delete", ref);
    expect(del.status).toBe(200);
    expect(
      t.sqlite.prepare("SELECT 1 FROM files WHERE source_id = ?").get(fileSourceId),
    ).toBeUndefined();
  });

  it("only opens documents uploaded for bills", async () => {
    // A receipt uploaded for an expense isn't a bill document.
    const receipt = await call(ownerCookie, "POST", "/api/files/upload", "files.upload", {
      filename: "receipt.png",
      bytes: PNG,
      entityType: "expense",
      entitySourceId: null,
      relation: "receipt",
    });
    const fileSourceId = receipt.json.data.sourceId as string;
    expect(
      (await call(billsOnly, "POST", "/api/bills/scan", "bills.scan", { fileSourceId })).status,
    ).toBe(404);
    expect(
      (
        await call(
          billsOnly,
          "POST",
          `/api/bills/${billId}/files/${fileSourceId}`,
          "bills.attachDocument",
          {
            sourceId: billId,
            fileSourceId,
          },
        )
      ).status,
    ).toBe(404);
  });

  it("needs the Bills module", async () => {
    expect((await uploadBill(expensesOnly)).status).toBe(403);
  });
});
