# AI categorization

Freshbos can categorize expenses with a **decision model**. Decision models don't write text: they pick one answer from a list you give them, with a probability for each, which is exactly what categorization needs. They are fast (a few hundred milliseconds) and cost a fraction of a cent per thousand decisions.

The same provider can also read receipts: see [Receipt scanning and emailed receipts](receipts.md).

Set it up in **Settings → AI Categorization**: choose a provider (and enter its API key), then **Test on your data**. Saving a provider sends nothing.

## Turning on background categorization

Background categorization is **off** until you turn it on, because it sends your expenses to the provider:

1. Save a provider.
2. Run **Test on your data** and look at the results.
3. Under **Background categorization**, read what is sent and to whom, tick the acknowledgement and click **Turn on background categorization**.

Changing the provider turns it off again, so a new provider never receives expenses you didn't agree to send it. You can still categorize on demand at any time with **Categorize uncategorized now**. Over the API, set `autoCategorize: true` in `PUT /api/settings/ai`; a request that changes `provider` without it leaves background categorization off.

## How it works

1. Your own rules run first, as before: the built-in categorizer learns "this merchant → this category" from expenses you've categorized and keyword hints. That happens instantly on every import, with no AI.
2. With background categorization on, expenses the rules leave **Uncategorized** go to the decision model a few seconds after they're created by a bank sync, a statement upload, an import or by hand. With it off, they go only when you click **Categorize uncategorized now**.
3. The model picks one of **your** expense categories (or "none of these").
   - At or above your threshold (85% by default), the category is applied.
   - Below it, the expense waits in **Review suggestions**, where you accept, change or skip it.
4. Every category the AI sets, and every suggestion you accept or correct, becomes a rule. The next expense from that merchant is categorized locally, without asking the model again.

Each expense is sent to the model at most once.

## Providers

Every provider goes through one interface, [TanStack AI's `decide()`](https://tanstack.com/ai/latest/docs/evaluate/evaluate), so switching is a dropdown in Settings.

| Provider                  | Key                                                              | Models                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cloudflare Workers AI** | none: uses the Worker's `AI` binding and your Cloudflare account | `@cf/cloudflare/clef` (default), `@cf/cloudflare/clef-flash`; third-party models such as `typesafe/jev-1.14.0` go through AI Gateway and need AI Gateway credits |
| TypeSafe (Jev)            | TypeSafe API key                                                 | `jev-latest`                                                                                                                                                     |
| OpenAI Decisions          | OpenAI API key                                                   | `gpt-6-luna`                                                                                                                                                     |
| Google Gemini Decision    | Gemini API key                                                   | `gemini-decision-1`                                                                                                                                              |
| OpenRouter                | OpenRouter API key                                               | `~typesafe/jev-latest` and other decision models it routes                                                                                                       |

API keys are write-only: they're encrypted with `SETTINGS_ENCRYPTION_KEY` and never sent back to the browser.

**Test on your data** asks the model about recent expenses you categorized yourself (one per merchant) and shows how often it agrees with you, how many it would apply at your threshold, and how fast it is. Nothing is changed. Use it to compare providers and pick a threshold.

## Privacy

Only the merchant, the description (with card and account numbers removed), the amount, currency and date are sent. Client names, notes about clients and bank account details are never sent. Expenses your rules already categorize are never sent. With Cloudflare Workers AI, nothing leaves your Cloudflare account's inference.

## Local development

Workers AI has no local simulator, so `pnpm run dev` leaves remote bindings off and the Cloudflare provider reports that it isn't available locally. To try it against real Workers AI:

```sh
pnpm exec cf auth login
FRESHBOS_REMOTE_BINDINGS=1 pnpm run dev
# If your login has more than one Cloudflare account, also set CLOUDFLARE_ACCOUNT_ID.
```

The other providers work locally with their API keys.

## API

- `GET /api/expenses/ai/status`: settings state, counts, pending expenses, the last background error (cleared by any change to the AI settings).
- `POST /api/expenses/ai/run` `{ dryRun?, limit?, retryFailed? }`: categorize uncategorized expenses now.
- `POST /api/expenses/ai/test` `{ sampleSize? }`: the accuracy test.
- `GET /api/expenses/ai/suggestions?status=review|applied|accepted|rejected|none|failed`
- `POST /api/expenses/ai/suggestions/:expenseSourceId` `{ action: "accept" | "reject", categorySourceId? }`

These work on every expense in the business, so they're limited to roles that can see all expenses (not employees).

Code: `src/server/ai/decider.ts` (the provider interface), `src/server/ai/categorize.ts` (the categorizer and background job).
