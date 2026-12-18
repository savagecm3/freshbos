# Configuration

Everything is optional. Business details (name, address, currency, tax numbers, invoice defaults) are set in the app under Settings, not here.

## Environment variables and secrets

Configuration comes from the Worker's environment: plain settings as
`bindings.text()` entries under `env` in `cloudflare.config.ts`, secrets with
`pnpm exec cf workers secrets update NAME --type secret_text`, and `.dev.vars` for
local development (`pnpm run dev`). Every variable is optional and is validated
on the first request; an invalid value fails with a clear error in the Worker
logs (`pnpm exec cf observability tail --worker freshbos`).

| Variable                                                          | Kind   | Purpose                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                         | var    | Public URL, e.g. `https://books.example.com`. Used for links in emails, share links and Stripe redirects                                                                                                                                                                                    |
| `ENVIRONMENT`                                                     | var    | `development` locally (relaxes origin checks, shows error details). Anything else is production                                                                                                                                                                                             |
| `ALLOWED_ORIGINS`                                                 | var    | Extra origins allowed to call the API with credentials (comma separated)                                                                                                                                                                                                                    |
| `APP_EVENTS_RETENTION_DAYS`                                       | var    | Days to keep the activity log. Default 365, `0` keeps it forever. Changes to financial records (the audit trail) are kept at least 7 years (2,562 days) whatever this says, and the log's 100,000-row cap never removes them                                                                |
| `SETTINGS_ENCRYPTION_KEY`                                         | secret | 32+ characters. Encrypts secrets saved in Settings (SMTP password, API keys), live bank credentials and the FreshBooks import's client secret and tokens. Required to connect a bank through SimpleFIN or Plaid, and to connect FreshBooks in production                                    |
| `EMAIL_PROVIDER`                                                  | var    | `smtp` (default), `cloudflare`, `resend` or `postmark`. Overrides the choice in Settings → Email                                                                                                                                                                                            |
| `EMAIL_API_KEY`                                                   | secret | Resend API key or Postmark server token                                                                                                                                                                                                                                                     |
| `EMAIL_FROM` / `SMTP_FROM`                                        | var    | Sender address. Defaults to the business email in Settings                                                                                                                                                                                                                                  |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | secret | SMTP server. Can also be set in Settings → Email                                                                                                                                                                                                                                            |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                      | secret | Stripe Checkout ("Pay now") on the client portal, and charging saved cards for recurring invoices. Both are required, and Stripe must be switched on in Settings → Payments. Webhook: `/api/webhooks/stripe` (see [Stripe](#stripe) for the events). Can also be set in Settings → Payments |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`                                 | secret | Plaid bank feeds. Can also be set in Settings → Payments                                                                                                                                                                                                                                    |
| `PLAID_ENV`                                                       | var    | `sandbox` (default) or `production`                                                                                                                                                                                                                                                         |
| `PLAID_COUNTRY_CODES`                                             | var    | Countries for Plaid Link, comma separated (e.g. `US,CA`). Defaults to the business country                                                                                                                                                                                                  |
| `SIMPLEFIN_ALLOWED_HOSTS`                                         | var    | Hosts a SimpleFIN access URL may point at. Default `simplefin.org,*.simplefin.org`                                                                                                                                                                                                          |
| `FRESHBOS_ENCRYPTION_KEY`                                         | secret | Optional, 32+ characters. An older, separate key for bank credentials; when unset they use `SETTINGS_ENCRYPTION_KEY`                                                                                                                                                                        |
| `SETUP_TOKEN`                                                     | secret | 12+ characters. The first-run setup wizard asks for it. Without it, a deployed Worker asks for a one-time code printed to its log (`pnpm exec cf observability tail --worker freshbos`)                                                                                                     |
| `ADMIN_SEED_TOKEN`                                                | secret | 16+ characters. Enables `/api/admin/*`, used to load an imported database. Those endpoints don't exist without it                                                                                                                                                                           |

## Audit trail retention

Every change to an invoice, estimate, payment, credit, expense, bill, bill payment, journal entry,
other income, tax payment or time entry is kept in the activity log with the values before and
after, who made it (a team member, or "System" / the integration for automatic changes) and when.
These entries are kept for **at least 7 years** (2,562 days), the longest of the CRA's six years
and the IRS's seven years for business records. A larger `APP_EVENTS_RETENTION_DAYS` keeps them
longer, and `0` keeps them forever. Routine activity (sign-ins, emails sent, settings changes) still
follows `APP_EVENTS_RETENTION_DAYS` and the 100,000-row cap. Backups include the whole log.

## Email

Choose a provider in Settings → Email (or with `EMAIL_PROVIDER`).

- **SMTP** works with almost any email provider (Gmail, Fastmail, Amazon SES,
  Mailgun, SendGrid, Postmark, Resend…). It runs on Workers through Cloudflare
  TCP sockets, on port 587 (STARTTLS) or 465 (TLS); Cloudflare blocks port 25.
- **Cloudflare Email Service** sends through the Worker's `EMAIL` binding, with
  no API key. Onboard your From address's domain in the Cloudflare dashboard
  under Email Service → Email Sending (it must use Cloudflare DNS). Sending to
  customers needs the Workers Paid plan.
- **Resend** or **Postmark** over their HTTP APIs, with `EMAIL_API_KEY` or the
  key entered in Settings.

Without any email configuration, sending is disabled and the app says so;
nothing is marked as sent.

### Email templates

Settings → Email → Email templates has a template for every email sent to
clients: invoices, estimates and proposals, statements, payment reminders,
payment receipts, credits, refunds, replies to client comments and client
account invites. Each has a subject, message, signature and reply-to, and lists
the merge fields it takes (`{{client_first_name}}`, `{{amount_paid}}`…).

- A subject or message left empty sends the built-in text, translated into the
  client's language. Text you write is sent as written.
- The signature and reply-to fall back to the ones at the top of Settings →
  Email (and the reply-to to the From address).
- Share links and sign-in links are put into the email when it's sent but left
  out of the copy kept in Sent Emails, so nobody can open a client's documents
  from the log.

Which notification emails go out (to you and to clients) is set in Settings →
Notifications. Credit and credit refund emails are sent when you tick "Email the
client" on them.

## Stripe

Payments are recorded only from Stripe's signed webhook. In the Stripe
dashboard, add a webhook endpoint at `<APP_URL>/api/webhooks/stripe` and send it
these events:

| Event                                      | Used for                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `checkout.session.completed`               | "Pay now" payments, and saving the card or bank account of clients on automatic billing |
| `checkout.session.async_payment_succeeded` | "Pay now" payments that clear later (bank debits)                                       |
| `payment_intent.succeeded`                 | Saved cards and bank accounts charged for recurring invoices (bank debits clear later)  |
| `payment_intent.payment_failed`            | An automatic charge that failed after Stripe accepted it (starts the retry)             |
| `payment_method.detached`                  | A saved card removed in Stripe, so Freshbos stops charging it                           |
| `mandate.updated`                          | A client revoked a bank debit mandate, so Freshbos stops debiting the account           |
| `charge.refunded`                          | Refunds, including ones made in the Stripe dashboard                                    |
| `refund.updated`                           | A refund that finishes, or fails, after it was started                                  |

A standard secret key (`sk_live_…`) can do everything. With a restricted key
(`rk_live_…`), give it **Write** on Checkout Sessions, Customers,
PaymentIntents, PaymentMethods and Refunds, and **Read** on Charges (a saved
bank account's mandate is read from its payment's charge). "Pay now" alone needs
only Checkout Sessions.

Owners and admins can refund a Stripe payment, in full or in part, from the
invoice's payments or the Payments list (**Refund**). The payment's amount drops
by what was refunded and the invoice goes back to Partially Paid, Sent or
Overdue, as in FreshBooks.

Saved cards and bank accounts stay in Stripe. Freshbos keeps Stripe's customer
and payment method IDs, plus the card brand and expiry or the bank's name, the
last 4 digits, and a bank account's mandate ID, so you can see what is on file.
A failed automatic charge is retried once, 24 hours later. See
[docs/recurring-invoices.md](recurring-invoices.md#charging-a-saved-card-or-bank-account-automatically).

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

### Charge card (virtual terminal)

Like FreshBooks Advanced Payments, owners and admins can charge a card the client gave them from an
invoice (**More Actions → Charge Card**), and tick **Save this card** to use it for AutoPay. Add your
Stripe **publishable key** (`pk_live_…` or `pk_test_…`) in Settings → Payments to turn it on. The card
is typed into Stripe's own field (Stripe Elements, loaded from `js.stripe.com`) and goes straight
to Stripe: Freshbos makes the PaymentIntent and records the payment once Stripe says it succeeded
(the `payment_intent.succeeded` webhook, or the confirmation right after the charge). With a
restricted key this uses the same permissions as above (PaymentIntents, Customers).

## PayPal

Clients can pay an invoice with PayPal as well as by card or bank account through Stripe. When both
are on, they choose on the invoice page. PayPal uses its Orders v2 REST API.

1. In the [PayPal Developer Dashboard](https://developer.paypal.com/dashboard/), under Apps &
   Credentials, create an app (or open yours) and copy its **client ID** and **secret**. Use the
   Sandbox tab for test payments and the Live tab for real ones.
2. In the app, add a webhook for `<APP_URL>/api/webhooks/paypal` with these events:

| Event                       | Used for                                                                     |
| --------------------------- | ---------------------------------------------------------------------------- |
| `CHECKOUT.ORDER.APPROVED`   | Capturing a payment the client approved but didn't come back to the page for |
| `PAYMENT.CAPTURE.COMPLETED` | Recording a payment, including one PayPal finished later (an eCheck)         |
| `PAYMENT.CAPTURE.REFUNDED`  | Refunds made in PayPal                                                       |
| `PAYMENT.CAPTURE.REVERSED`  | Payments PayPal took back                                                    |

3. In Freshbos, Settings → Payments → PayPal: turn it on and paste the client ID, the secret and the
   webhook's **ID**, and pick Sandbox or Live. The secret is write-only and is encrypted with
   `SETTINGS_ENCRYPTION_KEY`, like the Stripe key. PayPal is offered only when all three are set:
   every webhook is checked with PayPal's verify-webhook-signature API, which needs the webhook ID.

A PayPal payment is recorded as a **PayPal** payment, with PayPal's fee and net amount on its
online order. A tip goes to Other Income, as with Stripe. Owners and admins refund it from the
payment (**Refund**), in full or in part. A payment in a finished bank reconciliation or in locked
books can't be refunded, the same rule as Stripe.

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

## Install as an app and push notifications

Freshbos is a Progressive Web App: open it on a phone or computer and install it (iPhone and iPad: Share → Add to Home Screen; Chrome, Edge and Android: Install app). The app's service worker keeps only the app shell (scripts, styles, icons) on the device. API responses, client links and files are never cached.

Push notifications need nothing to set up. The first time someone opens Your account, Freshbos makes a VAPID key pair and keeps it in the database (the private key is encrypted with `SETTINGS_ENCRYPTION_KEY` when it's set). Each person turns notifications on per device under **Your account → Push notifications** and can send a test. The account owners' devices get the same events as the owner emails in **Settings → Notifications**, following each event's switch; they don't need email to be set up. On iPhone and iPad, push works only in the installed app (iOS 16.4 or later). `APP_URL` should be set so the push service has a contact address for this server.

Backups leave out the push keys and devices: after a restore, turn notifications on again on each device.
