import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, createReadStream, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync,
  renameSync, rmdirSync, rmSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldToWriter } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { Index } from 'usearch';
import { createAnnOverlay } from './ann-overlay.js';
import type { AnnOverlay } from './ann-overlay.js';
import {
  assertAnnDimensions, createOnlineRollPolicy, createOverlayAdmission, DEFAULT_OVERLAY_THRESHOLDS,
  ONLINE_RESTART_REPLAY_LIMIT, ONLINE_ROLL_AFTER, OVERLAY_JOURNAL_LIMIT, OVERLAY_KEY_LIMIT,
} from './ann-roll-policy.js';
import type { OverlayPressureSnapshot, OverlayThresholds, SourceStamp } from './ann-roll-policy.js';
import type { WorkerBuildResult } from './ann-worker.js';
import { loadUsearch, makeScanner } from './exact-scan.js';
import type { MemoryCoreConfig } from '../types.js';

export const ANN_CHECKPOINT_KEY = 'ann_index_checkpoint';
const ANN_FORMAT = 'isla-ann-online/2';
const BASE_FILE_PATTERN = /^ann-base-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.usearch$/;
const JOB_PATTERN = /^ann-job-[a-z0-9]{6}$/i;
const STAGE_NAME = 'candidate.usearch';
const SCRATCH_NAME = 'vectors.bin';
const REPLAY_BATCH_SIZE = 64;
const TRIM_BATCH_SIZE = 512;
const DEFAULT_MAX_ROWS = 100_000;
const DEFAULT_BUILD_TIMEOUT_MS = 180_000;
const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000;
const DEFAULT_MAX_FAILURES = 3;
const MAX_DEGRADED_BACKOFF_MS = 600_000;
const BASE_DEGRADED_BACKOFF_MS = 15_000;
const MAX_OVERFETCH_PASS2 = 512;

export type AnnCandidateSearchResult =
  | { readonly status: 'ann'; readonly vecIds: number[]; readonly file: string; readonly stamp: SourceStamp; readonly deltaKeys: number }
  | { readonly status: 'fallback'; readonly reason: string };

export interface AnnCandidateSearchOptions {
  readonly isVisible: (vecId: bigint) => boolean;
  readonly now: number;
  readonly excludeExpired: boolean;
}

export interface AnnPublicationNotice {
  readonly stage: 'before-pointer-commit' | 'after-pointer-commit';
  readonly file: string;
  readonly snapshot: SourceStamp;
  readonly stamp: SourceStamp;
}

export interface AnnReclaimNotice {
  readonly stage: 'after-journal-batch' | 'after-base-unlink';
  readonly trimmed: number;
  readonly files: number;
  readonly file?: string;
}

export interface AnnMaintainResult {
  readonly status: string;
  readonly file?: string;
  readonly snapshot?: SourceStamp;
  readonly stamp?: SourceStamp;
  readonly cleanup?: { readonly status: string; readonly trimmed: number; readonly files: number; readonly jobs: number };
}

export interface AnnIndexInternalOptions {
  readonly minRowsToBuild?: number;
  readonly maxRows?: number;
  readonly buildTimeoutMs?: number;
  readonly maintenanceIntervalMs?: number;
  readonly rollAfter?: number;
  readonly journalLimit?: number;
  readonly keyLimit?: number;
  readonly overlayThresholds?: OverlayThresholds;
  readonly maxConsecutiveFailures?: number;
  readonly degradedBackoffMs?: number;
  readonly autoSchedule?: boolean;
  readonly workerScript?: string;
  readonly onSnapshot?: (info: { readonly stamp: SourceStamp; readonly count: number }) => void | Promise<void>;
  readonly onReplayBatch?: (stamp: SourceStamp) => void | Promise<void>;
  readonly onPublication?: (notice: AnnPublicationNotice) => void | Promise<void>;
  readonly onReclaim?: (notice: AnnReclaimNotice) => void | Promise<void>;
}

interface AnnCheckpoint {
  readonly version: typeof ANN_FORMAT;
  readonly file: string;
  readonly dimensions: number;
  readonly snapshot: SourceStamp;
  readonly publishedSequence: number;
  readonly count: number;
  readonly sha256: string;
}

interface ActiveIndex {
  readonly file: string;
  readonly dimensions: number;
  readonly baseSequence: number;
  stamp: SourceStamp;
  readonly index: Index;
  readonly overlay: AnnOverlay;
  raw: string;
}

const sameStamp = (a: SourceStamp, b: SourceStamp): boolean => a.generation === b.generation && a.sequence === b.sequence;

function digestFileSync(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes: number;
    while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

async function verifyReclaimBase(path: string, sha256: string): Promise<void> {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Unusable ANN base for reclamation');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  if (hash.digest('hex') !== sha256) throw new Error('Unusable ANN base for reclamation');
}

export function createAnnBuildAdmission(): () => (() => void) | undefined {
  let held = false;
  return function tryAcquire() {
    if (held) return undefined;
    held = true;
    return () => { held = false; };
  };
}

export interface AnnIndex {
  isReady(generation: number): boolean;
  searchCandidates(
    query: Buffer,
    generation: number,
    depth: number,
    options: AnnCandidateSearchOptions,
  ): AnnCandidateSearchResult;
  syncActive(): { readonly status: 'ready'; readonly stamp: SourceStamp } | { readonly status: 'fallback'; readonly reason: string };
  shouldDeferDerivedWrites(): boolean;
  overlayPressure(): OverlayPressureSnapshot | undefined;
  reconfigure(): void;
  maintain(overrideHooks?: Pick<AnnIndexInternalOptions, 'onSnapshot' | 'onReplayBatch' | 'onPublication' | 'onReclaim'>): Promise<AnnMaintainResult>;
  waitForReady(): Promise<void>;
  stop(): Promise<void> | undefined;
  readonly status: () => {
    readonly enabled: boolean;
    readonly degraded: boolean;
    readonly consecutiveFailures: number;
    readonly activeFile: string | undefined;
    readonly recoveryReason: string | undefined;
  };
}

export function createAnnIndex(params: {
  readonly botDir: string;
  readonly db: Database.Database;
  readonly getConfig: () => MemoryCoreConfig;
  readonly minRowsToBuild?: number;
  readonly activeDimensions?: () => number | undefined;
  readonly tryAcquireBuildSlot?: () => (() => void) | undefined;
  readonly internal?: AnnIndexInternalOptions;
}): AnnIndex {
  const { botDir, db, getConfig, tryAcquireBuildSlot, internal = {} } = params;
  const root = realpathSync(botDir);
  const workerScript = internal.workerScript ?? fileURLToPath(new URL('./ann-worker.js', import.meta.url));
  const minRowsToBuild = internal.minRowsToBuild ?? params.minRowsToBuild ?? 10_001;
  const maxRows = internal.maxRows ?? DEFAULT_MAX_ROWS;
  const buildTimeoutMs = internal.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  const maintenanceIntervalMs = internal.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  const journalLimit = internal.journalLimit ?? OVERLAY_JOURNAL_LIMIT;
  const keyLimit = internal.keyLimit ?? OVERLAY_KEY_LIMIT;
  const maxConsecutiveFailures = internal.maxConsecutiveFailures ?? DEFAULT_MAX_FAILURES;
  const degradedBackoffBaseMs = internal.degradedBackoffMs ?? BASE_DEGRADED_BACKOFF_MS;
  const autoSchedule = internal.autoSchedule ?? true;

  const rollPolicy = createOnlineRollPolicy(internal.rollAfter ?? ONLINE_ROLL_AFTER,
    Math.min(ONLINE_RESTART_REPLAY_LIMIT, journalLimit));
  const admission = createOverlayAdmission(internal.overlayThresholds ?? DEFAULT_OVERLAY_THRESHOLDS);

  const readMeta = db.prepare<[string], string>('SELECT value FROM system_meta WHERE key = ?').pluck();
  const putMeta = db.prepare<[string, string]>(`INSERT INTO system_meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const readStampStmt = db.prepare<[], { generation: number; sequence: number }>(`SELECT
    CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER) AS generation,
    CAST((SELECT value FROM system_meta WHERE key = 'vector_journal_seq') AS INTEGER) AS sequence`);
  const countIndexable = db.prepare<[number, number], number>(`SELECT count(*) FROM (
    SELECT 1 FROM memory_vectors v JOIN vector_entries ve ON ve.vec_id = v.vec_id
    WHERE v.generation = ? AND ve.active = 1
    LIMIT ?)`).pluck();
  const byKey = db.prepare<[number, bigint], { rowid: bigint; vec: Buffer; expires: number | null }>(`
    SELECT v.vec_id AS rowid, v.vec, ve.valid_until AS expires
    FROM memory_vectors v JOIN vector_entries ve ON ve.vec_id = v.vec_id
    WHERE v.generation = ? AND ve.active = 1 AND v.vec_id = ?`).safeIntegers();
  const journalChanges = db.prepare<[number, number, number], { seq: bigint; row_key: bigint | null; previous_key: bigint | null }>(`
    SELECT seq, row_key, previous_key FROM vector_index_journal
    WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`).safeIntegers();
  const trimPrefix = db.prepare<[number, number]>(`DELETE FROM vector_index_journal WHERE seq IN (
    SELECT seq FROM vector_index_journal WHERE seq <= ? ORDER BY seq LIMIT ?)`);
  const clearJournal = db.prepare('DELETE FROM vector_index_journal');

  const enableJournalTx = db.transaction(() => {
    if (readMeta.get('vector_index_journal_active') === '1') return;
    clearJournal.run();
    putMeta.run('vector_index_journal_active', '1');
  });
  const disableJournalTx = db.transaction(() => {
    putMeta.run('vector_index_journal_active', '0');
    clearJournal.run();
  });

  function readStamp(): SourceStamp {
    const row = readStampStmt.get();
    if (!row || !Number.isSafeInteger(row.generation) || row.generation < 0 ||
        !Number.isSafeInteger(row.sequence) || row.sequence < 0) {
      throw new Error('Missing vector journal stamp');
    }
    return { generation: row.generation, sequence: row.sequence };
  }

  function enabledDimensions(): number | undefined {
    const config = getConfig();
    if (config.retrieval?.annIndex !== 'enabled') return undefined;
    const dims = params.activeDimensions
      ? params.activeDimensions()
      : (config.embedding && config.embedding.mode !== 'disabled' ? config.embedding.dimensions : undefined);
    if (dims === undefined) return undefined;
    assertAnnDimensions(dims);
    return dims;
  }

  let usearchLib: typeof import('usearch') | undefined;
  let active: ActiveIndex | undefined;
  let recoveryReason: string | undefined = 'disabled';
  let blockedSync: { readonly target: SourceStamp; readonly reason: string } | undefined;
  let reclaimedRaw: string | undefined;
  let consecutiveFailures = 0;
  let degraded = false;
  let retryAfter = 0;
  let stopped = false;
  let workerRunning = false;
  let maintainRunning = false;
  let timer: NodeJS.Timeout | undefined;
  let lifecycle = new AbortController();
  let initPromise: Promise<void> = Promise.resolve();
  let activeTask: Promise<unknown> | undefined;

  function loadBase(lib: typeof import('usearch'), path: string, dimensions: number, count: number): Index {
    const index = new lib.Index({
      dimensions,
      metric: lib.MetricKind.Cos,
      quantization: lib.ScalarKind.I8,
      connectivity: 16,
      expansion_add: 128,
      expansion_search: 128,
      multi: false,
    });
    // Load into private memory so Windows never holds an mmap handle across unlink/rename.
    index.load(path);
    if (index.size() !== count) throw new Error('ANN base size mismatch');
    return index;
  }

  function createActiveState(lib: typeof import('usearch'), file: string, dimensions: number, stamp: SourceStamp, index: Index, raw: string): ActiveIndex {
    return {
      file,
      dimensions,
      baseSequence: stamp.sequence,
      stamp,
      index,
      overlay: createAnnOverlay(dimensions, makeScanner(lib), keyLimit),
      raw,
    };
  }

  function checkBase(snapshot: SourceStamp, target: SourceStamp): string | undefined {
    if (target.generation !== snapshot.generation) return 'generation-mismatch';
    if (target.sequence - snapshot.sequence > journalLimit) return 'delta-journal-limit';
    return undefined;
  }

  function replayBatch(state: ActiveIndex, target: SourceStamp): string | undefined {
    if (state.stamp.generation !== target.generation) return 'generation-mismatch';
    if (target.sequence - state.baseSequence > journalLimit) return 'delta-journal-limit';
    const { sequence } = state.stamp;
    const n = Math.min(REPLAY_BATCH_SIZE, target.sequence - sequence);
    if (n < 0) return 'journal-gap';
    if (n === 0) return undefined;
    const batch = journalChanges.all(sequence, target.sequence, n);
    if (batch.length !== n || batch.some(({ seq }, i) => seq !== BigInt(sequence + i + 1))) return 'journal-gap';
    if (batch.some(({ row_key }) => row_key === null)) return 'bulk-change';

    const keys = new Set<bigint>();
    for (const { row_key, previous_key } of batch) {
      if (row_key !== null) keys.add(row_key);
      if (previous_key !== null) keys.add(previous_key);
    }
    for (const key of keys) {
      const row = byKey.get(target.generation, key);
      if (row && row.vec.length !== state.dimensions) throw new Error('Invalid ANN journal vector width');
      const vec = row ? new Int8Array(row.vec.buffer, row.vec.byteOffset, row.vec.length) : null;
      const reason = state.overlay.set(key, vec, row?.expires ?? null);
      if (reason) return reason;
    }
    state.stamp = { generation: target.generation, sequence: sequence + n };
    return undefined;
  }

  function restoreOverlay(state: ActiveIndex, target: SourceStamp): string | undefined {
    do {
      const reason = replayBatch(state, target);
      if (reason) return reason;
    } while (!sameStamp(state.stamp, target));
    return undefined;
  }

  function parseCheckpoint(raw: string): AnnCheckpoint {
    const parsed = JSON.parse(raw) as Partial<AnnCheckpoint> | null;
    if (!parsed || parsed.version !== ANN_FORMAT || typeof parsed.file !== 'string' || !BASE_FILE_PATTERN.test(parsed.file) ||
        typeof parsed.dimensions !== 'number' || typeof parsed.count !== 'number' || !Number.isSafeInteger(parsed.count) ||
        parsed.count < 0 || typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.sha256) ||
        !parsed.snapshot || !Number.isSafeInteger(parsed.snapshot.generation) || parsed.snapshot.generation < 0 ||
        !Number.isSafeInteger(parsed.snapshot.sequence) || parsed.snapshot.sequence < 0 ||
        typeof parsed.publishedSequence !== 'number' || !Number.isSafeInteger(parsed.publishedSequence) ||
        parsed.publishedSequence < parsed.snapshot.sequence) {
      throw new Error('Invalid ANN checkpoint');
    }
    assertAnnDimensions(parsed.dimensions);
    return {
      version: ANN_FORMAT,
      file: parsed.file,
      dimensions: parsed.dimensions,
      snapshot: { generation: parsed.snapshot.generation, sequence: parsed.snapshot.sequence },
      publishedSequence: parsed.publishedSequence,
      count: parsed.count,
      sha256: parsed.sha256,
    };
  }

  function tryRecoverFromDisk(lib: typeof import('usearch'), dimensions: number): void {
    active = undefined;
    blockedSync = undefined;
    const raw = readMeta.get(ANN_CHECKPOINT_KEY);
    if (raw === undefined) {
      recoveryReason = 'missing-checkpoint';
      return;
    }
    try {
      const checkpoint = parseCheckpoint(raw);
      const target = readStamp();
      if (checkpoint.dimensions !== dimensions) {
        recoveryReason = 'dimensions-mismatch';
        return;
      }
      if (checkpoint.publishedSequence > target.sequence) throw new Error('Checkpoint ahead of journal');
      if (readMeta.get('vector_index_journal_active') !== '1' && checkpoint.snapshot.sequence !== target.sequence) {
        recoveryReason = 'journal-inactive';
        return;
      }
      const baseReason = checkBase(checkpoint.snapshot, target);
      if (baseReason) {
        recoveryReason = baseReason;
        return;
      }
      const path = join(root, checkpoint.file);
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1 || digestFileSync(path) !== checkpoint.sha256) {
        recoveryReason = 'invalid-checkpoint';
        return;
      }
      const recovered = createActiveState(lib, checkpoint.file, dimensions, checkpoint.snapshot,
        loadBase(lib, path, dimensions, checkpoint.count), raw);
      const restoreReason = restoreOverlay(recovered, target);
      if (restoreReason) {
        recoveryReason = restoreReason;
        return;
      }
      active = recovered;
      recoveryReason = undefined;
    } catch {
      recoveryReason = 'invalid-checkpoint';
    }
  }

  function syncTo(target: SourceStamp): { readonly status: 'ready'; readonly stamp: SourceStamp } | { readonly status: 'fallback'; readonly reason: string } {
    if (!active) return { status: 'fallback', reason: recoveryReason ?? 'unavailable' };
    try {
      const reason = replayBatch(active, target);
      blockedSync = reason ? { target, reason } : undefined;
      if (reason) return { status: 'fallback', reason };
      return sameStamp(active.stamp, target) ? { status: 'ready', stamp: active.stamp } : { status: 'fallback', reason: 'active-lag' };
    } catch {
      active = undefined;
      recoveryReason = 'sync-failed';
      return { status: 'fallback', reason: recoveryReason };
    }
  }

  function reclaimOrphanJobs(): { readonly complete: boolean; readonly removed: number } {
    if (workerRunning) return { complete: false, removed: 0 };
    let removed = 0;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !JOB_PATTERN.test(entry.name)) continue;
      const job = join(root, entry.name);
      if (realpathSync(job) !== job) continue;
      const names = readdirSync(job);
      if (names.some(name => {
        if (name !== STAGE_NAME && name !== SCRATCH_NAME) return true;
        const info = lstatSync(join(job, name));
        return !info.isFile() || info.nlink !== 1;
      })) continue;
      for (const name of names) unlinkSync(join(job, name));
      rmdirSync(job);
      removed++;
    }
    return { complete: true, removed };
  }

  function runWorkerProcess(
    jobDir: string,
    dimensions: number,
    signal: AbortSignal,
    onSnapshot?: AnnIndexInternalOptions['onSnapshot'],
  ): Promise<WorkerBuildResult | { readonly status: 'cancelled' | 'timeout' }> {
    return new Promise((resolve, reject) => {
      const child = fork(workerScript, ['--ann-worker', root, jobDir, String(dimensions), String(maxRows)], { execArgv: [] });
      let timedOut = false;
      let result: WorkerBuildResult | undefined;
      let failure: unknown;
      let snapshotWork: Promise<void> = Promise.resolve();
      const abort = () => { child.kill('SIGKILL'); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const timeoutTimer = setTimeout(() => { timedOut = true; abort(); }, buildTimeoutMs).unref();

      child.on('message', (message: { kind?: string; result?: WorkerBuildResult; stamp?: SourceStamp; count?: number }) => {
        if (message.kind === 'result' && message.result) result = message.result;
        if (message.kind === 'snapshot' && message.stamp && typeof message.count === 'number' && !signal.aborted && !timedOut && onSnapshot) {
          snapshotWork = Promise.resolve().then(() => onSnapshot({ stamp: message.stamp!, count: message.count! }))
            .catch(error => { failure = error; abort(); });
        }
      });
      child.once('error', error => { failure = error; });
      child.once('close', async code => {
        clearTimeout(timeoutTimer);
        signal.removeEventListener('abort', abort);
        await snapshotWork;
        if (signal.aborted) resolve({ status: 'cancelled' });
        else if (failure) reject(failure);
        else if (timedOut) resolve({ status: 'timeout' });
        else if (code !== 0 || !result) reject(new Error(`ANN worker failed (exit ${String(code)})`));
        else resolve(result);
      });
    });
  }

  async function buildAndPublish(
    lib: typeof import('usearch'),
    dimensions: number,
    signal: AbortSignal,
    hooks: Pick<AnnIndexInternalOptions, 'onSnapshot' | 'onReplayBatch' | 'onPublication'>,
  ): Promise<AnnMaintainResult> {
    if (signal.aborted) return { status: 'cancelled' };
    if (db.inTransaction) throw new Error('Cannot rebuild ANN index inside a writer transaction');
    const releaseBuildSlot = tryAcquireBuildSlot?.();
    if (tryAcquireBuildSlot && !releaseBuildSlot) return { status: 'busy' };

    const started = performance.now();
    let jobDir: string | undefined;
    workerRunning = true;
    try {
      enableJournalTx.immediate();
      jobDir = mkdtempSync(join(root, 'ann-job-'));
      const workerResult = await runWorkerProcess(jobDir, dimensions, signal, hooks.onSnapshot);
      if (workerResult.status !== 'built') return { status: workerResult.status };

      const stagePath = join(jobDir, STAGE_NAME);
      const info = lstatSync(stagePath);
      if (!info.isFile() || info.nlink !== 1 || info.size === 0) throw new Error('Invalid ANN staging file');

      const file = `ann-base-${randomUUID()}.usearch`;
      const publishedPath = join(root, file);
      const snapshot = workerResult.stamp;
      const blocked = signal.aborted ? 'cancelled' : checkBase(snapshot, readStamp());
      if (blocked) return { status: blocked };

      const candidate = createActiveState(lib, file, dimensions, snapshot, loadBase(lib, stagePath, dimensions, workerResult.count), '');
      renameSync(stagePath, publishedPath);
      let published = false;
      try {
        for (;;) {
          if (signal.aborted) return { status: 'cancelled' };
          const target = readStamp();
          const unsupported = checkBase(snapshot, target);
          if (unsupported) return { status: unsupported };
          const previousSeq = candidate.stamp.sequence;
          const replayError = replayBatch(candidate, target);
          if (replayError) return { status: replayError };
          if (hooks.onReplayBatch && candidate.stamp.sequence > previousSeq) await hooks.onReplayBatch(candidate.stamp);
          if (hooks.onPublication && sameStamp(candidate.stamp, target)) {
            await hooks.onPublication({ stage: 'before-pointer-commit', file, snapshot, stamp: candidate.stamp });
          }
          if (signal.aborted) return { status: 'cancelled' };
          if (db.inTransaction) throw new Error('Cannot commit ANN pointer inside a writer transaction');
          const checkpointRaw = db.transaction(() => {
            if (!sameStamp(candidate.stamp, readStamp())) return undefined;
            const raw = JSON.stringify({
              version: ANN_FORMAT,
              file,
              dimensions,
              snapshot,
              publishedSequence: candidate.stamp.sequence,
              count: workerResult.count,
              sha256: workerResult.sha256,
            } satisfies AnnCheckpoint);
            putMeta.run(ANN_CHECKPOINT_KEY, raw);
            return raw;
          }).immediate();
          if (checkpointRaw !== undefined) {
            published = true;
            candidate.raw = checkpointRaw;
            try {
              if (hooks.onPublication) {
                await hooks.onPublication({ stage: 'after-pointer-commit', file, snapshot, stamp: candidate.stamp });
              }
            } finally {
              active = candidate;
              blockedSync = undefined;
              recoveryReason = undefined;
            }
            rollPolicy.recordBuild(performance.now() - started);
            return { status: 'published', file, snapshot, stamp: candidate.stamp };
          }
          await yieldToWriter();
        }
      } finally {
        if (!published) rmSync(publishedPath, { force: true });
      }
    } finally {
      workerRunning = false;
      try {
        if (jobDir) {
          const resolved = realpathSync(jobDir);
          if (resolved === jobDir && dirname(resolved) === root && JOB_PATTERN.test(basename(resolved))) {
            rmSync(resolved, { recursive: true, force: true });
          }
        }
      } finally {
        releaseBuildSlot?.();
      }
    }
  }

  async function reclaim(
    state: ActiveIndex,
    signal: AbortSignal,
    onReclaim?: AnnIndexInternalOptions['onReclaim'],
  ): Promise<{ readonly status: string; readonly trimmed: number; readonly files: number; readonly jobs: number }> {
    const result = { status: 'complete', trimmed: 0, files: 0, jobs: 0 };
    if (reclaimedRaw === state.raw) return result;
    const { sha256 } = parseCheckpoint(state.raw);
    await verifyReclaimBase(join(root, state.file), sha256);

    const ownsCheckpoint = () => {
      if (db.inTransaction) throw new Error('Cannot reclaim inside a writer transaction');
      if (active !== state || readMeta.get(ANN_CHECKPOINT_KEY) !== state.raw) {
        throw new Error('Cannot reclaim against a different ANN checkpoint');
      }
    };
    const trim = db.transaction(() => trimPrefix.run(state.baseSequence, TRIM_BATCH_SIZE).changes);
    for (;;) {
      if (signal.aborted) return { ...result, status: 'cancelled' };
      ownsCheckpoint();
      const removed = trim.immediate();
      result.trimmed += removed;
      if (removed > 0 && onReclaim) await onReclaim({ stage: 'after-journal-batch', trimmed: result.trimmed, files: result.files });
      if (removed < TRIM_BATCH_SIZE) break;
      await yieldToWriter();
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (signal.aborted) return { ...result, status: 'cancelled' };
      if (entry.name === state.file || !BASE_FILE_PATTERN.test(entry.name) || !entry.isFile()) continue;
      ownsCheckpoint();
      const path = join(root, entry.name);
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1) continue;
      unlinkSync(path);
      result.files++;
      if (onReclaim) await onReclaim({ stage: 'after-base-unlink', trimmed: result.trimmed, files: result.files, file: entry.name });
    }
    if (signal.aborted) return { ...result, status: 'cancelled' };
    ownsCheckpoint();
    const jobs = reclaimOrphanJobs();
    result.jobs = jobs.removed;
    if (jobs.complete) reclaimedRaw = state.raw;
    else result.status = 'staging-busy';
    return result;
  }

  function recordFailure(): void {
    consecutiveFailures++;
    if (consecutiveFailures >= maxConsecutiveFailures) {
      degraded = true;
      active = undefined;
      blockedSync = undefined;
      recoveryReason = 'degraded';
      admission.reset();
      try { disableJournalTx.immediate(); } catch { /* ignore if db closed */ }
      const backoff = Math.min(MAX_DEGRADED_BACKOFF_MS, degradedBackoffBaseMs * 2 ** Math.min(consecutiveFailures - maxConsecutiveFailures, 6));
      retryAfter = performance.now() + backoff;
    } else {
      retryAfter = performance.now() + Math.min(60_000, 1_000 * 2 ** (consecutiveFailures - 1));
    }
  }

  function scheduleTimer(delayMs: number): void {
    if (!autoSchedule || stopped || timer !== undefined) return;
    if (enabledDimensions() === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void runScheduledMaintenance();
    }, Math.max(0, Math.round(delayMs))).unref();
  }

  async function runScheduledMaintenance(): Promise<void> {
    if (stopped || maintainRunning) return;
    const now = performance.now();
    if (now < retryAfter) {
      scheduleTimer(retryAfter - now);
      return;
    }
    try {
      await maintain();
    } catch {
      // Failure state and backoff are recorded inside maintain().
    } finally {
      if (!stopped && enabledDimensions() !== undefined) {
        const nextDelay = retryAfter > performance.now() ? retryAfter - performance.now() : maintenanceIntervalMs;
        scheduleTimer(nextDelay);
      }
    }
  }

  async function maintain(
    overrideHooks: Pick<AnnIndexInternalOptions, 'onSnapshot' | 'onReplayBatch' | 'onPublication' | 'onReclaim'> = {},
  ): Promise<AnnMaintainResult> {
    const dimensions = enabledDimensions();
    if (stopped || dimensions === undefined) return { status: 'disabled' };
    if (maintainRunning) return { status: 'busy' };
    maintainRunning = true;
    const task = (async (): Promise<AnnMaintainResult> => {
      const signal = lifecycle.signal;
      await initPromise;
      if (signal.aborted || stopped) return { status: 'cancelled' };
      const lib = (usearchLib ??= await loadUsearch());
      if (signal.aborted || stopped) return { status: 'cancelled' };

      const target = readStamp();
      if (target.generation <= 0) return { status: 'no-generation' };
      const rowCount = countIndexable.get(target.generation, minRowsToBuild) ?? 0;
      if (!active && rowCount < minRowsToBuild) return { status: 'below-threshold' };

      rollPolicy.observe(target, performance.now());
      const plan = rollPolicy.plan();
      const needsBuild = !active || blockedSync !== undefined || active.dimensions !== dimensions ||
        active.stamp.generation !== target.generation || (target.sequence - active.baseSequence) >= plan.rollAfter;

      const hooks = {
        ...(overrideHooks.onSnapshot ?? internal.onSnapshot ? { onSnapshot: overrideHooks.onSnapshot ?? internal.onSnapshot } : {}),
        ...(overrideHooks.onReplayBatch ?? internal.onReplayBatch ? { onReplayBatch: overrideHooks.onReplayBatch ?? internal.onReplayBatch } : {}),
        ...(overrideHooks.onPublication ?? internal.onPublication ? { onPublication: overrideHooks.onPublication ?? internal.onPublication } : {}),
        ...(overrideHooks.onReclaim ?? internal.onReclaim ? { onReclaim: overrideHooks.onReclaim ?? internal.onReclaim } : {}),
      };

      let publication: AnnMaintainResult | undefined;
      if (needsBuild) {
        try {
          publication = await buildAndPublish(lib, dimensions, signal, hooks);
        } catch (error) {
          recordFailure();
          throw error;
        }
        if (publication.status === 'cancelled' || publication.status === 'busy') return publication;
        if (publication.status !== 'published') {
          recordFailure();
          return publication;
        }
        consecutiveFailures = 0;
        degraded = false;
        retryAfter = 0;
      }

      if (!active) return { status: recoveryReason ?? 'unavailable' };
      const latest = readStamp();
      const cleanup = sameStamp(active.stamp, latest) || syncTo(latest).status === 'ready'
        ? await reclaim(active, signal, hooks.onReclaim)
        : { status: 'active-lag', trimmed: 0, files: 0, jobs: 0 };
      return publication ? { ...publication, cleanup } : { status: 'current', file: active.file, stamp: active.stamp, cleanup };
    })();
    activeTask = task;
    try {
      return await task;
    } finally {
      maintainRunning = false;
      if (activeTask === task) activeTask = undefined;
    }
  }

  function overlayPressure(): OverlayPressureSnapshot | undefined {
    if (!active || blockedSync || degraded) return undefined;
    const target = readStamp();
    if (!sameStamp(active.stamp, target)) {
      const synced = syncTo(target);
      if (synced.status !== 'ready' || !active) return undefined;
    }
    return {
      baseSequence: active.baseSequence,
      deltaKeys: active.overlay.size,
      journalEntries: target.sequence - active.baseSequence,
    };
  }

  function shouldDeferDerivedWrites(): boolean {
    if (stopped || degraded || enabledDimensions() === undefined || !active) return false;
    const snapshot = overlayPressure();
    if (!snapshot) return false;
    const reason = admission.defer(snapshot);
    if (reason === 'keys' || reason === 'journal') {
      scheduleTimer(0);
      return true;
    }
    return false;
  }

  function searchCandidates(
    query: Buffer,
    generation: number,
    depth: number,
    options: AnnCandidateSearchOptions,
  ): AnnCandidateSearchResult {
    const dimensions = enabledDimensions();
    if (stopped || dimensions === undefined) return { status: 'fallback', reason: 'disabled' };
    if (degraded) return { status: 'fallback', reason: 'degraded' };
    if (!active) return { status: 'fallback', reason: recoveryReason ?? 'unavailable' };
    if (query.length !== dimensions || active.dimensions !== dimensions) {
      return { status: 'fallback', reason: 'dimensions-mismatch' };
    }
    const target = readStamp();
    if (target.generation !== generation || active.stamp.generation !== generation) {
      return { status: 'fallback', reason: 'generation-mismatch' };
    }
    if (!sameStamp(active.stamp, target)) {
      const synced = syncTo(target);
      if (synced.status !== 'ready' || !active) return { status: 'fallback', reason: synced.status === 'fallback' ? synced.reason : 'active-lag' };
    }

    const { isVisible, now, excludeExpired } = options;
    const queryI8 = new Int8Array(query.buffer, query.byteOffset, query.length);
    const fetchTarget = Math.min(Math.max(depth * 2, 20), 128);
    const pass1Fetch = Math.min(active.index.size(), Math.max(depth * 8, 128));
    let matches = active.overlay.search(active.index, queryI8, fetchTarget, isVisible, now, pass1Fetch, excludeExpired);
    if (matches.length < depth && active.index.size() > pass1Fetch) {
      const pass2Fetch = Math.min(active.index.size(), MAX_OVERFETCH_PASS2);
      matches = active.overlay.search(active.index, queryI8, fetchTarget, isVisible, now, pass2Fetch, excludeExpired);
    }

    return {
      status: 'ann',
      vecIds: matches.map((hit) => Number(hit.key)),
      file: active.file,
      stamp: active.stamp,
      deltaKeys: active.overlay.size,
    };
  }

  function reconfigure(): void {
    clearTimeout(timer);
    timer = undefined;
    const dimensions = enabledDimensions();
    if (!stopped && dimensions !== undefined && !degraded && active !== undefined &&
        active.dimensions === dimensions && blockedSync === undefined &&
        active.stamp.generation === readStamp().generation) {
      // Keep serving the active base uninterrupted while a dual-generation migration backfills in the background.
      scheduleTimer(maintenanceIntervalMs);
      return;
    }
    lifecycle.abort();
    lifecycle = new AbortController();
    if (stopped || dimensions === undefined) {
      active = undefined;
      blockedSync = undefined;
      reclaimedRaw = undefined;
      degraded = false;
      consecutiveFailures = 0;
      retryAfter = 0;
      recoveryReason = 'disabled';
      admission.reset();
      if (!stopped) {
        try { disableJournalTx.immediate(); } catch { /* ignore if db closed */ }
      }
      return;
    }

    degraded = false;
    consecutiveFailures = 0;
    retryAfter = 0;
    admission.reset();
    recoveryReason = 'initializing';
    const signal = lifecycle.signal;
    initPromise = loadUsearch().then(lib => {
      if (stopped || signal.aborted) return;
      usearchLib = lib;
      const latestDims = enabledDimensions();
      if (latestDims === undefined) return;
      tryRecoverFromDisk(lib, latestDims);
      scheduleTimer(active ? maintenanceIntervalMs : 0);
    }).catch(() => {
      recoveryReason = 'usearch-unavailable';
    });
  }

  function stop(): Promise<void> | undefined {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    lifecycle.abort();
    active = undefined;
    blockedSync = undefined;
    const pending = activeTask;
    if (!pending) return undefined;
    return pending.then(() => undefined, () => undefined);
  }

  return {
    isReady(generation: number): boolean {
      return !stopped && !degraded && enabledDimensions() !== undefined && active !== undefined &&
        active.stamp.generation === generation && blockedSync === undefined;
    },
    searchCandidates,
    syncActive() {
      const target = readStamp();
      rollPolicy.observe(target, performance.now());
      return syncTo(target);
    },
    shouldDeferDerivedWrites,
    overlayPressure,
    reconfigure,
    maintain,
    async waitForReady() {
      await initPromise;
    },
    stop,
    status() {
      return {
        enabled: enabledDimensions() !== undefined,
        degraded,
        consecutiveFailures,
        activeFile: active?.file,
        recoveryReason,
      };
    },
  };
}
