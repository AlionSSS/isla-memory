import type { IReranker, RerankerCandidate, RerankerConfig } from '../types.js';

export const defaultRerankerCandidateLimit = 20;
export const defaultRerankerTimeoutMs = 5_000;

const rerankerIdentities = new WeakMap<IReranker, object>();

export function isRerankerEnabled(config: RerankerConfig | undefined): config is IReranker {
  return config !== undefined && !('mode' in config);
}

export function rerankerIdentity(reranker: IReranker): object | undefined {
  return rerankerIdentities.get(reranker);
}

export function checkReranker(config: RerankerConfig, allowExternal: boolean): void {
  if ('mode' in config) {
    if (config.mode === 'disabled') return;
    throw new TypeError('Unknown reranker mode');
  }
  if (config.destination !== 'local' && config.destination !== 'external') {
    throw new TypeError('Reranker must declare a local or external destination');
  }
  if (typeof config.rerank !== 'function') {
    throw new TypeError('Reranker requires a rerank function');
  }
  if (config.candidateLimit !== undefined && (!Number.isInteger(config.candidateLimit) ||
      config.candidateLimit < 1 || config.candidateLimit > 100)) {
    throw new RangeError('Reranker candidateLimit must be an integer between 1 and 100');
  }
  if (config.requestTimeoutMs !== undefined && (!Number.isInteger(config.requestTimeoutMs) ||
      config.requestTimeoutMs < 1 || config.requestTimeoutMs > 2_147_483_647)) {
    throw new RangeError('Reranker requestTimeoutMs must be a positive integer timeout');
  }
  if (config.dispose !== undefined && typeof config.dispose !== 'function') {
    throw new TypeError('Reranker dispose must be a function');
  }
  if (config.destination === 'external' && !allowExternal) {
    throw new Error('External reranker requires explicit permission');
  }
}

export function normalizeRerankerConfig(config: RerankerConfig, allowExternal: boolean): RerankerConfig {
  checkReranker(config, allowExternal);
  if ('mode' in config) return { mode: 'disabled' };
  const normalized: IReranker = Object.freeze({
    destination: config.destination,
    ...(config.candidateLimit === undefined ? {} : { candidateLimit: config.candidateLimit }),
    ...(config.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: config.requestTimeoutMs }),
    rerank: config.rerank.bind(config),
    ...(config.dispose ? { dispose: config.dispose.bind(config) } : {}),
  });
  rerankerIdentities.set(normalized, config);
  return normalized;
}

export async function rerankCandidates(
  reranker: IReranker,
  input: {
    readonly queries: readonly string[];
    readonly candidates: readonly RerankerCandidate[];
    readonly topK: number;
  },
  signals: {
    readonly engineClosing: AbortSignal;
    readonly rerankerEpoch: AbortSignal;
    readonly caller?: AbortSignal;
  },
): Promise<Map<string, number> | undefined> {
  signals.caller?.throwIfAborted();
  if (signals.engineClosing.aborted || signals.rerankerEpoch.aborted || input.candidates.length === 0) {
    return undefined;
  }
  const timeoutMs = reranker.requestTimeoutMs ?? defaultRerankerTimeoutMs;
  // Use a ref'd timer instead of AbortSignal.timeout() so Node 22 does not exit
  // the event loop before the timeout settles when no other handle is active.
  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(
    () => timeoutController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    timeoutMs,
  );
  const signal = AbortSignal.any([
    signals.engineClosing,
    signals.rerankerEpoch,
    timeoutController.signal,
    ...(signals.caller ? [signals.caller] : []),
  ]);

  let result: readonly unknown[];
  try {
    signal.throwIfAborted();
    const pending = Promise.resolve().then(() =>
      reranker.rerank({
        queries: [...input.queries],
        candidates: input.candidates.map(candidate => ({ ...candidate })),
        topK: input.topK,
        signal,
      }),
    );
    // Prevent unhandled rejections if caller abort, engine shutdown or timeout settles first.
    pending.catch(() => {});

    result = await new Promise<readonly unknown[]>((resolve, reject) => {
      const onAbort = () =>
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  } catch (error) {
    if (signals.caller?.aborted) {
      throw signals.caller.reason ?? error;
    }
    return undefined;
  } finally {
    clearTimeout(timeoutTimer);
  }

  if (signals.caller?.aborted) {
    throw signals.caller.reason;
  }
  if (signals.engineClosing.aborted || signals.rerankerEpoch.aborted) {
    return undefined;
  }
  if (!Array.isArray(result) || result.length === 0) {
    return undefined;
  }

  const allowedIds = new Set(input.candidates.map(candidate => candidate.id));
  const scores = new Map<string, number>();
  for (const item of result) {
    if (!item || typeof item !== 'object') return undefined;
    const entry = item as { readonly id?: unknown; readonly score?: unknown };
    if (typeof entry.id !== 'string' || typeof entry.score !== 'number' || !Number.isFinite(entry.score)) {
      return undefined;
    }
    if (!allowedIds.has(entry.id) || scores.has(entry.id)) {
      return undefined;
    }
    scores.set(entry.id, entry.score);
  }
  return scores;
}
