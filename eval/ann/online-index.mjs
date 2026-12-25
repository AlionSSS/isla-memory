import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldToWriter } from 'node:timers/promises';
import { exactSearch, MetricKind } from 'usearch';
import { dimensions } from '../vector-fixture.mjs';
import { createBackgroundCandidateBuilder, reclaimBackgroundJobs } from './background-index.mjs';
import { createDeltaOverlay, overlayJournalLimit } from './delta-overlay.mjs';
import { createOnlineRollPolicy, onlineRestartReplayLimit, onlineRollAfter } from './online-roll-policy.mjs';
import { journalTable, readDrillSourceStamp } from './source-clock.mjs';
import { digest, drillVectorRows, newDrillIndex } from './snapshot-index.mjs';

export const onlineCheckpointKey = 'ann_drill_online_checkpoint';
const filePattern = /^ann-base-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.usearch$/;
const format = 'isla-ann-online/1';
const batchSize = 64;
export { onlineRestartReplayLimit, onlineRollAfter } from './online-roll-policy.mjs';
const trimBatchSize = 512;
const running = new WeakSet();
const sameStamp = (a, b) => a.generation === b.generation && a.sequence === b.sequence;
const scanNative = (matrix, query, k) => exactSearch(matrix, query, dimensions, k, MetricKind.Cos, 1);

async function verifyReclaimBase(path, sha256) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Unusable ANN base for reclamation');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== sha256) throw new Error('Unusable ANN base for reclamation');
}

// Offline only. A read-only connection can query but never publish or reclaim.
// Search is fixed to the public group fixture.
export function openOnlineDrill(db, dir, { querySyncControl = false, adaptiveRoll = false, deltaOverlay = false } = {}) {
  const root = realpathSync(dir);
  if (db.readonly && realpathSync(db.name) !== join(root, 'memory.db')) throw new Error('Expected the ANN drill reader');
  const withCandidate = db.readonly ? undefined : createBackgroundCandidateBuilder(db, root);
  const rollPolicy = adaptiveRoll ? createOnlineRollPolicy() : undefined;
  const committed = () => {
    if (!db.readonly && db.inTransaction) throw new Error('Expected a committed ANN source');
    return readDrillSourceStamp(db);
  };
  const byKey = drillVectorRows(db, { byKey: true });
  const changes = db.prepare(`SELECT seq, row_key, previous_key FROM ${journalTable}
    WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`).safeIntegers();
  const readManifest = db.prepare('SELECT value FROM system_meta WHERE key = ?').pluck();
  const putManifest = db.prepare(`INSERT INTO system_meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  const trimPrefix = db.prepare(`DELETE FROM ${journalTable} WHERE seq IN (
    SELECT seq FROM ${journalTable} WHERE seq <= ? ORDER BY seq LIMIT ?)`);
  const manifestKey = () => readManifest.get(onlineCheckpointKey);
  const load = (path, count) => {
    const index = newDrillIndex();
    index.load(path);
    if (index.size() !== count) throw new Error('ANN snapshot size mismatch');
    return index;
  };
  // Both arms share the same disk manifest: immutable base at S and durable journal above S.
  const fromBase = (file, stamp, index, raw) => ({ file, baseSequence: stamp.sequence, stamp, index, raw,
    overlay: deltaOverlay ? createDeltaOverlay(deltaOverlay === 'js' ? undefined : scanNative) : undefined });
  const checkBase = (snapshot, target) => {
    if (target.generation !== snapshot.generation) return 'generation-mismatch';
    if (target.sequence - snapshot.sequence > (deltaOverlay ? overlayJournalLimit : onlineRestartReplayLimit)) {
      return deltaOverlay ? 'delta-journal-limit' : 'journal-limit';
    }
  };

  function replay(state, target) {
    if (state.stamp.generation !== target.generation) return 'generation-mismatch';
    if (state.overlay && target.sequence - state.baseSequence > overlayJournalLimit) return 'delta-journal-limit';
    const { sequence } = state.stamp;
    const n = Math.min(batchSize, target.sequence - sequence);
    if (n < 0) return 'journal-gap';
    if (n === 0) return;
    const batch = changes.all(sequence, target.sequence, n);
    if (batch.length !== n || batch.some(({ seq }, i) => seq !== BigInt(sequence + i + 1))) return 'journal-gap';
    if (batch.some(({ row_key }) => row_key === null)) return 'bulk-change';

    // Journal entries identify dirty keys. Re-read their current rows instead of storing private vectors twice.
    const keys = new Set(batch.flatMap(({ row_key, previous_key }) => previous_key === null ? [row_key] : [row_key, previous_key]));
    for (const key of keys) {
      const row = byKey.get(target.generation, key);
      if (row && row.vec.length !== dimensions) throw new Error('Invalid ANN journal vector width');
      const vec = row && new Int8Array(row.vec.buffer, row.vec.byteOffset, row.vec.length);
      if (state.overlay) {
        const reason = state.overlay.set(key, vec, row?.expires);
        if (reason) return reason;
        continue;
      }
      if (state.index.contains(key)) state.index.remove(key);
      if (vec) state.index.add(key, vec, 1);
      if (state.index.count(key) !== (row ? 1 : 0)) throw new Error('ANN journal key count mismatch');
    }
    state.stamp = { ...target, sequence: sequence + n };
  }

  function restore(state, target) {
    do {
      const reason = replay(state, target);
      if (reason) return reason;
    } while (!sameStamp(state.stamp, target));
  }

  let active;
  let recoveryReason = 'missing-checkpoint';
  const raw = manifestKey();
  if (raw !== undefined) {
    try {
      const { file, snapshot, count, sha256, publishedSequence, version } = JSON.parse(raw);
      const target = committed();
      if (version !== format || !filePattern.test(file) || !Number.isSafeInteger(count) || count < 0 ||
          !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(snapshot.generation) ||
          !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence < 0 ||
          !Number.isSafeInteger(publishedSequence) || publishedSequence < snapshot.sequence || publishedSequence > target.sequence) {
        throw new Error('Invalid ANN manifest');
      }
      const reason = checkBase(snapshot, target);
      if (reason) recoveryReason = reason;
      else {
        if (digest(join(root, file)) !== sha256) throw new Error('Invalid ANN manifest');
        const recovered = fromBase(file, snapshot, load(join(root, file), count), raw);
        recoveryReason = restore(recovered, target);
        if (!recoveryReason) active = recovered;
      }
    } catch { recoveryReason = 'invalid-checkpoint'; }
  }

  let blockedSync;
  function syncTo(target) {
    if (!active) return { status: 'fallback', reason: recoveryReason };
    try {
      // Bound one write-side call by the in-memory watermark, not by the age of the disk snapshot.
      const reason = replay(active, target);
      blockedSync = reason ? { target, reason } : undefined;
      if (reason) return { status: 'fallback', reason };
      return sameStamp(active.stamp, target) ? { status: 'ready', stamp: active.stamp } : { status: 'fallback', reason: 'active-lag' };
    } catch {
      // Native mutation may have stopped midway through a batch. Only a reload/rebuild can trust it again.
      active = undefined;
      recoveryReason = 'sync-failed';
      return { status: 'fallback', reason: recoveryReason };
    }
  }

  function searchAt(target, query, k) {
    const reason = !active ? recoveryReason : active.stamp.generation !== target.generation ? 'generation-mismatch' :
      !sameStamp(active.stamp, target) ? (blockedSync && sameStamp(blockedSync.target, target) ? blockedSync.reason : 'active-lag') : undefined;
    if (reason) return { status: 'fallback', reason, matches: [] };
    const now = Date.now();
    if (active.overlay) {
      const matches = active.overlay.search(active.index, query, k, key => {
        const row = byKey.get(target.generation, key);
        return row && (row.expires === null || row.expires > now);
      }, now);
      return { status: 'ann', file: active.file, stamp: active.stamp, matches, deltaKeys: active.overlay.size };
    }
    const { keys, distances } = active.index.search(query, k, 1);
    const matches = [...keys].flatMap((key, i) => {
      const row = byKey.get(target.generation, key);
      return row && (row.expires === null || row.expires > now) ? [{ key, distance: distances[i] }] : [];
    });
    return { status: 'ann', file: active.file, stamp: active.stamp, matches };
  }

  const search = (query, k = 10) => searchAt(committed(), query, k);
  const syncActive = () => {
    const target = committed();
    rollPolicy?.observe(target, performance.now());
    return syncTo(target);
  };
  // Benchmark-only control: one watermark read, same replay and search as the write-side path.
  function searchWithSync(query, k = 10) {
    const target = committed();
    syncTo(target);
    return searchAt(target, query, k);
  }

  async function buildAndPublish({ onSnapshot, onReplayBatch, onPublication, signal, remainingMs } = {}) {
    const started = performance.now();
    const outcome = await withCandidate(async ({ stage, result, deadline }) => {
      const file = `ann-base-${randomUUID()}.usearch`;
      const path = join(root, file);
      const snapshot = result.stamp;
      const stop = () => signal?.aborted ? 'cancelled' : performance.now() >= deadline ? 'timeout' : undefined;
      const check = target => checkBase(snapshot, target);
      const blocked = stop() ?? check(committed());
      if (blocked) return { status: blocked };
      const candidate = fromBase(file, snapshot, load(stage, result.count));
      renameSync(stage, path);
      let published = false;
      try {
        for (;;) {
          const stopped = stop();
          if (stopped) return { status: stopped };
          const target = committed();
          const unsupported = check(target);
          if (unsupported) return { status: unsupported };
          const previous = candidate.stamp.sequence;
          const reason = replay(candidate, target);
          if (reason) return { status: reason };
          if (onReplayBatch && candidate.stamp.sequence > previous) await onReplayBatch(candidate.stamp);
          if (onPublication && sameStamp(candidate.stamp, target)) {
            await onPublication({ stage: 'before-pointer-commit', file, snapshot, stamp: candidate.stamp });
          }
          const interrupted = stop();
          if (interrupted) return { status: interrupted };
          if (db.inTransaction) throw new Error('Cannot switch ANN indexes inside a writer transaction');
          // Do not mutate or save either index while holding the SQLite write transaction.
          const checkpoint = db.transaction(() => {
            if (!sameStamp(candidate.stamp, readDrillSourceStamp(db))) return;
            const raw = JSON.stringify({ version: format, file, snapshot,
              count: result.count, sha256: result.sha256, publishedSequence: candidate.stamp.sequence });
            putManifest.run(onlineCheckpointKey, raw);
            return raw;
          }).immediate();
          if (checkpoint) {
            published = true;
            candidate.raw = checkpoint;
            try {
              // Fault injection only. No yield between commit and activation in ordinary use.
              if (onPublication) await onPublication({ stage: 'after-pointer-commit', file, snapshot, stamp: candidate.stamp });
            } finally {
              active = candidate;
              blockedSync = undefined;
            }
            return { ...result, status: 'published', file, snapshot, stamp: candidate.stamp, count: candidate.index.size(),
              ...(candidate.overlay && { deltaKeys: candidate.overlay.size }) };
          }
          await yieldToWriter();
        }
      } finally {
        if (!published) rmSync(path, { force: true });
      }
    }, onSnapshot, { signal, remainingMs });
    if (outcome.status === 'published') rollPolicy?.recordBuild(performance.now() - started);
    return outcome;
  }

  async function exclusive(action) {
    if (!withCandidate) throw new Error('Expected the ANN drill writer');
    if (running.has(db)) return { status: 'busy' };
    committed();
    running.add(db);
    try { return await action(); } finally { running.delete(db); }
  }

  let reclaimed;
  async function reclaim(state, { onReclaim, signal }) {
    const result = { status: 'complete', trimmed: 0, files: 0, jobs: 0 };
    if (reclaimed === state.raw) return result;
    const { sha256 } = JSON.parse(state.raw);
    await verifyReclaimBase(join(root, state.file), sha256);

    const ownsCheckpoint = () => {
      committed();
      if (active !== state || manifestKey() !== state.raw) throw new Error('Cannot reclaim against a different ANN checkpoint');
    };
    // The file contains only the snapshot. Recovery still needs entries up to and beyond publication.
    const trim = db.transaction(() => trimPrefix.run(state.baseSequence, trimBatchSize).changes);
    for (;;) {
      if (signal?.aborted) return { ...result, status: 'cancelled' };
      ownsCheckpoint();
      const removed = trim.immediate();
      result.trimmed += removed;
      if (removed && onReclaim) await onReclaim({ stage: 'after-journal-batch', ...result });
      if (removed < trimBatchSize) break;
      await yieldToWriter();
    }

    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (signal?.aborted) return { ...result, status: 'cancelled' };
      if (entry.name === state.file || !filePattern.test(entry.name) || !entry.isFile()) continue;
      ownsCheckpoint();
      const path = join(root, entry.name);
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1) continue;
      unlinkSync(path);
      result.files++;
      if (onReclaim) await onReclaim({ stage: 'after-base-unlink', file: entry.name, ...result });
    }
    if (signal?.aborted) return { ...result, status: 'cancelled' };
    ownsCheckpoint();
    const jobs = reclaimBackgroundJobs(db, root);
    result.jobs = jobs.removed;
    if (jobs.complete) reclaimed = state.raw;
    else result.status = 'staging-busy';
    return result;
  }

  const rebuild = options => exclusive(() => buildAndPublish(options));
  const maintain = (options = {}) => exclusive(async () => {
    if (options.signal?.aborted) return { status: 'cancelled' };
    const target = committed();
    rollPolicy?.observe(target, performance.now());
    const plan = rollPolicy?.plan();
    const diagnostics = plan && { rollPlan: { ...plan, ...(active && { snapshotDebt: target.sequence - active.baseSequence }) } };
    let publication;
    if (!active || blockedSync || active.stamp.generation !== target.generation ||
        target.sequence - active.baseSequence >= (plan?.rollAfter ?? onlineRollAfter)) {
      publication = await buildAndPublish(options);
      if (publication.status !== 'published') return { ...publication, ...diagnostics };
    }
    const cleanup = active && sameStamp(active.stamp, committed()) ? await reclaim(active, options) : { status: 'active-lag' };
    return publication ? { status: 'published', publication, cleanup, ...diagnostics } : { status: 'current', cleanup, ...diagnostics };
  });

  function overlayPressure() {
    const target = committed();
    if (!active?.overlay || blockedSync || !sameStamp(active.stamp, target)) return;
    return { baseSequence: active.baseSequence, deltaKeys: active.overlay.size, journalEntries: target.sequence - active.baseSequence };
  }

  return { search, syncActive, rebuild, maintain, ...(deltaOverlay && { overlayPressure }), ...(querySyncControl && { searchWithSync }) };
}
