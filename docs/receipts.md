# Receipt scanning and emailed receipts

Freshbos can read receipts for you, like FreshBooks' [receipt scanning](https://support.freshbooks.com/hc/en-us/articles/4411170164109-How-do-I-scan-my-expense-receipts): upload a photo or PDF of a receipt and the merchant, date, total, tax and currency are filled in for you to check. Team members can also email receipts to an address and find them waiting in Expenses.

Both are optional. With AI off, uploading a receipt works as before (you type the details in), and emailed receipts land in **Expenses → Uploads** for you to turn into expenses.

## Receipt scanning

1. In **Settings → AI**, choose a provider and save it. Receipt scanning uses the same provider and API key as [AI categorization](ai-categorization.md).
2. Under **Receipt scanning**, read what is sent and to whom, tick the acknowledgement and click **Turn on receipt scanning**.
3. In **Expenses**, use **Create Expense from Receipt** (or open a document in **Uploads**). Freshbos reads the receipt as soon as you pick it and fills in the merchant, date, amount, currency, the tax and a category. Check them, then click **Create Expense**.

The whole receipt image or PDF is sent to the provider. Changing the provider turns receipt scanning off again, so a new provider never receives receipts you didn't agree to send it.

| Provider                  | Receipt model (default)                                                                                                                                                                                                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cloudflare Workers AI** | [`@cf/meta/llama-4-scout-17b-16e-instruct`](https://developers.cloudflare.com/workers-ai/models/llama-4-scout-17b-16e-instruct/): vision, JSON mode, zero data retention. PDFs are turned into text first with Workers AI [Markdown Conversion](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/). No API key. |
| OpenAI                    | `gpt-5.4-mini`                                                                                                                                                                                                                                                                                                                           |
| Google Gemini             | `gemini-3.5-flash`                                                                                                                                                                                                                                                                                                                       |
| OpenRouter                | `openai/gpt-5.4-mini`                                                                                                                                                                                                                                                                                                                    |
| TypeSafe (Jev)            | Not available: Jev is a decision model and can't read images. Choose another provider for receipts.                                                                                                                                                                                                                                      |

To use another model, set `receiptModel` with `PUT /api/settings/ai` (for example `{ "receiptModel": "gpt-5.5" }`); an empty string goes back to the default.

PDF, JPEG, PNG, GIF and WebP receipts up to 8 MB are read. HEIC photos (iPhone) are stored but not read: export them as JPEG first.

The category comes from your own rules first (the merchant you used last time), then from AI categorization when it is set up and at least as sure as your threshold.

### Scanning bills

Bills are read the same way. In **Bills → New Bill → Upload Bill**, pick the vendor's bill (PDF or photo): Freshbos reads the vendor, bill number, issue and due dates, total, tax and currency into the form, and attaches the document to the bill when you save it. It uses the same provider, model and opt-in as receipt scanning, so a bill is only sent to the provider once receipt scanning is turned on. With scanning off, the document is still attached and you type the details in. FreshBooks does the same with uploaded bills ([bills](https://support.freshbooks.com/hc/en-us/articles/47004841164173)).

## Emailing receipts in

Team members forward or send receipts to one address, for example `receipts@books.example.com`. Each PDF or image attached becomes:

- a **draft** for the person who sent it, when receipt scanning is on and a total could be read. It's listed under **Receipts to review** on the Expenses page with a **Review** badge. Open it, check what was read, and **Save Expense** to create the expense, or **Discard** it (the file stays in Uploads);
- otherwise a document in **Expenses → Uploads**, to turn into an expense with **Create Expense**.

A draft is not an expense. It doesn't reach the ledger, reports, the tax summary, bank matching or expense webhooks until it's saved. Saving checks the lock date (Settings → Accounting) at that moment, so a receipt dated in a locked period can't be saved into it. Employees see, save and discard only their own drafts. Discarding a draft doesn't need the Delete Records permission, because a draft was never in the books.

FreshBooks puts [emailed receipts in Uploads](https://support.freshbooks.com/hc/en-us/articles/4411170164109-How-do-I-scan-my-expense-receipts) to review in the same way: nothing is in the books until you create the expense.

Only mail from an **active team member** who can add expenses is accepted, matched on the `From:` address (their sign-in email). Everything else is refused with a bounce. Freshbos also refuses:

- mail that fails DMARC (read from the `Authentication-Results` header Cloudflare's mail server adds), so nobody can send receipts as a team member by forging the `From:` address. Send receipts from your own mailbox; most providers (Gmail, Outlook, iCloud and domains with SPF and DKIM set up) pass;
- messages over 20 MB, attachments over 10 MB, and more than 10 attachments per message (the rest are skipped);
- messages without a PDF or image attachment. Receipts that only exist as the email's text (no attachment) aren't read yet: print them to PDF and attach that;
- mail to any other address than `RECEIPTS_EMAIL`, when it is set.

The same message (by `Message-ID`) is only processed once.

### Setup

Emailed receipts use [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/), which is free. The domain receiving the receipts must use Cloudflare DNS (it can be the same domain Freshbos runs on).

1. In the Cloudflare dashboard, open your domain → **Email** → **Email Routing** and enable it. Cloudflare adds the MX and SPF records it needs.
2. Under **Routing rules**, create a custom address (for example `receipts@books.example.com`), choose the action **Send to a Worker** and pick your Freshbos Worker (`freshbos`, or the name you deployed under).
3. Optional but recommended: set the address as a variable so mail to other addresses routed to the Worker (a catch-all rule, say) is refused. Add `RECEIPTS_EMAIL: bindings.text("receipts@books.example.com")` to `env` in `cloudflare.config.ts`, or set it in the dashboard (Worker → Settings → Variables), then deploy.
4. Tell your team the address. Each member sends from the email they sign in with.

Nothing needs adding to `cloudflare.config.ts` for the Worker to receive mail: the `email()` handler in `src/server.ts` is part of every deploy.

To check it, send a receipt from your own sign-in address. A rejected message bounces with the reason; accepted ones show up in **Expenses** (or **Uploads**) within a few seconds. **Email → Email Routing → Activity log** in the dashboard shows each message and whether the Worker handled or rejected it.

### Local development

`pnpm run dev` can simulate incoming mail: open [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) at `/cdn-cgi/local/explorer` and send a test email under **Email Routing**, or post a raw message (an `.eml` file with an attachment) to the local email endpoint. DMARC isn't checked in development, because the simulated message has no `Authentication-Results` header.

```sh
curl -X POST 'http://localhost:5173/cdn-cgi/local/email?from=jane@example.com&to=receipts@books.example.com' \
  --data-binary @receipt.eml
```

The `From:` header of the message must be a team member of your local install. Without remote bindings the receipt lands in Uploads, since Workers AI doesn't run locally (see [AI categorization → Local development](ai-categorization.md#local-development)).

## API

- `GET /api/expenses/scan-receipt`: whether scanning is available, and if not, why.
- `POST /api/expenses/scan-receipt` `{ fileSourceId }`: reads an uploaded file (from `POST /api/files/upload`) and returns `{ scanned: true, fields: { vendor, date, total, tax, taxName, currency }, category }`, or `{ scanned: false, reason }`. Nothing is saved.
- `POST /api/bills/uploads` (multipart `file`): stores a vendor's bill to scan, not yet attached to a bill. Returns `{ data: { sourceId } }`.
- `POST /api/bills/scan` `{ fileSourceId }`: reads a bill uploaded with `POST /api/bills/uploads` and returns `{ scanned: true, fields: { vendor, billNumber, date, dueDate, total, tax, taxName, currency } }`, or `{ scanned: false, reason }`. Nothing is saved. Other uploads (receipts, invoice attachments) answer 404.
- `POST /api/bills/:id/files/:fileSourceId` attaches that upload to the saved bill. `GET /api/bills/:id/files` lists a bill's documents, `GET` and `DELETE /api/bills/:id/files/:fileSourceId` open and remove one, and `POST /api/bills/:id/files` uploads one straight to the bill.

Bill documents follow the Bills permission: a role with Bills but not Expenses can upload, scan, view and remove them, and a role without Bills can't open them, even through `/api/files`.

Code: `src/server/ai/receipt-scan.ts` (reading receipts), `src/server/receipts/email-handler.ts` (the Worker's `email()` handler), `src/server/receipts/inbox.ts` (turning an email into expenses).
