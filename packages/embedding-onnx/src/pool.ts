import { createHash } from 'node:crypto';
import { loadHuggingFaceTokenizer } from './tokenizer.js';
import type {
  OnnxRuntimeLike,
  OnnxSessionLike,
  OnnxSessionOptions,
  OnnxTokenizer,
  PoolEntryStats,
  PoolEvent,
} from './types.js';

export const DEFAULT_IDLE_RELEASE_MS = 15 * 60 * 1000;

export interface OnnxEmbeddingPoolOptions {
  readonly onEvent?: (event: PoolEvent) => void;
}

export interface AttachPoolOptions {
  readonly modelPath: string;
  readonly tokenizerPath?: string;
  readonly customTokenizer?: OnnxTokenizer;
  readonly executionProviders: readonly string[];
  readonly intraOpNumThreads?: number;
  readonly interOpNumThreads?: number;
  readonly graphOptimizationLevel: 'disabled' | 'basic' | 'extended' | 'all';
  readonly idleReleaseMs: number;
  readonly runtime?: OnnxRuntimeLike | (() => Promise<OnnxRuntimeLike> | OnnxRuntimeLike);
}

export interface LoadedSessionResources {
  readonly runtime: OnnxRuntimeLike;
  readonly session: OnnxSessionLike;
  readonly tokenizer: OnnxTokenizer;
}

export interface PoolHandle {
  readonly key: string;
  readonly warmup: (signal?: AbortSignal) => Promise<void>;
  readonly run: <T>(
    textCount: number,
    fn: (resources: LoadedSessionResources) => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  readonly getStats: () => PoolEntryStats;
  readonly dispose: () => Promise<void>;
}

interface HandleRecord {
  readonly idleReleaseMs: number;
}

interface PoolEntry {
  readonly key: string;
  readonly modelPath: string;
  readonly tokenizerPath?: string;
  readonly customTokenizer?: OnnxTokenizer;
  readonly sessionOptions: OnnxSessionOptions;
  readonly runtimeInput?: OnnxRuntimeLike | (() => Promise<OnnxRuntimeLike> | OnnxRuntimeLike);
  readonly handles: Set<HandleRecord>;
  session: OnnxSessionLike | null;
  runtime: OnnxRuntimeLike | null;
  tokenizer: OnnxTokenizer | null;
  loadPromise: Promise<LoadedSessionResources> | null;
  releasePromise: Promise<void> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  inFlight: number;
  drainWaiters: Array<() => void>;
  loads: number;
  releases: number;
  idleReleases: number;
  batches: number;
  texts: number;
  lastUsedAt: number | null;
}

const runtimeIds = new WeakMap<object, number>();
const tokenizerIds = new WeakMap<object, number>();
let nextIdentityId = 1;

function objectIdentityId(map: WeakMap<object, number>, target: object): number {
  let id = map.get(target);
  if (id === undefined) {
    id = nextIdentityId++;
    map.set(target, id);
  }
  return id;
}

async function resolveOnnxRuntime(
  runtimeInput?: OnnxRuntimeLike | (() => Promise<OnnxRuntimeLike> | OnnxRuntimeLike),
): Promise<OnnxRuntimeLike> {
  if (typeof runtimeInput === 'function') {
    return await runtimeInput();
  }
  if (runtimeInput !== undefined) {
    return runtimeInput;
  }
  const moduleName = 'onnxruntime-node';
  let loaded: unknown;
  try {
    loaded = await import(moduleName);
  } catch (error) {
    throw new Error(
      'Missing optional peer dependency "onnxruntime-node". Install it to run local ONNX models.',
      { cause: error },
    );
  }
  const mod = loaded as { InferenceSession?: unknown; Tensor?: unknown; default?: unknown } | null;
  const candidate = (mod?.InferenceSession ? mod : mod?.default) as Partial<OnnxRuntimeLike> | undefined;
  if (!candidate?.InferenceSession || typeof candidate.InferenceSession.create !== 'function' || !candidate.Tensor) {
    throw new TypeError('Loaded "onnxruntime-node" does not expose InferenceSession.create and Tensor');
  }
  return candidate as OnnxRuntimeLike;
}

function buildEntryKey(options: AttachPoolOptions): string {
  const runtimeKey = options.runtime === undefined ? 'default' : String(objectIdentityId(runtimeIds, options.runtime));
  const tokKey = options.customTokenizer
    ? `custom:${objectIdentityId(tokenizerIds, options.customTokenizer)}`
    : (options.tokenizerPath ?? '');
  return createHash('sha256')
    .update(
      JSON.stringify([
        options.modelPath,
        tokKey,
        options.executionProviders,
        options.intraOpNumThreads ?? null,
        options.interOpNumThreads ?? null,
        options.graphOptimizationLevel,
        runtimeKey,
      ]),
    )
    .digest('hex')
    .slice(0, 24);
}

function clearIdleTimer(entry: PoolEntry): void {
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function effectiveIdleTimeout(entry: PoolEntry): number {
  if (entry.handles.size === 0) return 0;
  let maxMs = 0;
  for (const h of entry.handles) {
    if (h.idleReleaseMs === 0) return 0;
    if (h.idleReleaseMs > maxMs) maxMs = h.idleReleaseMs;
  }
  return maxMs;
}

function waitForDrain(entry: PoolEntry): Promise<void> {
  if (entry.inFlight === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    entry.drainWaiters.push(resolve);
  });
}

function flushDrainWaiters(entry: PoolEntry): void {
  if (entry.inFlight !== 0 || entry.drainWaiters.length === 0) return;
  const waiters = entry.drainWaiters.splice(0);
  for (const wake of waiters) wake();
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function toStats(entry: PoolEntry): PoolEntryStats {
  return {
    key: entry.key,
    modelPath: entry.modelPath,
    loaded: entry.session !== null,
    handleCount: entry.handles.size,
    inFlight: entry.inFlight,
    loads: entry.loads,
    releases: entry.releases,
    idleReleases: entry.idleReleases,
    batches: entry.batches,
    texts: entry.texts,
    lastUsedAt: entry.lastUsedAt,
  };
}

export class OnnxEmbeddingPool {
  readonly #entries = new Map<string, PoolEntry>();
  readonly #onEvent: ((event: PoolEvent) => void) | undefined;

  constructor(options: OnnxEmbeddingPoolOptions = {}) {
    this.#onEvent = options.onEvent;
  }

  #emit(event: PoolEvent): void {
    try {
      this.#onEvent?.(event);
    } catch {
      // Event observers are diagnostic only and must never break inference or teardown.
    }
  }

  #scheduleIdleTimer(entry: PoolEntry): void {
    clearIdleTimer(entry);
    if (entry.session === null || entry.inFlight > 0) return;
    const ms = effectiveIdleTimeout(entry);
    if (ms <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.#releaseSession(entry, 'idle_release').catch(() => {});
    }, ms);
    entry.idleTimer.unref();
  }

  async #releaseSession(entry: PoolEntry, reason: 'release' | 'idle_release', force = false): Promise<void> {
    clearIdleTimer(entry);
    while (entry.releasePromise !== null) {
      await entry.releasePromise;
    }
    if (reason === 'idle_release' && (entry.inFlight > 0 || entry.handles.size === 0)) {
      return;
    }
    if (entry.loadPromise !== null) {
      await entry.loadPromise.catch(() => {});
    }
    if (entry.inFlight > 0) {
      await waitForDrain(entry);
    }
    if (!force && reason === 'idle_release' && (entry.inFlight > 0 || entry.handles.size === 0)) {
      return;
    }
    if (!force && reason === 'release' && entry.handles.size > 0) {
      return;
    }
    const session = entry.session;
    if (session === null) return;
    entry.session = null;
    entry.runtime = null;
    entry.tokenizer = null;
    const task = (async () => {
      await session.release?.();
      entry.releases++;
      if (reason === 'idle_release') entry.idleReleases++;
      this.#emit({ type: reason, key: entry.key, modelPath: entry.modelPath });
    })().finally(() => {
      if (entry.releasePromise === task) entry.releasePromise = null;
    });
    entry.releasePromise = task;
    await task;
  }

  async #ensureLoaded(entry: PoolEntry, signal?: AbortSignal): Promise<LoadedSessionResources> {
    signal?.throwIfAborted();
    for (;;) {
      if (entry.releasePromise !== null) {
        await raceAbort(entry.releasePromise, signal);
        continue;
      }
      if (entry.session !== null && entry.runtime !== null && entry.tokenizer !== null) {
        return { runtime: entry.runtime, session: entry.session, tokenizer: entry.tokenizer };
      }
      if (entry.loadPromise !== null) {
        return await raceAbort(entry.loadPromise, signal);
      }
      const loading = (async (): Promise<LoadedSessionResources> => {
        try {
          const runtime = await resolveOnnxRuntime(entry.runtimeInput);
          const tokenizer = entry.customTokenizer ?? (await loadHuggingFaceTokenizer(entry.tokenizerPath!));
          const session = await runtime.InferenceSession.create(entry.modelPath, entry.sessionOptions);
          entry.runtime = runtime;
          entry.tokenizer = tokenizer;
          entry.session = session;
          entry.loads++;
          entry.lastUsedAt = Date.now();
          this.#emit({ type: 'load', key: entry.key, modelPath: entry.modelPath });
          return { runtime, session, tokenizer };
        } catch (error) {
          this.#emit({ type: 'load_error', key: entry.key, modelPath: entry.modelPath, error });
          throw error;
        }
      })().finally(() => {
        if (entry.loadPromise === loading) entry.loadPromise = null;
        if (entry.inFlight === 0) this.#scheduleIdleTimer(entry);
      });
      entry.loadPromise = loading;
      loading.catch(() => {});
      return await raceAbort(loading, signal);
    }
  }

  attach(options: AttachPoolOptions): PoolHandle {
    const key = buildEntryKey(options);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        key,
        modelPath: options.modelPath,
        ...(options.tokenizerPath === undefined ? {} : { tokenizerPath: options.tokenizerPath }),
        ...(options.customTokenizer === undefined ? {} : { customTokenizer: options.customTokenizer }),
        sessionOptions: {
          executionProviders: [...options.executionProviders],
          graphOptimizationLevel: options.graphOptimizationLevel,
          ...(options.intraOpNumThreads === undefined ? {} : { intraOpNumThreads: options.intraOpNumThreads }),
          ...(options.interOpNumThreads === undefined ? {} : { interOpNumThreads: options.interOpNumThreads }),
        },
        ...(options.runtime === undefined ? {} : { runtimeInput: options.runtime }),
        handles: new Set(),
        session: null,
        runtime: null,
        tokenizer: null,
        loadPromise: null,
        releasePromise: null,
        idleTimer: null,
        inFlight: 0,
        drainWaiters: [],
        loads: 0,
        releases: 0,
        idleReleases: 0,
        batches: 0,
        texts: 0,
        lastUsedAt: null,
      };
      this.#entries.set(key, entry);
    }

    const record: HandleRecord = { idleReleaseMs: options.idleReleaseMs };
    entry.handles.add(record);
    this.#scheduleIdleTimer(entry);

    let disposed = false;
    let disposingPromise: Promise<void> | undefined;

    const assertActive = () => {
      if (disposed || !entry.handles.has(record)) {
        throw new Error('ONNX embedding provider has been disposed');
      }
    };

    return {
      key,
      warmup: async (signal?: AbortSignal) => {
        assertActive();
        await this.#ensureLoaded(entry, signal);
        assertActive();
        this.#scheduleIdleTimer(entry);
      },
      run: async <T>(
        textCount: number,
        fn: (resources: LoadedSessionResources) => Promise<T>,
        signal?: AbortSignal,
      ): Promise<T> => {
        assertActive();
        const resources = await this.#ensureLoaded(entry, signal);
        assertActive();
        clearIdleTimer(entry);
        entry.inFlight++;
        entry.batches++;
        entry.texts += textCount;
        entry.lastUsedAt = Date.now();
        const execPromise = Promise.resolve().then(() => fn(resources));
        execPromise.catch(() => {});
        const tracked = execPromise.finally(() => {
          entry.inFlight--;
          entry.lastUsedAt = Date.now();
          flushDrainWaiters(entry);
          this.#scheduleIdleTimer(entry);
        });
        return await raceAbort(tracked, signal);
      },
      getStats: () => toStats(entry),
      dispose: () => {
        if (disposingPromise) return disposingPromise;
        disposed = true;
        entry.handles.delete(record);
        if (entry.handles.size > 0) {
          this.#scheduleIdleTimer(entry);
          disposingPromise = Promise.resolve();
          return disposingPromise;
        }
        disposingPromise = this.#releaseSession(entry, 'release').finally(() => {
          if (entry.handles.size === 0 && this.#entries.get(key) === entry) {
            clearIdleTimer(entry);
            this.#entries.delete(key);
          }
        });
        return disposingPromise;
      },
    };
  }

  getStats(): PoolEntryStats[] {
    return [...this.#entries.values()].map(toStats);
  }

  async releaseIdle(): Promise<number> {
    let count = 0;
    for (const entry of [...this.#entries.values()]) {
      if (entry.session !== null && entry.inFlight === 0) {
        await this.#releaseSession(entry, 'idle_release');
        count++;
      }
    }
    return count;
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    for (const entry of entries) {
      entry.handles.clear();
    }
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        await this.#releaseSession(entry, 'release', true);
        clearIdleTimer(entry);
        this.#entries.delete(entry.key);
      }),
    );
    const errors = results.flatMap((item) => (item.status === 'rejected' ? [item.reason] : []));
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Failed to dispose all ONNX embedding pool entries');
    }
  }
}

export function createOnnxEmbeddingPool(options: OnnxEmbeddingPoolOptions = {}): OnnxEmbeddingPool {
  return new OnnxEmbeddingPool(options);
}

export const defaultOnnxEmbeddingPool = new OnnxEmbeddingPool();
