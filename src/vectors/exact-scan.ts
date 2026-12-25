import type { SearchMatches } from 'usearch';
import { compareRankedHits } from './vector-math.js';

export type ExactScanner = (dataset: Int8Array, query: Int8Array, dimensions: number, k: number) => SearchMatches;

/**
 * Process-wide lazy `usearch` loader. The first failure is remembered so a missing prebuild
 * (win32-arm64, macOS x64, ...) degrades to the JS fallback instead of retrying every read.
 */
let usearchPromise: Promise<typeof import('usearch')> | undefined;
let usearchLoaded: typeof import('usearch') | undefined;
let usearchFailure: unknown;
let usearchLoadMs: number | undefined;
let usearchFirstScanMs: number | undefined;
let usearchWarned = false;

/**
 * The native scan is an optimization, never a requirement: a missing prebuild or a broken install
 * degrades to the JS int8 scan (and ANN to plain FTS). Announce it once so hosts can see the
 * degradation without a per-request warning.
 */
function announceUnavailable(error: unknown): void {
  if (usearchWarned) return;
  usearchWarned = true;
  const reason = error instanceof Error ? error.message : String(error);
  process.emitWarning(
    `usearch native module unavailable (${reason}); exact vector scans fall back to the JS int8 scan and ANN stays disabled`,
    { code: 'ISLA_USEARCH_UNAVAILABLE' },
  );
}

export function loadUsearch(): Promise<typeof import('usearch')> {
  if (usearchPromise === undefined) {
    const started = performance.now();
    usearchPromise = import('usearch').then((lib) => {
      usearchLoaded = lib;
      usearchLoadMs = performance.now() - started;
      return lib;
    }, (error: unknown) => {
      usearchFailure = error;
      usearchLoadMs = performance.now() - started;
      announceUnavailable(error);
      throw error;
    });
  }
  return usearchPromise;
}

/** Resolved module, or `undefined` until the async load settles. */
export function cachedUsearch(): typeof import('usearch') | undefined {
  return usearchLoaded;
}

/**
 * Synchronous fast path for callers that cannot await: returns the resolved module, otherwise
 * schedules the one-shot lazy load and reports `undefined` so this request uses its JS fallback.
 */
export function primeUsearch(): typeof import('usearch') | undefined {
  if (usearchLoaded !== undefined) return usearchLoaded;
  if (usearchPromise === undefined) void loadUsearch().catch(() => undefined);
  return undefined;
}

/** First load failure, once `loadUsearch()` has rejected. */
export function usearchLoadFailure(): unknown {
  return usearchFailure;
}

export interface UsearchDiagnostics {
  /** Milliseconds spent on the first `import('usearch')`, once it settles either way. */
  readonly loadMs: number | undefined;
  /** Milliseconds of the first successful native `exactSearch`. */
  readonly firstScanMs: number | undefined;
  readonly loadFailed: boolean;
}

/** Cold-start timings for hosts that want to log or benchmark them; safe to call before loading. */
export function usearchDiagnostics(): UsearchDiagnostics {
  return { loadMs: usearchLoadMs, firstScanMs: usearchFirstScanMs, loadFailed: usearchFailure !== undefined };
}

export type ScanMetric = 'ip' | 'cos';

export function makeScanner(lib: typeof import('usearch'), metric: ScanMetric = 'cos'): ExactScanner {
  const kind = metric === 'cos' ? lib.MetricKind.Cos : lib.MetricKind.IP;
  return (dataset, query, dimensions, k) => {
    if (usearchFirstScanMs !== undefined) return lib.exactSearch(dataset, query, dimensions, k, kind, 1);
    const started = performance.now();
    const found = lib.exactSearch(dataset, query, dimensions, k, kind, 1);
    usearchFirstScanMs = performance.now() - started;
    return found;
  };
}

export interface ScanSourceRow {
  readonly rowid: number;
  /** SQLite int8 BLOB; copied so the matrix never aliases pooled pages. */
  readonly vec: Uint8Array;
  readonly expires: number | null;
}

export interface ScanMatrix {
  readonly dimensions: number;
  readonly count: number;
  readonly rowids: readonly number[];
  readonly expires: readonly (number | null)[];
  /** Zero-offset row-major int8 matrix; USearch reads from ArrayBuffer byteOffset 0. */
  readonly data: Int8Array;
}

export function buildMatrix(rows: readonly ScanSourceRow[], dimensions: number): ScanMatrix {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new RangeError(`Invalid matrix dimensions: ${dimensions}`);
  }
  const data = new Int8Array(rows.length * dimensions);
  const rowids = new Array<number>(rows.length);
  const expires = new Array<number | null>(rows.length);
  for (const [slot, row] of rows.entries()) {
    if (row.vec.length !== dimensions) {
      throw new Error(`Invalid vector width: ${row.vec.length} (expected ${dimensions})`);
    }
    // Int8Array#set converts element-wise, so 0xFF (255) becomes -1 as intended.
    data.set(row.vec, slot * dimensions);
    rowids[slot] = row.rowid;
    expires[slot] = row.expires;
  }
  return { dimensions, count: rows.length, rowids, expires, data };
}

export interface ScannedRow {
  readonly rowid: number;
  readonly score: number;
  readonly expired: boolean;
}

export type ScanRanking =
  | { readonly status: 'ranked'; readonly rows: readonly ScannedRow[]; readonly scanned: number }
  | { readonly status: 'scan-limit'; readonly scanned: number };

export interface RankOptions {
  readonly lib: typeof import('usearch');
  /** Defaults to `cos` when `minCosine` is set, otherwise `ip`. */
  readonly metric?: ScanMetric;
  readonly minCosine?: number;
  readonly margin?: number;
  readonly now?: number;
  readonly excludeExpired?: boolean;
  readonly positiveOnly?: boolean;
}

const DEFAULT_MARGIN = 1e-5;
const OVERFETCH_BASE = 64;
const OVERFETCH_FACTOR = 4;

function integerDot(a: Int8Array, b: Int8Array, dimensions: number, aOffset: number, bOffset: number): number {
  let sum = 0;
  for (let i = 0; i < dimensions; i++) sum += a[aOffset + i]! * b[bOffset + i]!;
  return sum;
}

interface Candidate extends ScannedRow {
  readonly slot: number;
}

/**
 * Native exact scan plus an authoritative JS int8 re-score.
 *
 * Returns the same ordering as the former full scan (`expired` last, score descending,
 * `rowid` descending) or an explicit `scan-limit` signal when the overfetch cap is reached,
 * which tells the caller to fall back to the JS full scan. Native failures propagate.
 */
export function rank(matrix: ScanMatrix, query: Int8Array, depth: number, options: RankOptions): ScanRanking {
  const { lib } = options;
  const gated = options.minCosine !== undefined;
  const metric: ScanMetric = options.metric ?? (gated ? 'cos' : 'ip');
  if (gated && metric !== 'cos') throw new Error('Gated exact scan requires the cosine metric');
  const margin = options.margin ?? DEFAULT_MARGIN;
  const now = options.now ?? Date.now();
  const excludeExpired = options.excludeExpired ?? gated;
  const positiveOnly = options.positiveOnly ?? true;
  const limit = Number.isSafeInteger(depth) && depth > 0 ? depth : 0;
  const dimensions = matrix.dimensions;
  if (query.length !== dimensions) {
    throw new Error(`Invalid query vector width: ${query.length} (expected ${dimensions})`);
  }
  if (limit === 0 || matrix.count === 0) return { status: 'ranked', rows: [], scanned: 0 };

  const scan = makeScanner(lib, metric);
  const queryI8 = query.byteOffset === 0 ? query : Int8Array.from(query);
  const queryNorm = metric === 'cos' ? Math.sqrt(integerDot(queryI8, queryI8, dimensions, 0, 0)) : 0;
  const nativeDistance = new Float32Array(matrix.count);
  const bootstrap = Math.min(matrix.count, limit + OVERFETCH_BASE);
  const cap = Math.min(matrix.count, bootstrap * OVERFETCH_FACTOR);

  const compare = (a: Candidate, b: Candidate): number =>
    compareRankedHits(
      { expired: a.expired, score: a.score, id: a.rowid },
      { expired: b.expired, score: b.score, id: b.rowid },
    );

  for (let fetch = bootstrap; ;) {
    const { keys, distances } = scan(matrix.data, queryI8, dimensions, fetch);
    nativeDistance.fill(Number.NaN);
    const candidates: Candidate[] = [];
    let live = 0;
    for (let i = 0; i < keys.length; i++) {
      const slot = Number(keys[i]!);
      nativeDistance[slot] = distances[i]!;
      const expires = matrix.expires[slot] ?? null;
      const isExpired = expires !== null && expires <= now;
      if (excludeExpired && isExpired) continue;
      const offset = slot * dimensions;
      const dot = integerDot(matrix.data, queryI8, dimensions, offset, 0);
      const score = metric === 'cos'
        ? dot / (queryNorm * Math.sqrt(integerDot(matrix.data, matrix.data, dimensions, offset, offset)) || 1)
        : dot;
      if (positiveOnly && !(score > 0)) continue;
      if (gated && !(score >= options.minCosine!)) continue;
      if (!isExpired) live++;
      candidates.push({ slot, rowid: matrix.rowids[slot]!, score, expired: isExpired });
    }
    candidates.sort(compare);
    const selected = candidates.slice(0, limit);
    if (fetch === matrix.count) {
      return { status: 'ranked', rows: selected.map(({ rowid, score, expired }) => ({ rowid, score, expired })), scanned: fetch };
    }
    const last = selected[selected.length - 1];
    const cutoff = distances[distances.length - 1];
    if (selected.length === limit && live >= limit && last !== undefined && cutoff !== undefined) {
      const lastDistance = nativeDistance[last.slot]!;
      if (Number.isFinite(lastDistance) && lastDistance + margin < cutoff) {
        return { status: 'ranked', rows: selected.map(({ rowid, score, expired }) => ({ rowid, score, expired })), scanned: fetch };
      }
    }
    // Rows outside this window score no better than `1 - cutoff`. When that ceiling already fails the
    // gate, a wider window cannot add a candidate (expiry aside), so stop here instead of walking to
    // the cap and forcing the caller onto the full JS scan. Above 1024 dimensions the IP distance is
    // no longer integer-exact in float32, so the positive-only shortcut stays disabled there.
    if (cutoff !== undefined) {
      const ceiling = 1 - cutoff;
      const belowGate = gated && ceiling + margin < options.minCosine!;
      const belowPositive = !gated && positiveOnly && dimensions <= 1024 && !(ceiling > 0);
      if (belowGate || belowPositive) {
        return { status: 'ranked', rows: selected.map(({ rowid, score, expired }) => ({ rowid, score, expired })), scanned: fetch };
      }
    }
    if (fetch >= cap) return { status: 'scan-limit', scanned: fetch };
    fetch = Math.min(cap, fetch * 2);
  }
}
