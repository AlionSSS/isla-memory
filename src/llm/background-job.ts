/**
 * Scheduling skeleton shared by the delayed LLM workers (extraction, consolidation, social
 * semantic). Each worker keeps its own eligibility rules, batch selection and commit logic; only
 * the timer lifecycle, abort bookkeeping and the exponential retry table live here.
 */

export interface RetryEntry {
  readonly attempts: number;
  readonly after: number;
}

export interface RetryBackoff {
  /** `true` when the key has no pending backoff, or that backoff has already elapsed. */
  ready(key: string, now: number): boolean;
  /** Record one failure: bump the attempt count (capped) and push the next attempt out. */
  fail(key: string, now: number): void;
  /** Forget one key, e.g. after its batch succeeded. */
  reset(key: string): void;
  /** Forget every key, e.g. after a configuration change. */
  clear(): void;
  get(key: string): RetryEntry | undefined;
  list(): ReadonlyArray<readonly [string, RetryEntry]>;
}

/**
 * `min(capMs, 1_000 * 2 ** (attempts - 1))`, with the attempt counter capped at `maxAttempts`.
 * The constants are part of the observable retry behaviour and must stay literal.
 */
export function createRetryBackoff(options: { capMs?: number; maxAttempts?: number } = {}): RetryBackoff {
  const capMs = options.capMs ?? 300_000;
  const maxAttempts = options.maxAttempts ?? 10;
  const entries = new Map<string, RetryEntry>();
  return {
    ready: (key, now) => (entries.get(key)?.after ?? 0) <= now,
    fail: (key, now) => {
      const attempts = Math.min((entries.get(key)?.attempts ?? 0) + 1, maxAttempts);
      entries.set(key, { attempts, after: now + Math.min(capMs, 1_000 * 2 ** (attempts - 1)) });
    },
    reset: key => { entries.delete(key); },
    clear: () => { entries.clear(); },
    get: key => entries.get(key),
    list: () => [...entries.entries()],
  };
}

export interface BackgroundJobOptions {
  /** Re-read on every schedule; returning false leaves the loop idle until `restart()`. */
  readonly enabled: () => boolean;
  readonly intervalMs: () => number;
  /** One cycle. Rejections are reported as warnings unless the job was stopped mid-flight. */
  readonly run: (signal: AbortSignal) => Promise<void>;
  /** Prefix for the warning emitted when `run` throws unexpectedly. */
  readonly label?: string;
}

export interface BackgroundJob {
  /** Idempotent: a no-op while a timer is pending or a run is in flight. */
  start(): void;
  /** Cancels the timer and aborts the in-flight run; the loop stays stopped afterwards. */
  stop(): void;
  /** Aborts the in-flight run and schedules again, e.g. after a configuration change. */
  restart(): void;
  readonly stopped: boolean;
  readonly running: boolean;
}

export function createBackgroundJob({ enabled, intervalMs, run, label = 'Background job' }: BackgroundJobOptions): BackgroundJob {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;

  function schedule() {
    if (!stopped && !active && !timer && enabled()) {
      timer = setTimeout(() => { timer = undefined; void tick(); }, intervalMs()).unref();
    }
  }

  async function tick() {
    // Mirrors the previous early return: when the job became ineligible before its timer fired,
    // the loop halts here instead of rescheduling, and a later restart() is what revives it.
    if (stopped || !enabled()) return;
    const controller = new AbortController();
    active = controller;
    try {
      await run(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) process.emitWarning(`${label} failed: ${String(error)}`);
    } finally {
      active = undefined;
      schedule();
    }
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    active?.abort();
  }

  return {
    start: schedule,
    stop() { stopped = true; cancel(); },
    restart() { cancel(); schedule(); },
    get stopped() { return stopped; },
    get running() { return active !== undefined; },
  };
}
