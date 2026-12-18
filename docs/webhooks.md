# Webhooks

Webhooks tell another app when something changes in Freshbos: an invoice is created, a client is updated, an expense is deleted. Use them with Zapier, Make, n8n or your own code. They work like FreshBooks' webhooks: you pick the events per record type, and each event is a `POST` to your URL.

Owners and admins set them up in **Settings → Webhooks**.

## Set one up

1. Go to **Settings → Webhooks** and click **Add webhook**.
2. Paste the URL to send events to. It must be a public `https://` address (see [Which URLs are allowed](#which-urls-are-allowed)).
3. Tick the events to send, or **All events**.
4. Click **Add webhook**, then copy the **signing secret**. It's shown once. If you lose it, click **Roll secret** for a new one.
5. Click **Send test** to send a `webhook.test` event, and open **Deliveries** to see what was sent and what your URL answered.

## Events

Each record type has a `create`, `update` and `delete` event, named the way FreshBooks names them:

| Record              | Events                                                              |
| ------------------- | ------------------------------------------------------------------- |
| Invoices            | `invoice.create`, `invoice.update`, `invoice.delete`                |
| Estimates           | `estimate.create`, `estimate.update`, `estimate.delete`             |
| Clients             | `client.create`, `client.update`, `client.delete`                   |
| Payments            | `payment.create`, `payment.update`, `payment.delete`                |
| Credit notes        | `credit_note.create`, `credit_note.update`, `credit_note.delete`    |
| Recurring templates | `recurring.create`, `recurring.update`, `recurring.delete`          |
| Expenses            | `expense.create`, `expense.update`, `expense.delete`                |
| Expense categories  | `category.create`, `category.update`, `category.delete`             |
| Items               | `item.create`, `item.update`, `item.delete`                         |
| Taxes               | `tax.create`, `tax.update`, `tax.delete`                            |
| Projects            | `project.create`, `project.update`, `project.delete`                |
| Services            | `service.create`, `service.update`, `service.delete`                |
| Time entries        | `time_entry.create`, `time_entry.update`, `time_entry.delete`       |
| Bills               | `bill.create`, `bill.update`, `bill.delete`                         |
| Bill payments       | `bill_payment.create`, `bill_payment.update`, `bill_payment.delete` |
| Vendors             | `bill_vendor.create`, `bill_vendor.update`, `bill_vendor.delete`    |

Some things send more than one event:

- An online payment sends `payment.create` and `invoice.update` (the invoice's balance changed). A refund sends `payment.update` and `invoice.update`.
- Converting an estimate sends `estimate.update` and `invoice.create`. Invoices made by recurring templates, retainers and billed time send `invoice.create`.
- Sending, marking sent, archiving or restoring a record sends its `update` event.

Through the API, a webhook's `events` list also takes `invoice` (all three invoice events, as in FreshBooks) and `*` (every event).

## What's sent

A JSON `POST` with these headers:

| Header               | Value                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `Content-Type`       | `application/json`                                                                        |
| `Freshbos-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` (see [Check the signature](#check-the-signature)) |
| `Freshbos-Event`     | The event name, e.g. `invoice.create`                                                     |
| `Freshbos-Event-Id`  | The event's id. The same for every delivery of that event, including redeliveries.        |
| `Freshbos-Delivery`  | This delivery's id                                                                        |

And this body:

```json
{
  "id": "evt_6f1c…",
  "name": "invoice.create",
  "object": "invoice",
  "action": "create",
  "object_id": "inv-123",
  "user_id": "user-1",
  "created_at": "2027-01-15T14:03:22.418Z",
  "data": {
    "sourceId": "inv-123",
    "invoiceNumber": "0042",
    "organization": "Acme Inc.",
    "amount": "1200.00",
    "…": "…"
  }
}
```

`name` and `object_id` match FreshBooks' webhook fields. `user_id` is the team member who made the change (empty for changes made by Freshbos itself, such as a recurring invoice). `data` is the record as the [API](mcp.md#personal-access-tokens) returns it at the time of the change, so most steps don't need to fetch it again. For a `delete`, `data` is the deleted record if it's still kept (most records are), or `null`.

What `data` leaves out:

- FreshBooks' raw import data, and any field that looks like a credential (tokens, secrets, passwords, keys).
- Anything the person who set up the webhook couldn't open themselves. A webhook acts for the owner or admin who last saved it, with their role's permissions. If that person is removed or is no longer an owner or admin, the webhook stops sending (the Settings page says so). Saving the webhook again makes it act for you.

## Retries and the delivery log

A delivery succeeds when your URL answers with a `2xx` status within 10 seconds. Anything else is retried after 1 minute, 5 minutes, 30 minutes, 2 hours, 5 hours, 10 hours and 24 hours: eight attempts over about two days. Then it's marked failed.

Deliveries are sent by the database's background job (the Durable Object alarm), a moment after the change, so a slow or failing URL never slows down or fails the change itself.

Delivery is **at least once**: if a send is cut off, it's sent again. Use `Freshbos-Event-Id` (or `id` in the body) to ignore an event you've already handled.

**Deliveries** on each webhook shows the last 50: the event, the status, what your URL answered and the body that was sent. **Redeliver** sends an event again (with the same event id and body). The log keeps 30 days.

## Which URLs are allowed

To stop webhooks being used to reach private systems, a URL must:

- start with `https://` and use the standard port (443), with no user name or password in it;
- have a public host name, not `localhost`, a bare name like `intranet`, or a `.local`, `.internal`, `.lan` or similar name;
- not be, or resolve to, a private, loopback, link-local or reserved IP address (IPv4 or IPv6). The host name is looked up again before each delivery.

Redirects are never followed: a `3xx` answer fails the delivery. Use the final URL.

## Check the signature

Each delivery is signed with the webhook's secret so you know it came from your Freshbos and wasn't changed. The `Freshbos-Signature` header holds the time it was signed (`t`) and the signature (`v1`): the hex HMAC-SHA256, keyed with the secret, of the timestamp, a full stop and the raw request body (`<t>.<body>`).

To check it:

1. Split the header on `,` to get `t` and `v1`.
2. Compute HMAC-SHA256 of `` `${t}.${rawBody}` `` with your secret, as hex, and compare it to `v1` in constant time. Use the raw body as received: parsing and re-serialising the JSON changes it.
3. Refuse it if `t` is more than five minutes from now, so an old request can't be replayed.

Node.js:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyFreshbos(secret, header, rawBody) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Python:

```python
import hashlib, hmac, time

def verify_freshbos(secret: str, header: str, raw_body: bytes) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    t = int(parts.get("t", "0"))
    if abs(time.time() - t) > 300:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))
```

## Zapier

1. In Zapier, create a Zap and choose **Webhooks by Zapier** as the trigger, with the **Catch Hook** event. (Webhooks by Zapier needs a paid Zapier plan.)
2. Copy the webhook URL Zapier gives you (`https://hooks.zapier.com/hooks/catch/…`).
3. In Freshbos, add a webhook with that URL and the events you want, for example `invoice.create`.
4. Click **Send test** in Freshbos (or create a test record), then **Test trigger** in Zapier. The fields from the body, such as `data__invoiceNumber`, are now available to the Zap's next steps.

To check the signature in Zapier, use **Catch Raw Hook** instead, which gives you the raw body and headers, and add a **Code by Zapier** step with the Node.js check above. Most Zaps that only copy data somewhere skip this: keep the Zapier URL private, because anyone who has it can send to it.

To send events to more than one Zap, add a webhook for each.

## Make

1. In a Make scenario, add the **Webhooks** app with the **Custom webhook** trigger, click **Add**, name it and save. Copy the address (`https://hook.<region>.make.com/…`).
2. In Freshbos, add a webhook with that address and your events.
3. In Make, click **Run once**, then **Send test** in Freshbos. Make learns the data structure from the test event. Send a real event (create a test record) if you want Make to see the fields of `data` for that record type, and click **Redetermine data structure** on the webhook if you add events later.
4. To route different events, add a **Router** with filters on `name` (for example `name` equal to `invoice.create`).

To check the signature, turn on **Get request headers** in the webhook's advanced settings, and turn on JSON pass-through so the raw body is kept. Then compare in a step that can compute an HMAC (Make's `sha256` function takes a key: `sha256(t + "." + body; "hex"; secret)`).

## n8n

1. Add a **Webhook** node. Set **HTTP Method** to `POST` and **Respond** to **Immediately**.
2. Copy the **Production URL**. It has to be reachable from the internet over https: n8n Cloud is; a self-hosted n8n needs a public https address (a `localhost` or private address is refused).
3. In Freshbos, add a webhook with that URL and your events. Activate the workflow.
4. Use **Test URL** with **Listen for test event** and **Send test** in Freshbos while you build the workflow, then switch the Freshbos webhook to the production URL.
5. Add a **Switch** node on `{{ $json.body.name }}` to handle each event.

To check the signature, turn on the Webhook node's **Raw Body** option and add a **Code** node that runs the Node.js check above on the raw body, the `freshbos-signature` header and your secret (n8n lowercases header names).

## The API

Settings → Webhooks uses these endpoints, which you can also call with a personal access token from an owner or admin ([API & MCP](mcp.md#personal-access-tokens)):

| Method and path                                           | What it does                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------- |
| `GET /api/integrations/webhooks`                          | List webhooks                                                               |
| `POST /api/integrations/webhooks`                         | Add one: `{ "url", "events": [], "description"? }`. Answers the secret once |
| `PUT /api/integrations/webhooks/:id`                      | Change `url`, `events`, `description` or `active`                           |
| `DELETE /api/integrations/webhooks/:id`                   | Delete it and its delivery log                                              |
| `POST /api/integrations/webhooks/:id/roll-secret`         | New signing secret, answered once                                           |
| `POST /api/integrations/webhooks/:id/test`                | Send a `webhook.test` event                                                 |
| `GET /api/integrations/webhooks/:id/deliveries`           | The last 50 deliveries                                                      |
| `POST /api/integrations/webhook-deliveries/:id/redeliver` | Send a delivery's event again                                               |

## How it differs from FreshBooks

- FreshBooks sends only the event name and the record's id, and you fetch the record with its API. Freshbos also sends the record, filtered as described above.
- FreshBooks asks you to verify a new callback by echoing a code back to its API. Freshbos instead shows you the signing secret when you add the webhook, and lets you send a test event.
- FreshBooks signs with `X-FreshBooks-Hmac-SHA256` (base64 HMAC-SHA256 of the body). Freshbos signs with `Freshbos-Signature`, which adds a timestamp so old requests can't be replayed.

Signing secrets are stored encrypted when `SETTINGS_ENCRYPTION_KEY` is set ([Configuration](configuration.md)).
