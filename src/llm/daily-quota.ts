import type Database from 'better-sqlite3';

const DAY_MS = 86_400_000;

export interface DailyLlmQuota {
  usedToday(now?: number): number;
  canTake(now: number, cap: number): boolean;
  take(now: number, cap: number): boolean;
}

/**
 * Shared daily background LLM call quota stored in `system_meta`.
 * Stage 1 episodic segmentation, Stage 2 real-time semantic extraction/resolution,
 * and Stage 2 periodic global reflection all share this single `triggers.dailyMaxLlmCalls` cap.
 */
export function createDailyLlmQuota(db: Database.Database): DailyLlmQuota {
  const quotaDay = db.prepare<[], number>(`
    SELECT CAST(value AS INTEGER) FROM system_meta WHERE key = 'extraction_llm_day'
  `).pluck();
  const quotaUsed = db.prepare<[], number>(`
    SELECT CAST(value AS INTEGER) FROM system_meta WHERE key = 'extraction_llm_used'
  `).pluck();
  const putMeta = db.prepare<[string, string]>(`
    INSERT INTO system_meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  function usedToday(now = Date.now()): number {
    const today = Math.floor(now / DAY_MS);
    return quotaDay.get() === today ? (quotaUsed.get() ?? 0) : 0;
  }

  function canTake(now: number, cap: number): boolean {
    return cap <= 0 || usedToday(now) < cap;
  }

  const takeTx = db.transaction((now: number, cap: number): boolean => {
    if (cap <= 0) return true;
    const used = usedToday(now);
    if (used >= cap) return false;
    putMeta.run('extraction_llm_day', String(Math.floor(now / DAY_MS)));
    putMeta.run('extraction_llm_used', String(used + 1));
    return true;
  });

  return {
    usedToday,
    canTake,
    take(now: number, cap: number): boolean {
      return takeTx(now, cap);
    },
  };
}
