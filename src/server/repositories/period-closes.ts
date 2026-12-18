/**
 * Locked periods keep their numbers (#170).
 *
 * The books are derived from the transactions each time a report runs, so a transaction's posting
 * depends on settings as well as on the transaction: a tax's Recoverable setting and account, an
 * expense category's account, COGS flag, name and parent, the chart of accounts (role defaults) and
 * the business-wide recoverable default. The lock date stops the transactions of a closed period
 * from changing; this stops those settings from changing them too.
 *
 * When the books are locked (or the lock date moves forward), the settings of that moment are
 * recorded in `period_closes` for the newly locked dates. Postings dated in a locked period are
 * resolved with them (src/server/repositories/account-mapping.ts), so a later change to a setting
 * only affects the open period, as if each posting had been written to the ledger once. Moving the
 * lock date back reopens the dates after it, which use today's settings again; locking them again
 * records the settings of that moment.
 *
 * Each close covers the dates after the previous close, up to its `through` date.
 */
import { asc, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { periodCloses } from "../../db/schema";
import { loadCategorySettings, loadChart, loadTaxSettings } from "./account-mapping";
import type { PostingSettings } from "./account-mapping";
import { loadBusinessTaxRecoverable } from "./business-info";
import { financialLockDate } from "./lock-date";

/** Today's settings that decide how a transaction posts. */
export function capturePostingSettings(db: DatabaseClient): PostingSettings {
  return {
    recoverableByDefault: loadBusinessTaxRecoverable(db),
    taxes: loadTaxSettings(db),
    categories: loadCategorySettings(db),
    chart: loadChart(db),
  };
}

/**
 * Brings `period_closes` in line with the lock date: records today's settings for newly locked
 * dates, trims closes past a lock date that moved back, and removes them all when the books are
 * unlocked. Call it after the lock date changes; it does nothing when nothing changed.
 */
export function syncPeriodCloses(db: DatabaseClient): void {
  const lock = financialLockDate(db);
  const rows = db
    .select({ id: periodCloses.id, through: periodCloses.throughDate })
    .from(periodCloses)
    .orderBy(asc(periodCloses.throughDate), asc(periodCloses.id))
    .all();
  let covered = "";
  for (const row of rows) {
    if (!lock || covered >= lock || row.through <= covered) {
      // Reopened (or an empty range): today's settings apply to these dates again.
      db.delete(periodCloses).where(eq(periodCloses.id, row.id)).run();
      continue;
    }
    if (row.through > lock) {
      db.update(periodCloses).set({ throughDate: lock }).where(eq(periodCloses.id, row.id)).run();
      covered = lock;
    } else {
      covered = row.through;
    }
  }
  if (lock && covered < lock) {
    db.insert(periodCloses)
      .values({
        throughDate: lock,
        settingsJson: capturePostingSettings(db),
        createdAt: new Date().toISOString(),
      })
      .run();
  }
}
