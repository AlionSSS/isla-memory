/** Settle `operation`, but reject with the signal's reason as soon as it aborts. */
export function withAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    operation.then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** Re-run `run` on a fixed interval; a throwing tick is reported instead of killing the loop. */
export function startInterval(intervalMs: number, run: () => void, warning: string): () => void {
  const timer = setInterval(() => {
    try { run(); } catch { process.emitWarning(warning); }
  }, intervalMs).unref();
  return () => clearInterval(timer);
}

/**
 * Self-scheduled loop: run once after `initialDelay`, then re-arm with whatever delay `run`
 * returns, falling back to `defaultDelay` when a tick throws.
 */
export function startSelfScheduled(defaultDelay: number, initialDelay: number, run: () => number, warning: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      let next = defaultDelay;
      try { next = run(); } catch { process.emitWarning(warning); }
      schedule(next);
    }, delay).unref();
  };
  schedule(initialDelay);
  return () => clearTimeout(timer);
}
