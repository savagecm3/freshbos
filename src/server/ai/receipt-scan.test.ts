/**
 * Receipt scanning (FreshBooks parity: "uploading a receipt fills in the merchant, date, total and
 * tax"). Every model call goes to a fake Workers AI binding; no test talks to a real provider.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { resetRateLimit } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "../ops/domain-test-helpers";
import { configureAiBinding } from "./decider";
import type { WorkersAiBinding } from "./decider";
import {
  normalizeReceipt,
  parseJsonReply,
  RECEIPT_MODELS,
  resolveReceiptScanConfig,
  scanReceipt,
} from "./receipt-scan";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode("%PDF-1.4 fake receipt");

/** What the fake vision model "reads" off every receipt. */
const RECEIPT = {
  vendor: "Acme Hardware",
  date: "2026-11-02",
  total: 54.12,
  tax: 4.12,
  taxName: "Sales tax",
  currency: "usd",
};

type Call = { model: string; inputs: Record<string, any> };

/** A fake `AI` binding: vision requests get RECEIPT back, decision requests pick "Office Supplies". */
function fakeBinding(opts: { fail?: string; reply?: unknown } = {}) {
  const calls: Call[] = [];
  const markdown: string[] = [];
  const binding: WorkersAiBinding = {
    async run(model, inputs) {
      calls.push({ model, inputs: inputs as Record<string, any> });
      if (opts.fail) throw new Error(opts.fail);
      const questions = (inputs as any).questions;
      if (questions) {
        const criteria = questions.category.criteria as Record<string, string>;
        const key = Object.keys(criteria).find((k) => criteria[k] === "Office Supplies") ?? "none";
        const probabilities: Record<string, number> = {};
        for (const k of Object.keys(criteria)) probabilities[k] = k === key ? 0.95 : 0;
        return {
          model,
          answers: { category: { choice: key, probabilities, confidence: 0.95 } },
          usage: {},
        };
      }
      return opts.reply ?? { response: RECEIPT };
    },
    async toMarkdown(file) {
      markdown.push(file.name);
      return [{ name: file.name, format: "markdown", data: "ACME HARDWARE\nTOTAL $54.12" }];
    },
  };
  configureAiBinding(binding);
  return { calls, markdown };
}

afterEach(() => configureAiBinding(null));

function app(ai: Record<string, unknown> = {}) {
  const t = createTestApp();
  ensureDefaultExpenseCategories(t.db);
  writeSettingsSection(t.db, "ai", ai);
  return t;
}

describe("receipt scanning settings", () => {
  it("is off until a provider is chosen and scanning is turned on", () => {
    const t = app();
    expect(resolveReceiptScanConfig(t.db).problem).toMatch(/AI is off/);
    writeSettingsSection(t.db, "ai", { provider: "cloudflare" });
    expect(resolveReceiptScanConfig(t.db).problem).toMatch(/Receipt scanning is off/);
    fakeBinding();
    writeSettingsSection(t.db, "ai", { receiptScanning: true });
    expect(resolveReceiptScanConfig(t.db)).toEqual({
      config: { provider: "cloudflare", model: RECEIPT_MODELS.cloudflare, apiKey: null },
      problem: null,
    });
  });

  it("turns off when the provider changes, like background categorization", () => {
    const t = app({ provider: "openai", apiKey: "sk-test-not-real", receiptScanning: true });
    expect(resolveReceiptScanConfig(t.db).config?.provider).toBe("openai");
    writeSettingsSection(t.db, "ai", { provider: "gemini", apiKey: "test-key-not-real" });
    expect(resolveReceiptScanConfig(t.db).problem).toMatch(/Receipt scanning is off/);
  });

  it("explains that decision-only providers can't read images", () => {
    const t = app({ provider: "typesafe", apiKey: "test-key-not-real", receiptScanning: true });
    expect(resolveReceiptScanConfig(t.db).problem).toMatch(/can't read images/);
  });

  it("reports a missing Workers AI binding", () => {
    const t = app({ provider: "cloudflare", receiptScanning: true });
    expect(resolveReceiptScanConfig(t.db).problem).toMatch(/no AI binding/);
  });
});

describe("normalizeReceipt", () => {
  it("cleans the model's answer", () => {
    expect(normalizeReceipt(RECEIPT)).toEqual({
      vendor: "Acme Hardware",
      date: "2026-11-02",
      total: "54.12",
      tax: "4.12",
      taxName: "Sales tax",
      currency: "USD",
    });
  });

  it("reads amounts with symbols and separators, and drops what it can't trust", () => {
    expect(
      normalizeReceipt({
        vendor: "  Globex   Cafe ",
        date: "2026-02-30",
        total: "$1,234.50",
        tax: "2000",
        currency: "dollars",
      }),
    ).toEqual({
      vendor: "Globex Cafe",
      date: null,
      total: "1234.50",
      tax: null,
      taxName: null,
      currency: null,
    });
    expect(normalizeReceipt({ total: "12,50", currency: "EUR" }).total).toBe("12.50");
    expect(normalizeReceipt({ subtotal: 10, tax: 1.3 }).total).toBe("11.30");
    expect(normalizeReceipt({ total: 0 }).total).toBeNull();
    expect(normalizeReceipt("nonsense")).toMatchObject({ vendor: null, total: null });
    expect(normalizeReceipt({ date: "2999-01-01" }).date).toBeNull();
  });

  it("finds the JSON in a model reply", () => {
    expect(parseJsonReply({ response: '```json\n{"total": 5}\n```' })).toEqual({ total: 5 });
    expect(parseJsonReply({ choices: [{ message: { content: '{"vendor":"A"}' } }] })).toEqual({
      vendor: "A",
    });
    expect(parseJsonReply("no json here")).toBeNull();
  });
});

describe("scanReceipt", () => {
  it("sends an image to the Workers AI vision model with a JSON schema", async () => {
    const t = app({ provider: "cloudflare", receiptScanning: true });
    const { calls } = fakeBinding();
    const result = await scanReceipt(t.db, { bytes: PNG, mediaType: "image/png" });
    expect(result).toMatchObject({
      scanned: true,
      provider: "cloudflare",
      model: "@cf/meta/llama-4-scout-17b-16e-instruct",
      fields: { vendor: "Acme Hardware", total: "54.12", tax: "4.12", currency: "USD" },
    });
    expect(calls).toHaveLength(1);
    const content = calls[0].inputs.messages[0].content as Array<Record<string, any>>;
    expect(content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(calls[0].inputs.response_format.type).toBe("json_schema");
  });

  it("turns a PDF into text first", async () => {
    const t = app({ provider: "cloudflare", receiptScanning: true });
    const { calls, markdown } = fakeBinding();
    const result = await scanReceipt(t.db, {
      bytes: PDF,
      mediaType: "application/pdf",
      filename: "receipt.pdf",
    });
    expect(result.scanned).toBe(true);
    expect(markdown).toEqual(["receipt.pdf"]);
    expect(calls[0].inputs.messages[0].content).toContain("TOTAL $54.12");
  });

  it("never throws: AI off, unreadable files and provider errors come back as a reason", async () => {
    const off = app();
    expect(await scanReceipt(off.db, { bytes: PNG, mediaType: "image/png" })).toEqual({
      scanned: false,
      reason: expect.stringMatching(/AI is off/),
    });

    const t = app({ provider: "cloudflare", receiptScanning: true });
    const { calls } = fakeBinding({ fail: "Upstream timeout" });
    const heic = await scanReceipt(t.db, { bytes: PNG, mediaType: "image/heic" });
    expect(heic).toMatchObject({ scanned: false, reason: expect.stringMatching(/HEIC/) });
    expect(calls).toHaveLength(0);
    const failed = await scanReceipt(t.db, { bytes: PNG, mediaType: "image/png" });
    expect(failed).toMatchObject({ scanned: false, reason: expect.stringMatching(/timeout/) });
  });
});

describe("POST /api/expenses/scan-receipt", () => {
  async function owner(ai: Record<string, unknown>) {
    const t = createTestApp();
    resetRateLimit("setup-ip:unknown");
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    ensureDefaultExpenseCategories(t.db);
    writeSettingsSection(t.db, "ai", ai);
    const call = opCaller(t);
    const upload = async () =>
      (
        await call("POST", "/api/files/upload", "files.upload", {
          filename: "receipt.png",
          bytes: PNG,
          entityType: "expense",
          entitySourceId: null,
          relation: "receipt",
        })
      ).json.data.sourceId as string;
    return { t, call, upload };
  }

  it("returns the fields and a category to prefill the new expense, and saves nothing", async () => {
    fakeBinding();
    const { t, call, upload } = await owner({
      provider: "cloudflare",
      receiptScanning: true,
      autoApplyThreshold: 80,
    });
    const fileSourceId = await upload();
    const status = await call("GET", "/api/expenses/scan-receipt", "expenses.scanReceiptStatus");
    expect(status.json).toMatchObject({ available: true, reason: null, provider: "cloudflare" });

    const res = await call("POST", "/api/expenses/scan-receipt", "expenses.scanReceipt", {
      fileSourceId,
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      scanned: true,
      fields: { vendor: "Acme Hardware", date: "2026-11-02", total: "54.12", currency: "USD" },
      category: { categoryName: "Office Supplies", source: "ai" },
    });
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM expenses").get()).toEqual({ n: 0 });
  });

  it("answers with a reason when AI is off, so the form falls back to manual entry", async () => {
    const { call, upload } = await owner({});
    const res = await call("POST", "/api/expenses/scan-receipt", "expenses.scanReceipt", {
      fileSourceId: await upload(),
    });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ scanned: false, reason: expect.stringMatching(/AI is off/) });
    expect(
      (
        await call("POST", "/api/expenses/scan-receipt", "expenses.scanReceipt", {
          fileSourceId: "nope",
        })
      ).status,
    ).toBe(404);
  });

  it("hides another member's receipt from an employee", async () => {
    fakeBinding();
    const { t, call, upload } = await owner({ provider: "cloudflare", receiptScanning: true });
    const fileSourceId = await upload();
    const exp = await call("POST", "/api/expenses", "expenses.create", {
      vendor: "Owner lunch",
      amount: "20.00",
      receiptFileSourceId: fileSourceId,
    });
    expect(exp.status).toBe(201);

    const employee = createTeamMemberRecord(
      t.db,
      { email: "sam@example.com", firstName: "Sam", role: "employee" },
      { status: "Active" },
    );
    const { createSession } = await import("../services/auth-store");
    t.setCookie(
      `freshbos_session=${createSession(t.sqlite as never, employee.userSourceId).token}`,
    );
    const res = await call("POST", "/api/expenses/scan-receipt", "expenses.scanReceipt", {
      fileSourceId,
    });
    expect(res.status).toBe(404);
  });
});
