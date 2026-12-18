# Recurring invoices

Recurring templates bill a client on a schedule, like FreshBooks recurring templates. Find them under **Invoices → Recurring Templates**.

Each template has:

- **A client, an amount and a line description.** Use `::month::`, `::year::` and `::day::` in the description, notes or terms to name the period. Offsets work too: `::month+1::`, `::year-1::`. They are filled in from each invoice's issue date, so "Hosting for ::month:: ::year::" becomes "Hosting for January 2027".
- **A frequency:** weekly, every 2 or 4 weeks, monthly, every 2 months, quarterly, every 6 months, yearly or every 2 years. Monthly and yearly templates keep their day of the month and clamp to short months: a template on the 31st bills on Feb 28.
- **A next issue date.** Early that morning (in the business time zone) the invoice is created, and the date moves on by the frequency.
- **What happens to each invoice:** either it's emailed to the client automatically (with the PDF attached if you choose) and marked sent, or it's saved as a draft for you to review and send.
- **Number of invoices:** stop after N invoices (the template is then marked completed), or leave it blank to bill until you stop it.
- **Payment due:** the number of days after issue that each invoice is due (30 by default).

**Generate Invoice Now** issues the next invoice immediately, as a draft dated today.

## Good to know

- **Email must be set up** (Settings → Email) for automatic sending. Without it, invoices are still created as drafts, and the failure is recorded so you can send them yourself.
- **No duplicates.** Each template and issue date is recorded before anything is created or sent, so a retry never bills or emails twice.
- **Catch-up.** If issue dates were missed (for example, you set a next date in the past), every missed invoice is created, but only the most recent one is emailed. A client never gets a burst of emails.
- **Locked books.** A missed date on or before the lock date (Settings → Accounting) is skipped, not back-dated into the closed period, as FreshBooks refuses anything dated on or before its lock date. The schedule still moves on, and a skipped date doesn't count toward the number of invoices. Retainers follow the same rule for missed periods. You get one notification listing every template and date skipped in that run (recurring invoices, retainers and recurring expenses together).
- **Pausing.** Set the status to Paused to stop issuing; set it back to Active to resume from the next issue date.
- **Moving from FreshBooks.** Imported templates arrive **Paused**, with FreshBooks' next issue date when it has one, so nothing is billed by both apps. When you're ready to move a client over, turn off their template in FreshBooks, then set the template to Active in Freshbos. A later re-import never changes a template you've set to Active.

## Charging a saved card or bank account automatically

Like FreshBooks AutoPay, a template can charge the client's saved card or bank account each time it issues an invoice. Tick **Charge the client's saved card automatically** on the template. Stripe must be set up first (Settings → Payments, and the webhook events listed in the [Stripe configuration](configuration.md#stripe)).

**How the card or bank account gets saved.** Payment details can't be copied from FreshBooks, so each client saves theirs once. While any of a client's templates has auto-bill on (Active or Paused), paying one of their invoices with **Pay now** also saves the card or bank account in Stripe for later charges. Stripe's checkout page tells the client it will be kept for future payments, and for a bank account it asks them to accept a debit mandate. The client's page in Freshbos then shows it (for example "Visa ending 4242, expires 04/30" or "Bank account ending 6789") with a **Remove** button.

Bank accounts work like FreshBooks' bank transfer AutoPay: ACH in the US, pre-authorized debit (PAD) in Canada and SEPA Direct Debit in Europe. Turn the ones you want on in your Stripe dashboard (Settings → Payment methods); Checkout offers them when the invoice's currency allows (USD for ACH, CAD or USD for PAD, EUR for SEPA). A PAD mandate is set up for sporadic debits, one per invoice. It is a business mandate for a client with an organization name and a personal one for an individual.

**What happens on the issue date.**

1. The invoice is created and the saved card or bank account is charged for it right away.
2. The invoice is emailed (or, for templates that make drafts, marked sent, because it has been charged).
3. Stripe confirms the charge through the webhook, and the payment is recorded on the invoice.

Until Stripe confirms, the client's invoice page says their card is being charged (or their bank account debited) and has no Pay button, so they can't pay twice. A bank debit takes a few business days to clear: the invoice stays pending until Stripe says it succeeded or failed, and the invoice page shows **AutoPay: … is being debited**.

**When a charge doesn't go through.** FreshBooks retries a failed recurring payment once, within 24 hours, and Freshbos does the same ([FreshBooks: How do recurring payments work?](https://support.freshbooks.com/hc/en-us/articles/115003957327)):

1. The card is declined, or a bank debit fails days later (insufficient funds, closed account). Nothing is charged. The client is emailed (**Failed Payment to** your business) and the invoice shows **AutoPay failed** with when it will be tried again. The client can still pay with the invoice's link meanwhile.
2. 24 hours later the same card or bank account is charged again.
3. If that fails too, the invoice is **declined**: retries stop, you and the client are emailed, and the invoice goes on with its usual pay link. Owners and admins can use **Retry payment** on the invoice to charge it again.

A charge is never retried when the bank wants the client to confirm the payment (they need to pay with the link), or when Stripe couldn't be reached and it isn't known whether the charge went through (check Stripe first). Before a retry charges anything it makes sure nothing is paid twice: the invoice must still have something due, the earlier charge must not have gone through (it is canceled in Stripe so it can't later), and a checkout the client opened for the invoice is closed first, or stops the retry if they already paid with it.

When the client has no saved card or bank account yet, you get a notification and the invoice goes out with its pay link; paying it online saves the card or bank account for next time.

The client emails go out in the client's language. Edit them in **Settings → Email → Email templates → Failed automatic payment**: its merge fields include `{{payment_method}}`, `{{reason}}`, `{{retry_date}}` and `{{next_step}}`, which is the translated sentence saying what happens next. Turn them off in **Settings → Notifications → Emails to clients**.

**Good to know.**

- Only one card or bank account is kept per client. Paying online again replaces it.
- **Remove** also removes it from the client's Stripe customer. A card you delete in Stripe is forgotten by Freshbos too, and so is a bank account whose debit mandate the client revokes.
- When issue dates were missed, only the most recent invoice is charged, the same rule as email.
- **Generate Invoice Now** never charges the card: it makes a draft for you to review.
- Templates imported from FreshBooks keep their auto-bill setting. Their clients save a card the first time they pay a Freshbos invoice online.
