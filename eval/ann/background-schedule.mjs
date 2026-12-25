import { setTimeout as delay } from 'node:timers/promises';

const sameStamp = (a, b) => a?.generation === b.generation && a?.sequence === b.sequence;

// One offline scheduling run for a known dirty index. The writer still validates publication.
export async function runBackgroundSchedule({ readStamp, rebuild, signal,
  now = () => performance.now(), sleep = (ms, signal) => delay(ms, undefined, { signal }),
  quietMs = 500, pollMs = 100, backoffMs = 500, maxBackoffMs = 4_000,
  maxAttempts = 3, budgetMs = 360_000 }) {
  if (![quietMs, pollMs, backoffMs, maxBackoffMs, maxAttempts, budgetMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      maxBackoffMs < backoffMs || budgetMs > 2 ** 31 - 1) throw new RangeError('Invalid ANN scheduling budget');

  const deadline = now() + budgetMs;
  let observed;
  let quietSince;
  let retryAt = -Infinity;
  let attempts = 0;
  let lastResult;
  const finish = status => ({ status, attempts, lastResult });

  for (;;) {
    if (signal?.aborted) return finish('cancelled');
    if (deadline - now() < 1) return finish('budget-exhausted');
    const stamp = readStamp();
    const time = now();
    const remainingMs = Math.floor(deadline - time);
    if (remainingMs < 1) return finish('budget-exhausted');
    if (!sameStamp(observed, stamp)) {
      observed = stamp;
      quietSince = time;
    }
    const readyAt = Math.max(quietSince + quietMs, retryAt);
    if (time < readyAt) {
      try { await sleep(Math.min(pollMs, Math.ceil(readyAt - time), remainingMs), signal); }
      catch (error) {
        if (signal?.aborted && error?.name === 'AbortError') return finish('cancelled');
        throw error;
      }
      continue;
    }

    attempts++;
    lastResult = await rebuild({ signal, remainingMs });
    switch (lastResult.status) {
      case 'published': case 'row-limit': case 'timeout': case 'cancelled': return finish(lastResult.status);
      case 'stale': observed = undefined; break; // A conflicting write starts a fresh quiet window.
      case 'busy': break;
      default: throw new Error(`Unexpected ANN rebuild result: ${lastResult.status}`);
    }
    if (signal?.aborted) return finish('cancelled');
    if (attempts === maxAttempts) return finish('retry-limit');
    retryAt = now() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
  }
}
