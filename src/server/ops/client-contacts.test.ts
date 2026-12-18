/**
 * Client contacts can be edited and deleted (the client page's Contacts tab), as in FreshBooks.
 * Was a gap: PUT answered 400 "not supported" and DELETE answered 200 but kept the contact.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let clientId: string;

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  clientId = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." })).json
    .data.sourceId;
});

afterAll(() => t?.close());

async function addContact() {
  const res = await t.request("POST", "/api/resources/clientContacts", {
    clientSourceId: clientId,
    firstName: "Jane",
    lastName: "Doe",
    email: "jane@example.com",
    phone: "555-0100",
  });
  expect(res.status).toBe(201);
  return res.json.data.sourceId as string;
}

const contactsOfClient = async () =>
  (await t.request("GET", `/api/resources/clients/${clientId}`)).json.data.contacts as Array<
    Record<string, unknown>
  >;

describe("client contacts", () => {
  it("updates a contact's name, email and phone", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      firstName: "Janet",
      email: "janet@example.com",
      phone: "555-0199",
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({
      sourceId: id,
      clientSourceId: clientId,
      firstName: "Janet",
      lastName: "Doe",
      email: "janet@example.com",
      phone: "555-0199",
      isPrimary: false,
    });
    expect((await contactsOfClient()).find((c) => c.sourceId === id)?.email).toBe(
      "janet@example.com",
    );
  });

  it("refuses to blank out a contact entirely", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      firstName: "",
      lastName: "",
      email: "",
    });
    expect(res.status).toBe(400);
  });

  it("keeps the contact on its client", async () => {
    const id = await addContact();
    const res = await t.request("PUT", `/api/resources/clientContacts/${id}`, {
      clientSourceId: "some-other-client",
      firstName: "Moved",
    });
    expect(res.json.data.clientSourceId).toBe(clientId);
  });

  it("deletes a contact", async () => {
    const id = await addContact();
    expect((await t.request("DELETE", `/api/resources/clientContacts/${id}`)).status).toBe(200);
    expect((await t.request("GET", `/api/resources/clientContacts/${id}`)).status).toBe(404);
    expect((await contactsOfClient()).some((c) => c.sourceId === id)).toBe(false);
    const list = (await t.request("GET", "/api/resources/clientContacts")).json.data as Array<
      Record<string, unknown>
    >;
    expect(list.some((c) => c.sourceId === id)).toBe(false);
  });
});
