import { fork } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldToIpc } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dimensions } from '../vector-fixture.mjs';
import { readDrillSourceStamp } from './source-clock.mjs';
import { digest, drillCheckpoint, drillVectorRows, indexFilename, newDrillIndex, writeDrillCheckpoint } from './snapshot-index.mjs';

const script = fileURLToPath(import.meta.url);
const batchRows = 1024;
const recordBytes = 8 + dimensions;
const stageName = 'candidate.usearch';
const scratchName = 'vectors.bin';
const jobPattern = /^ann-job-[a-z0-9]{6}$/i;
const sourcePollMs = 100;
const running = new WeakSet();

function sourceMismatch(current, captured) {
  if (current.generation !== captured.generation) return 'generation-mismatch';
  if (current.sequence !== captured.sequence) return 'sequence-mismatch';
}

function capture(db, path, maxRows) {
  return db.transaction(() => {
    const stamp = readDrillSourceStamp(db);
    const output = openSync(path, 'wx', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(recordBytes * batchRows);
      let count = 0;
      for (const { rowid, vec } of drillVectorRows(db).iterate(stamp.generation)) {
        if (count >= maxRows) return { status: 'row-limit' };
        if (rowid <= 0n || vec.length !== dimensions) throw new Error('Unexpected ANN drill vector row');
        const offset = (count++ % batchRows) * recordBytes;
        buffer.writeBigUInt64LE(rowid, offset);
        vec.copy(buffer, offset + 8);
        if (count % batchRows === 0) writeFileSync(output, buffer);
      }
      if (count % batchRows !== 0) writeFileSync(output, buffer.subarray(0, (count % batchRows) * recordBytes));
      return { status: 'captured', stamp, count };
    } finally { closeSync(output); }
  }).deferred();
}

async function build(stage, scratch, count) {
  const index = newDrillIndex();
  const input = openSync(scratch, 'r');
  try {
    const buffer = Buffer.allocUnsafe(recordBytes * batchRows);
    for (let offset = 0; offset < count; offset += batchRows) {
      const n = Math.min(count - offset, batchRows);
      const end = n * recordBytes;
      for (let used = 0; used < end;) {
        const bytes = readSync(input, buffer, used, end - used, null);
        if (!bytes) throw new Error('Incomplete ANN drill vector snapshot');
        used += bytes;
      }
      const keys = new BigUint64Array(n);
      const matrix = new Int8Array(n * dimensions);
      for (let i = 0; i < n; i++) {
        keys[i] = buffer.readBigUInt64LE(i * recordBytes);
        matrix.set(buffer.subarray(i * recordBytes + 8, (i + 1) * recordBytes), i * dimensions);
      }
      index.add(keys, matrix, 1);
      await yieldToIpc();
    }
  } finally { closeSync(input); }
  if (index.size() !== count) throw new Error('Unexpected ANN drill index size');
  index.save(stage);
  const fd = openSync(stage, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

async function worker(dir, job, maxRows) {
  const scratch = join(job, scratchName);
  const started = performance.now();
  const db = new Database(join(dir, 'memory.db'), { readonly: true, fileMustExist: true, timeout: 1000 });
  let captured;
  try { captured = capture(db, scratch, maxRows); } finally { db.close(); }
  if (captured.status !== 'captured') return captured;
  const { stamp, count } = captured;
  const snapshotMs = performance.now() - started;
  process.send({ kind: 'snapshot', stamp, count });
  const stage = join(job, stageName);
  await build(stage, scratch, count);
  return { status: 'built', stamp, count, sha256: digest(stage), snapshotMs,
    workerMs: performance.now() - started, peakRssMiB: process.resourceUsage().maxRSS / 1024 };
}

function runWorker(dir, job, { maxRows, timeoutMs, onSnapshot, signal, readCommittedStamp }) {
  return new Promise((resolve, reject) => {
    const child = fork(script, ['--background-worker', dir, job, String(maxRows)], { execArgv: [] });
    let timedOut = false;
    let result;
    let failure;
    let stale;
    let sourceWatch;
    let foreground = Promise.resolve();
    const abort = () => { clearInterval(sourceWatch); child.kill('SIGKILL'); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    child.on('message', message => {
      if (message.kind === 'result') {
        clearInterval(sourceWatch);
        result = message.result;
      }
      if (message.kind === 'snapshot' && !signal?.aborted && !timedOut) {
        const { stamp, count } = message;
        if (readCommittedStamp) {
          const checkSource = () => {
            try {
              const current = readCommittedStamp();
              const reason = current && sourceMismatch(current, stamp);
              if (reason) {
                stale = { status: 'stale', reason, phase: 'build' };
                abort();
              }
            } catch (error) { failure = error; abort(); }
          };
          sourceWatch = setInterval(checkSource, sourcePollMs);
          checkSource();
          if (stale || failure) return;
        }
        foreground = Promise.resolve().then(() => onSnapshot({ stamp, count }))
          .catch(error => { failure = error; abort(); });
      }
    });
    child.once('error', error => { failure = error; });
    child.once('close', async code => {
      clearInterval(sourceWatch);
      await foreground;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) resolve({ status: 'cancelled' });
      else if (failure) reject(failure);
      else if (timedOut) resolve({ status: 'timeout' });
      else if (stale) resolve(stale);
      else if (code !== 0 || !result) reject(new Error(`ANN drill worker failed (exit ${code})`));
      else resolve(result);
    });
  });
}

// Offline only. The caller owns the Core write lock and installs the clock on this writer.
export function createBackgroundRebuilder(db, botDir, { maxRows = 100_000, timeoutMs = 180_000, cancelStale = false } = {}) {
  const withCandidate = createBackgroundCandidateBuilder(db, botDir, { maxRows, timeoutMs, cancelStale });
  return (onSnapshot, options) => withCandidate(({ stage, dir, result, indexBytes, deadline, signal }) => {
    if (db.inTransaction) throw new Error('Cannot publish inside a writer transaction');
    return db.transaction(() => {
      if (signal?.aborted) return { status: 'cancelled' };
      if (performance.now() >= deadline) return { status: 'timeout' };
      const current = readDrillSourceStamp(db);
      const reason = sourceMismatch(current, result.stamp);
      if (reason) return { status: 'stale', reason };
      renameSync(stage, join(dir, indexFilename));
      writeDrillCheckpoint(db, drillCheckpoint(current, result.count, result.sha256));
      return { ...result, status: 'published', indexBytes };
    }).immediate();
  }, onSnapshot, options);
}

// The stage is private to consume(), then removed. The caller owns publication and its watermark check.
export function createBackgroundCandidateBuilder(db, botDir, { maxRows = 100_000, timeoutMs = 180_000, cancelStale = false } = {}) {
  const dir = realpathSync(botDir);
  if (db.readonly || realpathSync(db.name) !== join(dir, 'memory.db')) throw new Error('Expected the ANN drill writer');
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 100_000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new RangeError('Invalid ANN drill budget');
  // A poll on the writer must not mistake a change that may roll back for a committed watermark.
  const readCommittedStamp = cancelStale ? () => db.inTransaction ? undefined : readDrillSourceStamp(db) : undefined;

  return async function withCandidate(consume, onSnapshot = () => {}, { signal, remainingMs = timeoutMs } = {}) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (running.has(db)) return { status: 'busy' };
    if (db.inTransaction) throw new Error('Cannot rebuild inside a writer transaction');
    if (!Number.isSafeInteger(remainingMs) || remainingMs < 1) throw new RangeError('Invalid remaining ANN drill budget');
    const limit = Math.min(timeoutMs, remainingMs);
    const deadline = performance.now() + limit;
    running.add(db);
    let job;
    try {
      job = mkdtempSync(join(dir, 'ann-job-'));
      const result = await runWorker(dir, job, { maxRows, timeoutMs: limit, onSnapshot, signal, readCommittedStamp });
      if (result.status !== 'built') return result;
      const stage = join(job, stageName);
      const info = lstatSync(stage);
      if (!info.isFile() || info.nlink !== 1 || info.size === 0) throw new Error('Invalid ANN drill staging file');
      return await consume({ stage, dir, result, indexBytes: info.size, deadline, signal });
    } finally {
      try {
        if (job) {
          const resolved = realpathSync(job);
          if (resolved !== job || dirname(resolved) !== dir || !jobPattern.test(basename(resolved))) {
            throw new Error('Unexpected ANN drill work directory');
          }
          rmSync(resolved, { recursive: true });
        }
      } finally { running.delete(db); }
    }
  };
}

// Only remove known files from abandoned jobs, never recurse or touch a live builder's staging files.
export function reclaimBackgroundJobs(db, dir) {
  if (running.has(db)) return { complete: false, removed: 0 };
  if (realpathSync(db.name) !== join(dir, 'memory.db')) throw new Error('Invalid ANN staging directory');
  let removed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !jobPattern.test(entry.name)) continue;
    const job = join(dir, entry.name);
    if (realpathSync(job) !== job) continue;
    const names = readdirSync(job);
    if (names.some(name => {
      if (name !== stageName && name !== scratchName) return true;
      const info = lstatSync(join(job, name));
      return !info.isFile() || info.nlink !== 1;
    })) continue;
    for (const name of names) unlinkSync(join(job, name));
    rmdirSync(job);
    removed++;
  }
  return { complete: true, removed };
}

if (process.argv[2] === '--background-worker') {
  const [, , , dir, job, rows] = process.argv;
  const maxRows = Number(rows);
  if (!process.send || realpathSync(dir) !== dir || realpathSync(job) !== job || dirname(job) !== dir ||
      !jobPattern.test(basename(job)) || !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 100_000) {
    throw new Error('Expected an isolated ANN drill worker');
  }
  const parentDisconnected = () => process.exit(1);
  process.once('disconnect', parentDisconnected);
  process.send({ kind: 'result', result: await worker(dir, job, maxRows) }, error => {
    if (error) throw error;
    process.off('disconnect', parentDisconnected);
    process.disconnect();
  });
}
