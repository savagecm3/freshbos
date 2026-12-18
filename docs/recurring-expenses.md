# Recurring expenses

Recurring expenses record a cost you pay on a schedule (hosting, rent, a subscription), like
FreshBooks recurring expenses. Find them under **Expenses → Recurring Expenses**.

## Setting one up

Open **New Expense**, turn on **Make Recurring** under **Expense Settings**, and fill in the expense
as usual. Then choose:

- **Next Expense Date:** the date the next expense is created on.
- **How Often:** weekly, monthly, yearly, or **Custom** (every N days, weeks, months or years).
  Monthly and yearly keep the day of the month and clamp to short months: one on the 31st is
  created on Feb 28.
- **How Many?:** **Infinite** (until you stop it), a number of expenses, or until a date.

Early on each next expense date (in the business time zone), the expense is created with that date,
and the next date moves on. It's a normal expense: it shows in the Expenses list (with a recurring
icon), in reports, and can be billed to a client. Attach that period's receipt to it from the list.

## Editing and stopping

- **Edit** a recurring expense to change the expense or its schedule. Only the expenses still to
  come change; the ones already created stay as they are.
- **Pause** stops it; **Resume** carries on from the next expense date.
- **Delete** stops it for good. The expenses it already created stay.
- When it runs out (the number of expenses, or the last date), it's marked **Completed**. Give it a
  new next date or more expenses to start it again.

## Good to know

- **Who owns it.** Each expense is logged as the team member who set up the recurring expense.
  Employees see and change only their own recurring expenses, like their own expenses. When a
  member is removed from the team or archived, their recurring expenses are deleted, as in
  FreshBooks; the expenses already created stay. Suspending a member keeps them.
- **No duplicates.** Each recurring expense and date is recorded before the expense is created, so a
  retry never creates two.
- **Catch-up.** If dates were missed (for example, you set a next date in the past), every missed
  expense is created with its own date, up to 24 at a time.
- **Locked books.** A missed date on or before the lock date (Settings → Accounting) is skipped
  instead of being back-dated into the closed period, and doesn't count toward How Many. The next
  date still moves on. You get one notification listing what was skipped, together with any
  recurring invoices and retainers skipped in the same run.
- **Problems.** If an expense can't be created (say its category was deleted), the recurring expense
  is paused and the reason is shown in the list. Fix it and resume: the missed date is created then.
- **Moving from FreshBooks.** Recurring expenses (FreshBooks expense profiles) import **Paused**, with
  FreshBooks' next date when it has one, so an expense isn't recorded by both apps. When you're
  ready, delete it in FreshBooks, then resume it in Freshbos. Expenses FreshBooks created from it stay
  linked to it. A later re-import never changes the schedule of one you've resumed.
