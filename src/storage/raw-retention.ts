import type Database from 'better-sqlite3';
import { startInterval } from '../common/async.js';
import { episodeRetentionDefaults } from '../config/config.js';
import type { MemoryCoreConfig, Scope } from '../types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60_000;

export function createRawRetention(db: Database.Database, getConfig: () => MemoryCoreConfig = () => ({})) {
  const limits = () => ({ ...episodeRetentionDefaults, ...getConfig().episodeRetention });
  db.exec('CREATE TEMP TABLE raw_retention_victims (rowid INTEGER PRIMARY KEY)');
  const state = db.prepare<[], { rowCount: number; expiredThrough: number }>(`
    SELECT row_count AS rowCount, expired_through AS expiredThrough FROM raw_retention_state WHERE singleton = 1`);
  const markExpired = db.prepare<[number]>(`UPDATE raw_retention_state SET expired_through = ? WHERE singleton = 1`);
  const expiredRaw = db.prepare<[number]>('SELECT 1 FROM raw_episodes WHERE timestamp <= ? LIMIT 1');
  const expiredReceipt = db.prepare<[number]>('SELECT 1 FROM raw_retention_receipts WHERE timestamp <= ? LIMIT 1');
  const selectExpired = db.prepare<[number]>(`INSERT INTO raw_retention_victims
    SELECT rowid FROM raw_episodes WHERE timestamp <= ?`);
  const selectOverflow = db.prepare<[number]>(`INSERT INTO raw_retention_victims
    SELECT rowid FROM raw_episodes ORDER BY timestamp, rowid LIMIT ?`);
  const hasReceipt = db.prepare<[Scope, string, string]>(`SELECT 1 FROM raw_retention_receipts
    WHERE scope = ? AND chat_id = ? AND message_id = ?`);
  // Start with the victim rowids so steady-state overflow does not scan the entire raw store.
  const remember = db.prepare(`INSERT INTO raw_retention_receipts(scope, chat_id, message_id, timestamp)
    SELECT r.scope, r.chat_id, r.message_id, r.timestamp FROM raw_retention_victims v
    CROSS JOIN raw_episodes r ON r.rowid = v.rowid`);
  const clearExpiredReceipts = db.prepare<[number]>('DELETE FROM raw_retention_receipts WHERE timestamp <= ?');
  const countSkipped = db.prepare<[number]>(`INSERT INTO extraction_cursors(scope, chat_id, skipped_count, updated_at)
    SELECT r.scope, r.chat_id, count(*), ? FROM raw_retention_victims v
    CROSS JOIN raw_episodes r ON r.rowid = v.rowid LEFT JOIN extraction_cursors c ON c.scope = r.scope AND c.chat_id = r.chat_id
    WHERE r.recalled = 0 AND r.rowid > coalesce(c.last_extracted_rowid, 0)
    GROUP BY r.scope, r.chat_id ON CONFLICT(scope, chat_id) DO UPDATE SET
    skipped_count = skipped_count + excluded.skipped_count`);
  const remove = db.prepare('DELETE FROM raw_episodes WHERE rowid IN (SELECT rowid FROM raw_retention_victims)');
  const clear = db.prepare('DELETE FROM raw_retention_victims');
  const isVictim = db.prepare<[number | bigint]>('SELECT 1 FROM raw_retention_victims WHERE rowid = ?');

  const cutoffFor = (now: number) => Math.max(state.get()!.expiredThrough, now - limits().maxDays * DAY_MS);
  const expire = db.transaction((cutoff: number, now: number) => {
    selectExpired.run(cutoff);
    countSkipped.run(now);
    remove.run();
    clear.run();
    clearExpiredReceipts.run(cutoff);
    markExpired.run(cutoff);
  });
  // A timestamp-ordered eviction need not be a prefix of the rowid-ordered extraction queue.
  // Count only the removed pending rows; never advance the cursor past a surviving row.
  function trim(now: number, inserted?: number | bigint): boolean {
    const overflow = state.get()!.rowCount - limits().maxRowsPerBot;
    if (overflow <= 0) return true;
    selectOverflow.run(overflow);
    const retained = inserted === undefined || !isVictim.get(inserted);
    remember.run();
    countSkipped.run(now);
    remove.run();
    clear.run();
    return retained;
  }
  const limitExisting = db.transaction((now: number) => trim(now));

  function sweep(now = Date.now()) {
    const cutoff = cutoffFor(now);
    if (expiredRaw.get(cutoff) || expiredReceipt.get(cutoff)) expire(cutoff, now);
    return cutoff;
  }

  return {
    sweep,
    hasReceipt: (scope: Scope, chatId: string, messageId: string) => Boolean(hasReceipt.get(scope, chatId, messageId)),
    // This operation is part of the same transaction as the corresponding raw insert.
    trimAfterInsert: (now: number, rowid: number | bigint) => trim(now, rowid),
    /** Re-apply the configured caps after a config change lowered them. */
    applyLimits(now = Date.now()) { limitExisting(now); },
    start() {
      const now = Date.now();
      sweep(now);
      limitExisting(now);
      return startInterval(SWEEP_INTERVAL_MS, () => { sweep(); }, 'Could not apply raw episode retention');
    },
  };
}
