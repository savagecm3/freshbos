import { afterEach, describe, expect, it } from "vite-plus/test";
import { bankConnections, estimates, invoices } from "../../db/schema";
import { resetRateLimit } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

/** First-run setup through the (auth lane's) setup endpoint, then domain ops with the owner's cookie. */
async function setupOwner(env: Parameters<typeof opCaller>[1] = {}) {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return { t, call: opCaller(t, env) };
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("access", () => {
  it("refuses every domain op without a session", async () => {
    t = createTestApp();
    const call = opCaller(t);
    const cases = [
      ["/api/resources/clients", "resources.list", { resource: "clients" }],
      ["/api/emails", "emails.list", {}],
      ["/api/files", "files.list", undefined],
      ["/api/dashboard", "dashboard.summary", {}],
      ["/api/notifications", "notifications.list", undefined],
    ] as const;
    for (const [path, op, input] of cases) {
      const res = await call("GET", path, op, input);
      expect(res.status, path).toBe(401);
      expect(res.json.error).toBe("unauthorized");
    }
  });

  it("hides credential tables from the generic API", async () => {
    const { call } = await setupOwner();
    expect(
      (await call("GET", "/api/resources/users", "resources.list", { resource: "users" })).status,
    ).toBe(403);
    expect(
      (
        await call("GET", "/api/resources/users/u1", "resources.get", {
          resource: "users",
          sourceId: "u1",
        })
      ).status,
    ).toBe(403);
  });
});

describe("generic resources API", () => {
  it("never returns credential-like fields for bank connections", async () => {
    const { t, call } = await setupOwner();
    t.db
      .insert(bankConnections)
      .values({
        sourceId: "bank-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        status: "manual",
        rawJson: {
          accessToken: "access-sandbox-123",
          access_url: "https://user:pw@bridge.example.com",
          secret: "s",
          nested: { plaid_secret: "x", ok: 1 },
          label: "kept",
        },
      })
      .run();
    const list = await call("GET", "/api/resources/bankConnections", "resources.list", {
      resource: "bankConnections",
    });
    const one = await call("GET", "/api/resources/bankConnections/bank-1", "resources.get", {
      resource: "bankConnections",
      sourceId: "bank-1",
    });
    const dash = await call("GET", "/api/dashboard", "dashboard.summary", {});
    for (const res of [list, one, dash]) {
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.json)).not.toMatch(
        /access-sandbox-123|bridge\.example\.com|plaid_secret|"secret"|accessToken/,
      );
    }
    expect(one.json.data.rawJson.label).toBe("kept");
    expect(one.json.data.rawJson.nested).toEqual({ ok: 1 });
  });

  it("paginates with limit/offset and filters by from/to", async () => {
    const { call } = await setupOwner();
    for (const [i, date] of ["2024-01-05", "2024-02-05", "2024-03-05"].entries()) {
      const r = await call("POST", "/api/resources/expenses", "resources.create", {
        resource: "expenses",
        body: { amount: String(10 + i), date, vendor: `Vendor ${i}` },
      });
      expect(r.status).toBe(201);
    }
    const list = (input: Record<string, unknown>) =>
      call("GET", "/api/resources/expenses", "resources.list", { resource: "expenses", ...input });
    expect((await list({})).json.data).toHaveLength(3);
    const page = await list({ limit: 1, offset: 1 });
    expect(page.json.data).toHaveLength(1);
    expect(page.json.data[0].date).toBe("2024-02-05");
    expect((await list({ limit: 2 })).json.data).toHaveLength(2);
    expect((await list({ offset: 3 })).json.data).toHaveLength(0);
    const ranged = await list({ from: "2024-02-01", to: "2024-02-28" });
    expect(ranged.json.data).toHaveLength(1);
    expect(ranged.json.data[0].date).toBe("2024-02-05");
    expect((await list({ limit: -1 })).status).toBe(400);
  });

  it("filters by a named visibility (?visibilityState=all includes archived rows)", async () => {
    const { call } = await setupOwner();
    const ids: string[] = [];
    for (const date of ["2024-01-05", "2024-02-05"]) {
      const r = await call("POST", "/api/expenses", "expenses.create", {
        amount: "10",
        date,
        vendor: "V",
      });
      expect(r.status).toBe(201);
      ids.push(r.json.data.sourceId);
    }
    const archived = await call("PUT", `/api/expenses/${ids[0]}`, "expenses.update", {
      sourceId: ids[0],
      body: { visibilityState: 2 },
    });
    expect(archived.status).toBe(200);
    const list = (visibilityState?: unknown) =>
      call("GET", "/api/resources/expenses", "resources.list", {
        resource: "expenses",
        visibilityState,
      });
    expect((await list()).json.data).toHaveLength(1);
    expect((await list("all")).json.data).toHaveLength(2);
    expect((await list("archived")).json.data.map((r: { sourceId: string }) => r.sourceId)).toEqual(
      [ids[0]],
    );
    expect((await list(2)).json.data).toHaveLength(1);
    expect((await list("bogus")).status).toBe(400);
  });

  it("updates, deletes and 404s", async () => {
    const { call } = await setupOwner();
    const created = await call("POST", "/api/resources/clients", "resources.create", {
      resource: "clients",
      body: { organization: "Client Co", email: "client@example.com", rawJson: { injected: true } },
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    const upd = await call("PUT", `/api/resources/clients/${id}`, "resources.update", {
      resource: "clients",
      sourceId: id,
      body: { organization: "Client Two" },
    });
    expect(upd.status).toBe(200);
    expect(upd.json.data.organization).toBe("Client Two");
    expect(JSON.stringify(upd.json.data.rawJson ?? {})).not.toContain("injected");
    expect(
      (
        await call("DELETE", `/api/resources/clients/${id}`, "resources.delete", {
          resource: "clients",
          sourceId: id,
        })
      ).json,
    ).toEqual({ ok: true });
    expect(
      (
        await call("GET", "/api/resources/clients/nope", "resources.get", {
          resource: "clients",
          sourceId: "nope",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", "/api/resources/clients/nope", "resources.update", {
          resource: "clients",
          sourceId: "nope",
          body: {},
        })
      ).status,
    ).toBe(404);
  });

  it("creates manual bank accounts and transactions with validation", async () => {
    const { call } = await setupOwner();
    const bad = await call("POST", "/api/resources/bankConnections", "resources.create", {
      resource: "bankConnections",
      body: {},
    });
    expect(bad).toMatchObject({
      status: 400,
      json: { ok: false, error: "institutionName is required" },
    });
    const conn = await call("POST", "/api/resources/bankConnections", "resources.create", {
      resource: "bankConnections",
      body: { sourceId: "bank-9", institutionName: "First Bank" },
    });
    expect(conn.status).toBe(201);
    expect(conn.json.data.currencyCode).toBe("USD");
    const tx = (body: Record<string, unknown>) =>
      call("POST", "/api/resources/bankTransactions", "resources.create", {
        resource: "bankTransactions",
        body,
      });
    expect(
      (await tx({ bankConnectionSourceId: "missing", date: "2024-01-01", amount: 1 })).status,
    ).toBe(404);
    expect((await tx({ bankConnectionSourceId: "bank-9", amount: 1 })).status).toBe(400);
    expect(
      (await tx({ bankConnectionSourceId: "bank-9", date: "2024-01-01", amount: "x" })).status,
    ).toBe(400);
    const ok = await tx({
      bankConnectionSourceId: "bank-9",
      date: "2024-01-01",
      amount: -12.5,
      merchant: "Paper Co",
    });
    expect(ok.status).toBe(201);
    expect(ok.json.data).toMatchObject({ amount: "-12.50", currencyCode: "USD" });
  });
});

describe("document and payment rules", () => {
  async function createInvoice(
    call: ReturnType<typeof opCaller>,
    extra: Record<string, unknown> = {},
  ) {
    const res = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        createDate: "2024-01-01",
        lines: [
          { name: "Work", qty: 1, unitCost: 100, taxName1: "VAT", taxPercent1: 10, taxAmount1: 99 },
        ],
        ...extra,
      },
    });
    expect(res.status).toBe(201);
    return res.json.data as Record<string, any>;
  }

  it("uses the explicit tax percent the editor sends and stores the project link", async () => {
    const { call } = await setupOwner();
    const inv = await createInvoice(call, { projectSourceId: "77" });
    expect(inv.amount).toBe("110.00");
    expect(inv.projectSourceId).toBe("77");
    const byProject = await call("GET", "/api/resources/invoices", "resources.list", {
      resource: "invoices",
      projectSourceId: "77",
    });
    expect(byProject.json.data.map((r: any) => r.sourceId)).toEqual([inv.sourceId]);
  });

  it("validates payments and refuses to delete invoices that have payments", async () => {
    const { call } = await setupOwner();
    const inv = await createInvoice(call);
    const pay = (body: Record<string, unknown>) =>
      call("POST", "/api/resources/payments", "resources.create", { resource: "payments", body });
    expect((await pay({ invoiceSourceId: inv.sourceId, amount: 0 })).status).toBe(400);
    expect((await pay({ invoiceSourceId: inv.sourceId, amount: -5 })).status).toBe(400);
    expect((await pay({ invoiceSourceId: "nope", amount: 5 })).status).toBe(404);
    const paid = await pay({ invoiceSourceId: inv.sourceId, amount: 50, date: "2024-01-02" });
    expect(paid.status).toBe(201);

    const del = (resource: string, sourceId: string) =>
      call("DELETE", `/api/resources/${resource}/${sourceId}`, "resources.delete", {
        resource,
        sourceId,
      });
    expect((await del("invoices", inv.sourceId)).status).toBe(409);
    expect((await del("payments", paid.json.data.sourceId)).status).toBe(200);
    expect((await del("invoices", inv.sourceId)).status).toBe(200);
  });

  it("records a staff acceptance on the client's behalf with the session user", async () => {
    const { t, call } = await setupOwner();
    const est = await call("POST", "/api/resources/estimates", "resources.create", {
      resource: "estimates",
      body: {
        createDate: "2024-01-01",
        status: "sent",
        lines: [{ name: "Plan", qty: 1, unitCost: 10 }],
      },
    });
    expect(est.status).toBe(201);
    const id = est.json.data.sourceId;
    const res = await call(
      "POST",
      `/api/resources/estimates/${id}/actions/accept`,
      "resources.action",
      {
        resource: "estimates",
        sourceId: id,
        action: "accept",
        body: { onBehalfOfClient: true, actorName: "Someone Else" },
      },
    );
    expect(res.status).toBe(200);
    const row = t.sqlite
      .prepare("SELECT raw_json, audit_logs_json FROM estimates WHERE source_id = ?")
      .get(id) as { raw_json: string; audit_logs_json: string };
    const raw = JSON.parse(row.raw_json);
    expect(raw.acceptedOnBehalfOfClient).toMatchObject({ actorName: "Jane Doe" });
    expect(raw.signature).toBeUndefined();
    const logs = JSON.parse(row.audit_logs_json) as Array<Record<string, unknown>>;
    expect(logs[logs.length - 1]).toMatchObject({ actorName: "Jane Doe", onBehalfOfClient: true });
    expect(logs[0].actorName).toBe("Jane Doe");
  });

  it("sends nothing without email configured", async () => {
    const { call } = await setupOwner();
    const inv = await createInvoice(call);
    const act = (action: string, body: Record<string, unknown> = {}) =>
      call(
        "POST",
        `/api/resources/invoices/${inv.sourceId}/actions/${action}`,
        "resources.action",
        {
          resource: "invoices",
          sourceId: inv.sourceId,
          action,
          body,
        },
      );
    const send = await act("send_by_email", { to: "client@example.com" });
    expect(send.status).toBe(503);
  });

  it("persists service description and tax, defaults late fees off and generates unguessable checkout slugs", async () => {
    const { call } = await setupOwner();
    const create = (resource: string, body: Record<string, unknown>) =>
      call("POST", `/api/resources/${resource}`, "resources.create", { resource, body });
    const svc = await create("services", {
      name: "Design",
      rate: "80",
      description: "Logo work",
      tax1: "t1",
    });
    expect(svc.json.data).toMatchObject({ description: "Logo work", tax1: "t1" });
    const id = svc.json.data.sourceId;
    const upd = await call("PUT", `/api/resources/services/${id}`, "resources.update", {
      resource: "services",
      sourceId: id,
      body: { description: "Brand work" },
    });
    expect(upd.json.data.description).toBe("Brand work");

    const client = await create("clients", {
      organization: "Client Co",
      email: "client@example.com",
    });
    expect(
      client.json.data.allowLateFees ??
        JSON.parse(JSON.stringify(client.json.data.rawJson)).allow_late_fees,
    ).toBe(false);

    const link = await create("checkoutLinks", { name: "Consulting", amount: "100" });
    expect(link.status).toBe(201);
    expect(String(link.json.data.urlSlug)).toMatch(/^consulting-[a-z0-9]{20}$/);
  });

  it("serves invoice, estimate and statement documents as CSP-locked HTML or PDF", async () => {
    const { t, call } = await setupOwner();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        outstanding: "100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.db
      .insert(estimates)
      .values({ sourceId: "e1", estimateNumber: "E1", status: "sent", amount: "50", rawJson: {} })
      .run();

    const html = await call("GET", "/api/invoices/1001/pdf", "documents.invoice", {
      sourceId: "1001",
      binary: false,
      print: true,
    });
    expect(html.status).toBe(200);
    expect(html.json).toMatchObject({ kind: "html" });
    expect(html.json.csp).toMatch(/default-src 'none'/);
    const pdf = await call("GET", "/api/invoices/1001/pdf", "documents.invoice", {
      sourceId: "1001",
      binary: true,
    });
    expect(pdf.json.kind).toBe("pdf");
    expect(pdf.json.filename).toBe("Invoice-0001.pdf");
    expect(new TextDecoder().decode(pdf.json.bytes.slice(0, 5))).toBe("%PDF-");
    expect(Object.getPrototypeOf(pdf.json.bytes)).toBe(Uint8Array.prototype);

    const est = await call("GET", "/api/estimates/e1/pdf", "documents.estimate", {
      sourceId: "e1",
      binary: true,
    });
    expect(est.json.filename).toBe("Estimate-E1.pdf");
    expect(
      (
        await call("GET", "/api/estimates/nope/pdf", "documents.estimate", {
          sourceId: "nope",
          binary: false,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("GET", "/api/clients/nope/statement", "documents.clientStatement", {
          sourceId: "nope",
          binary: true,
        })
      ).status,
    ).toBe(404);
  });
});

describe("expenses", () => {
  it("only writes allowlisted expense fields", async () => {
    const { t, call } = await setupOwner();
    const created = await call("POST", "/api/expenses", "expenses.create", {
      vendor: "Paper Co",
      amount: "12.50",
      date: "2026-01-05",
      currencyCode: "eur",
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.data.sourceId as string;
    const res = await call("PUT", `/api/expenses/${sourceId}`, "expenses.update", {
      sourceId,
      body: { vendor: "Paper Company", sourceId: "hijack", rawJson: { x: 1 } },
    });
    expect(res.status).toBe(200);
    const row = t.sqlite
      .prepare("SELECT source_id, vendor, currency_code FROM expenses WHERE source_id = ?")
      .get(sourceId) as any;
    expect(row).toMatchObject({
      source_id: sourceId,
      vendor: "Paper Company",
      currency_code: "EUR",
    });
    expect(
      (
        await call("PUT", `/api/expenses/${sourceId}`, "expenses.update", {
          sourceId,
          body: { date: "yesterday" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call("PUT", "/api/expenses/nope", "expenses.update", { sourceId: "nope", body: {} }))
        .status,
    ).toBe(404);
  });

  it("lists, filters, finds duplicates and deletes", async () => {
    const { call } = await setupOwner();
    for (const vendor of ["Paper Co", "Paper Co", "Ink Ltd"]) {
      await call("POST", "/api/expenses", "expenses.create", {
        vendor,
        amount: vendor === "Ink Ltd" ? "3.00" : "12.50",
        date: "2026-01-05",
      });
    }
    const all = await call("GET", "/api/expenses", "expenses.list", {});
    expect(all.json.data).toHaveLength(3);
    expect(
      (await call("GET", "/api/expenses", "expenses.list", { vendor: "Ink" })).json.data,
    ).toHaveLength(1);
    const dups = await call("GET", "/api/expenses/duplicates", "expenses.duplicates");
    expect(dups.json.count).toBe(1);
    expect(dups.json.data[0]).toMatchObject({ amount: "12.50", date: "2026-01-05" });
    const id = all.json.data[0].source_id as string;
    const detail = await call("GET", `/api/expenses/${id}`, "expenses.get", { sourceId: id });
    expect(detail.json.data.expense.source_id).toBe(id);
    expect(
      (await call("DELETE", `/api/expenses/${id}`, "expenses.delete", { sourceId: id })).json,
    ).toEqual({ ok: true });
    expect(
      (await call("GET", "/api/expenses/nope", "expenses.get", { sourceId: "nope" })).status,
    ).toBe(404);
  });
});

describe("files", () => {
  it("rejects HTML/SVG uploads and serves stored bytes with the sniffed type", async () => {
    const { call } = await setupOwner();
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    const upload = (bytes: Uint8Array, extra: Record<string, unknown> = {}) =>
      call("POST", "/api/files/upload", "files.upload", {
        filename: "x.png",
        bytes,
        entityType: "business",
        entitySourceId: null,
        relation: "receipt",
        ...extra,
      });
    expect((await upload(html)).status).toBe(415);
    expect((await upload(new Uint8Array())).status).toBe(400);
    expect((await upload(PNG, { entityType: "nope" })).status).toBe(400);
    expect((await upload(PNG, { entityType: "expense", entitySourceId: "missing" })).status).toBe(
      404,
    );

    const ok = await upload(PNG);
    expect(ok.status).toBe(201);
    expect(ok.json.data).toMatchObject({ mediaType: "image/png", storageStatus: "stored" });
    const id = ok.json.data.sourceId as string;
    const content = await call(
      "GET",
      `/api/files/${encodeURIComponent(id)}/content`,
      "files.content",
      { sourceId: id },
    );
    expect(content.status).toBe(200);
    expect(content.json.mediaType).toBe("image/png");
    expect(Array.from(content.json.bytes as Uint8Array)).toEqual(Array.from(PNG));
    expect(
      (await call("GET", "/api/files/nope/content", "files.content", { sourceId: "nope" })).status,
    ).toBe(404);
    const meta = await call("GET", `/api/files/${encodeURIComponent(id)}`, "files.get", {
      sourceId: id,
    });
    expect(meta.json.data.file.source_id).toBe(id);
    expect((await call("GET", "/api/files", "files.list")).json.data).toHaveLength(1);
  });

  it("links an existing upload to an expense without re-uploading", async () => {
    const { t, call } = await setupOwner();
    const up = await call("POST", "/api/files/upload", "files.upload", {
      filename: "doc.png",
      bytes: PNG,
      entityType: "business",
      entitySourceId: null,
      relation: "receipt",
    });
    expect(up.status).toBe(201);
    const exp = await call("POST", "/api/expenses", "expenses.create", {
      amount: "12.00",
      date: "2024-01-01",
      vendor: "Paper Co",
    });
    const expenseId = exp.json.data.sourceId;
    const fileId = up.json.data.sourceId;
    const link = (sourceId: string, body: Record<string, unknown>) =>
      call("POST", `/api/files/${encodeURIComponent(sourceId)}/links`, "files.link", {
        ...body,
        sourceId,
      });

    expect((await link(fileId, { entityType: "nope", entitySourceId: expenseId })).status).toBe(
      400,
    );
    expect((await link(fileId, { entityType: "expense", entitySourceId: "missing" })).status).toBe(
      404,
    );
    expect(
      (await link("local-file:nope", { entityType: "expense", entitySourceId: expenseId })).status,
    ).toBe(404);
    expect((await link(fileId, { entityType: "expense", entitySourceId: expenseId })).status).toBe(
      201,
    );
    const again = await link(fileId, { entityType: "expense", entitySourceId: expenseId });
    expect(again.status).toBe(200);
    expect(again.json.created).toBe(false);

    const detail = await call("GET", `/api/expenses/${expenseId}`, "expenses.get", {
      sourceId: expenseId,
    });
    expect(detail.json.data.attachments).toHaveLength(1);
    expect(t.storage.objects.size).toBe(1);
  });
});

describe("email and notifications", () => {
  it("returns 503 when sending email without SMTP and records nothing", async () => {
    const { t, call } = await setupOwner();
    const res = await call("POST", "/api/emails/send", "emails.send", {
      toEmail: "client@example.com",
      subject: "Hi",
    });
    expect(res.status).toBe(503);
    expect(res.json.error).toMatch(/Email is not configured/);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM sent_emails").get() as { n: number }).n,
    ).toBe(0);
    expect((await call("GET", "/api/emails", "emails.list", {})).json).toEqual({ data: [] });
  });

  it("words reminders, late fees and recurring invoices sent on their own", async () => {
    const { t, call } = await setupOwner();
    t.db
      .insert(invoices)
      .values({ sourceId: "inv-9", invoiceNumber: "0009", currencyCode: "EUR", rawJson: {} })
      .run();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    const now = new Date().toISOString();
    insert.run("invoices.reminder", JSON.stringify({ invoiceSourceId: "inv-9", step: 1 }), now);
    insert.run(
      "invoices.late_fee",
      JSON.stringify({ invoiceSourceId: "inv-9", amount: "50.00" }),
      now,
    );
    insert.run(
      "recurring.invoice_sent",
      JSON.stringify({ invoiceSourceId: "inv-9", profileSourceId: "p1" }),
      now,
    );
    const notes = (await call("GET", "/api/notifications", "notifications.list")).json.data;
    const byType = (type: string) => notes.find((n: any) => n.type === type);
    expect(byType("invoices.reminder")).toMatchObject({
      title: "Payment reminder sent for invoice 0009",
      linkUrl: "/invoices/inv-9",
    });
    expect(byType("invoices.late_fee").title).toBe("Late fee added to invoice 0009");
    expect(byType("invoices.late_fee").message).toContain("50.00");
    expect(byType("invoices.late_fee").message).toContain("€");
    expect(byType("recurring.invoice_sent").title).toBe("Recurring invoice 0009 sent");
  });

  it("tracks read state per user", async () => {
    const { t, call } = await setupOwner();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    insert.run(
      "invoice.paid",
      JSON.stringify({
        invoiceSourceId: "1001",
        invoiceNumber: "0001",
        amount: "10",
        currencyCode: "USD",
      }),
      new Date().toISOString(),
    );
    insert.run(
      "estimate.viewed",
      JSON.stringify({ estimateSourceId: "e1", estimateNumber: "E1" }),
      new Date().toISOString(),
    );
    const before = await call("GET", "/api/notifications", "notifications.list");
    expect(before.json.unreadCount).toBeGreaterThanOrEqual(2);
    const paid = before.json.data.find((n: any) => n.type === "invoice.paid");
    expect(paid).toMatchObject({
      title: "Payment received for invoice 0001",
      linkUrl: "/invoices/1001",
      read: false,
    });
    const one = await call("POST", "/api/notifications/mark-read", "notifications.markRead", {
      ids: [paid.id],
    });
    expect(one.json.unreadCount).toBe(before.json.unreadCount - 1);
    const all = await call("POST", "/api/notifications/mark-read", "notifications.markRead", {
      all: true,
    });
    expect(all.json).toEqual({ ok: true, unreadCount: 0 });
  });
});

describe("dashboard and reports", () => {
  it("aggregates per year and currency", async () => {
    const { call } = await setupOwner();
    await call("POST", "/api/expenses", "expenses.create", {
      vendor: "Old",
      amount: "5.00",
      date: "2023-03-01",
    });
    await call("POST", "/api/expenses", "expenses.create", {
      vendor: "New",
      amount: "7.00",
      date: "2024-03-01",
    });
    await call("POST", "/api/expenses", "expenses.create", {
      vendor: "Euro",
      amount: "9.00",
      date: "2024-03-01",
      currencyCode: "EUR",
    });

    const all = await call("GET", "/api/dashboard", "dashboard.summary", {});
    expect(all.json.currency).toBe("USD");
    expect(all.json.availableCurrencies).toEqual(["EUR", "USD"]);
    expect(all.json.expenses).toMatchObject({ count: 2, total: 12 });
    expect(all.json.spendingByCategory.reduce((s: number, c: any) => s + c.amount, 0)).toBe(12);

    const y2024 = await call("GET", "/api/dashboard?year=2024", "dashboard.summary", {
      year: 2024,
    });
    expect(y2024.json.year).toBe(2024);
    expect(y2024.json.profitAndLoss.months).toHaveLength(12);
    expect(y2024.json.profitAndLoss["2023"]).toHaveLength(12);
    expect(y2024.json.profitAndLoss.months[2].expenses).toBe(7);
    expect(y2024.json.spendingByCategory.reduce((s: number, c: any) => s + c.amount, 0)).toBe(7);

    const eur = await call("GET", "/api/dashboard?currency=eur&year=2024", "dashboard.summary", {
      currency: "eur",
      year: 2024,
    });
    expect(eur.json.currency).toBe("EUR");
    expect(eur.json.profitAndLoss.months[2].expenses).toBe(9);
    expect((await call("GET", "/api/dashboard", "dashboard.summary", { year: 12 })).status).toBe(
      400,
    );
  });

  it("runs reports with the accounting method", async () => {
    const { call } = await setupOwner();
    const res = await call("GET", "/api/reports/profit-loss", "reports.run", {
      type: "profit-loss",
      start: "2024-01-01",
      end: "2024-12-31",
      method: "cash",
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      type: "profit-loss",
      currency: "USD",
      accountingMethod: "cash",
    });
  });

  it("rejects unknown report types and bad dates", async () => {
    const { call } = await setupOwner();
    const run = (args: Record<string, string>) =>
      call("GET", "/api/reports/x", "reports.run", { type: "profit-loss", ...args });
    expect((await run({ type: "made-up-report" })).status).toBe(404);
    expect((await run({ type: "profit-loss:cash" })).status).toBe(200);
    expect((await run({ start: "garbage", end: "2024-12-31" })).status).toBe(400);
    expect((await run({ start: "2024-01-01", end: "2024-13-45" })).status).toBe(400);
    expect((await run({ start: "2024-02-30" })).status).toBe(400);
    expect((await run({ start: "2024-11-01", end: "2024-03-01" })).status).toBe(400);
    // Point-in-time reports ignore the start date.
    expect(
      (await run({ type: "balance-sheet", start: "2024-11-01", asOf: "2024-03-01" })).status,
    ).toBe(200);
  });

  it("dashboard P&L includes other income, the same as the Profit and Loss report", async () => {
    const { call } = await setupOwner();
    await call("POST", "/api/resources/otherIncomes", "resources.create", {
      resource: "otherIncomes",
      body: { amount: 25, date: "2024-05-01" },
    });
    const dash = await call("GET", "/api/dashboard?year=2024", "dashboard.summary", { year: 2024 });
    expect(dash.json.profitAndLoss.months[4]).toMatchObject({ incomeBilled: 25, netProfit: 25 });
  });
});

describe("banking and apps", () => {
  it("reconciles a statement period through the API and locks it", async () => {
    const { call } = await setupOwner();
    const acct = await call("POST", "/api/resources/bankConnections", "resources.create", {
      resource: "bankConnections",
      body: { sourceId: "acct-1", institutionName: "Example Bank", currencyCode: "USD" },
    });
    expect(acct.status).toBe(201);
    for (const [sourceId, amount] of [
      ["tx-1", "-200.00"],
      ["tx-2", "50.25"],
    ])
      await call("POST", "/api/resources/bankTransactions", "resources.create", {
        resource: "bankTransactions",
        body: { sourceId, bankConnectionSourceId: "acct-1", date: "2026-02-10", amount },
      });
    for (const id of ["tx-1", "tx-2"]) {
      const m = await call(
        "POST",
        `/api/banking/transactions/${id}/match`,
        "banking.transactions.match",
        { transactionId: id, body: { type: "owner_equity" } },
      );
      expect(m.status).toBe(200);
    }

    const started = await call(
      "POST",
      "/api/banking/reconciliations",
      "banking.reconciliations.start",
      {
        bankConnectionSourceId: "acct-1",
        statementEndDate: "2026-02-28",
        openingBalance: "100.00",
        endingBalance: "249.75",
      },
    );
    expect(started.status).toBe(201);
    const id = started.json.reconciliation.sourceId as string;
    const cleared = await call(
      "POST",
      `/api/banking/reconciliations/${id}/clear`,
      "banking.reconciliations.clear",
      { sourceId: id, body: { transactionSourceIds: ["tx-1", "tx-2"], cleared: true } },
    );
    expect(cleared.json.summary).toMatchObject({ difference: "0.00", balanced: true });
    const done = await call(
      "POST",
      `/api/banking/reconciliations/${id}/finish`,
      "banking.reconciliations.finish",
      { sourceId: id },
    );
    expect(done.status).toBe(200);
    expect(done.json.reconciliation.status).toBe("completed");

    const del = await call("DELETE", "/api/resources/bankTransactions/tx-1", "resources.delete", {
      resource: "bankTransactions",
      sourceId: "tx-1",
    });
    expect(del.status).toBe(409);
    const unmatch = await call(
      "POST",
      "/api/banking/transactions/tx-1/unmatch",
      "banking.transactions.unmatch",
      { transactionId: "tx-1" },
    );
    expect(unmatch.status).toBe(409);
    const delAccount = await call(
      "DELETE",
      "/api/resources/bankConnections/acct-1",
      "resources.delete",
      { resource: "bankConnections", sourceId: "acct-1" },
    );
    expect(delAccount.status).toBe(409);

    const undone = await call(
      "POST",
      `/api/banking/reconciliations/${id}/undo`,
      "banking.reconciliations.undo",
      { sourceId: id },
    );
    expect(undone.json.reconciliation.status).toBe("in_progress");
    const list = await call("GET", "/api/banking/reconciliations", "banking.reconciliations.list");
    expect(list.json.accounts[0].inProgressSourceId).toBe(id);
  });

  it("previews and imports statements, and rejects empty ones", async () => {
    const { call } = await setupOwner();
    const content = "Date,Description,Amount\n2026-01-02,Coffee Shop,-4.50\n";
    expect(
      (await call("POST", "/api/banking/parse-preview", "banking.parsePreview", { content: "  " }))
        .status,
    ).toBe(400);
    const preview = await call("POST", "/api/banking/parse-preview", "banking.parsePreview", {
      content,
      filename: "s.csv",
    });
    expect(preview.status).toBe(200);
    expect(preview.json.ok).toBe(true);
    expect(preview.json.data.transactions).toHaveLength(1);
    const imported = await call(
      "POST",
      "/api/banking/import-statement",
      "banking.importStatement",
      { content, filename: "s.csv", institutionName: "First Bank" },
    );
    expect(imported.status).toBe(200);
    expect(imported.json.importedTransactionsCount).toBe(1);
  });

  it("explains missing live-feed configuration instead of failing silently", async () => {
    const { call } = await setupOwner();
    const link = await call("POST", "/api/banking/plaid/link-token", "banking.plaidLinkToken");
    expect(link.status).toBe(400);
    expect(link.json.error).toMatch(/Plaid is not configured/);
    expect(
      (await call("POST", "/api/banking/plaid/exchange", "banking.plaidExchange", {})).status,
    ).toBe(400);
    const sf = await call("POST", "/api/banking/simplefin/connect", "banking.simplefinConnect", {
      accessUrl: "https://u:p@bridge.simplefin.org/simplefin",
    });
    expect(sf.status).toBe(400);
    expect(sf.json.error).toMatch(/SETTINGS_ENCRYPTION_KEY/);
    expect(
      (
        await call("POST", "/api/banking/connections/nope/sync", "banking.sync", {
          sourceId: "nope",
        })
      ).status,
    ).toBe(400);
  });

  it("uses Plaid credentials saved in Settings and the encryption key from Worker vars", async () => {
    const { t } = await setupOwner();
    writeSettingsSection(t.db, "payments", {
      plaidClientId: "client-id",
      plaidSecret: "settings-secret",
      plaidEnv: "sandbox",
    });
    const call = opCaller(t, { vars: { FRESHBOS_ENCRYPTION_KEY: "test-key" } });
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      fetched.push(`${url} ${init.body}`);
      return new Response(JSON.stringify({ error_message: "stubbed" }), { status: 400 });
    }) as typeof fetch;
    try {
      const res = await call("POST", "/api/banking/plaid/link-token", "banking.plaidLinkToken");
      expect(res.json.error).toBe("stubbed");
      expect(fetched[0]).toMatch(
        /^https:\/\/sandbox\.plaid\.com\/link\/token\/create .*"secret":"settings-secret"/,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("limits live bank connections to owners and admins", async () => {
    const { t, call } = await setupOwner();
    const invite = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      email: "casey@example.com",
      role: "accountant",
    });
    expect(invite.status).toBe(201);
    t.setCookie("");
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    const denied = await call("POST", "/api/banking/plaid/link-token", "banking.plaidLinkToken");
    expect(denied.status).toBe(403);
    // Accountants can still import statements.
    const content = "Date,Description,Amount\n2026-01-02,Coffee Shop,-4.50\n";
    expect(
      (await call("POST", "/api/banking/parse-preview", "banking.parsePreview", { content }))
        .status,
    ).toBe(200);
  });

  it("runs the expense categorizer", async () => {
    const { call } = await setupOwner();
    const stats = await call(
      "GET",
      "/api/apps/expense-categorizer/stats",
      "apps.expenseCategorizer.stats",
    );
    expect(stats.json.ok).toBe(true);
    const run = await call(
      "POST",
      "/api/apps/expense-categorizer/run",
      "apps.expenseCategorizer.run",
      { dryRun: true },
    );
    expect(run.json.dryRun).toBe(true);
    const test = await call(
      "POST",
      "/api/apps/expense-categorizer/test",
      "apps.expenseCategorizer.test",
      { merchant: "Coffee", amount: "4.50" },
    );
    expect(test.json.ok).toBe(true);
  });
});
