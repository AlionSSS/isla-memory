import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldToIpc } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { assertAnnDimensions } from './ann-roll-policy.js';
import type { SourceStamp } from './ann-roll-policy.js';

const BATCH_ROWS = 1_024;
const STAGE_NAME = 'candidate.usearch';
const SCRATCH_NAME = 'vectors.bin';
const JOB_PATTERN = /^ann-job-[a-z0-9]{6}$/i;
const MAX_ROWS_CAP = 100_000;

interface CapturedSnapshot {
  readonly status: 'captured';
  readonly stamp: SourceStamp;
  readonly count: number;
}

type CaptureOutcome = CapturedSnapshot | { readonly status: 'row-limit' };

export type WorkerBuildResult =
  | {
      readonly status: 'built';
      readonly stamp: SourceStamp;
      readonly count: number;
      readonly dimensions: number;
      readonly sha256: string;
      readonly snapshotMs: number;
      readonly workerMs: number;
    }
  | { readonly status: 'row-limit' };

function digestFile(path: string): string {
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

function readCommittedStamp(db: Database.Database): SourceStamp {
  const row = db.prepare<[], { generation: number; sequence: number }>(`SELECT
    CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER) AS generation,
    CAST((SELECT value FROM system_meta WHERE key = 'vector_journal_seq') AS INTEGER) AS sequence`).get();
  if (!row || !Number.isSafeInteger(row.generation) || row.generation < 0 ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 0) {
    throw new Error('Missing vector index source stamp');
  }
  return { generation: row.generation, sequence: row.sequence };
}

function captureSnapshot(db: Database.Database, scratchPath: string, dimensions: number, maxRows: number): CaptureOutcome {
  const recordBytes = 8 + dimensions;
  const rows = db.prepare<[number], { rowid: bigint; vec: Buffer }>(`SELECT v.vec_id AS rowid, v.vec
    FROM memory_vectors v JOIN vector_entries ve ON ve.vec_id = v.vec_id
    WHERE v.generation = ? AND ve.active = 1
    ORDER BY v.vec_id`).safeIntegers();

  return db.transaction((): CaptureOutcome => {
    const stamp = readCommittedStamp(db);
    const output = openSync(scratchPath, 'wx', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(recordBytes * BATCH_ROWS);
      let count = 0;
      for (const { rowid, vec } of rows.iterate(stamp.generation)) {
        if (count >= maxRows) return { status: 'row-limit' };
        if (rowid <= 0n || vec.length !== dimensions) {
          throw new Error(`Unexpected vector row (rowid=${String(rowid)}, width=${vec.length}, expected=${dimensions})`);
        }
        const offset = (count % BATCH_ROWS) * recordBytes;
        buffer.writeBigUInt64LE(rowid, offset);
        vec.copy(buffer, offset + 8);
        count++;
        if (count % BATCH_ROWS === 0) writeFileSync(output, buffer);
      }
      if (count % BATCH_ROWS !== 0) writeFileSync(output, buffer.subarray(0, (count % BATCH_ROWS) * recordBytes));
      return { status: 'captured', stamp, count };
    } finally {
      closeSync(output);
    }
  }).deferred();
}

async function buildBaseIndex(stagePath: string, scratchPath: string, dimensions: number, count: number): Promise<void> {
  const { Index, MetricKind, ScalarKind } = await import('usearch');
  const index = new Index({
    dimensions,
    metric: MetricKind.Cos,
    quantization: ScalarKind.I8,
    connectivity: 16,
    expansion_add: 128,
    expansion_search: 128,
    multi: false,
  });
  const recordBytes = 8 + dimensions;
  const input = openSync(scratchPath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(recordBytes * BATCH_ROWS);
    for (let offset = 0; offset < count; offset += BATCH_ROWS) {
      const n = Math.min(count - offset, BATCH_ROWS);
      const end = n * recordBytes;
      for (let used = 0; used < end;) {
        const bytes = readSync(input, buffer, used, end - used, null);
        if (!bytes) throw new Error('Incomplete vector snapshot');
        used += bytes;
      }
      const keys = new BigUint64Array(n);
      const matrix = new Int8Array(n * dimensions);
      for (let i = 0; i < n; i++) {
        keys[i] = buffer.readBigUInt64LE(i * recordBytes);
        const start = i * recordBytes + 8;
        const vec = new Int8Array(buffer.buffer, buffer.byteOffset + start, dimensions);
        matrix.set(vec, i * dimensions);
      }
      index.add(keys, matrix, 1);
      await yieldToIpc();
    }
  } finally {
    closeSync(input);
  }
  if (index.size() !== count) throw new Error(`Unexpected ANN index size: ${index.size()} (expected ${count})`);
  index.save(stagePath);
  const fd = openSync(stagePath, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function runWorker(botDir: string, jobDir: string, dimensions: number, maxRows: number): Promise<WorkerBuildResult> {
  const scratchPath = join(jobDir, SCRATCH_NAME);
  const started = performance.now();
  const db = new Database(join(botDir, 'memory.db'), { readonly: true, fileMustExist: true, timeout: 1_000 });
  let captured: CaptureOutcome;
  try {
    captured = captureSnapshot(db, scratchPath, dimensions, maxRows);
  } finally {
    db.close();
  }
  if (captured.status !== 'captured') return captured;
  const { stamp, count } = captured;
  const snapshotMs = performance.now() - started;
  process.send?.({ kind: 'snapshot', stamp, count });
  const stagePath = join(jobDir, STAGE_NAME);
  await buildBaseIndex(stagePath, scratchPath, dimensions, count);
  return {
    status: 'built',
    stamp,
    count,
    dimensions,
    sha256: digestFile(stagePath),
    snapshotMs,
    workerMs: performance.now() - started,
  };
}

if (process.argv[2] === '--ann-worker') {
  const [, , , botDir, jobDir, dimsArg, maxRowsArg] = process.argv;
  const dimensions = Number(dimsArg);
  const maxRows = Number(maxRowsArg);
  if (!process.send || !botDir || !jobDir || realpathSync(botDir) !== botDir || realpathSync(jobDir) !== jobDir ||
      dirname(jobDir) !== botDir || !JOB_PATTERN.test(basename(jobDir)) ||
      !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS_CAP) {
    throw new Error('Expected an isolated ANN worker invocation');
  }
  assertAnnDimensions(dimensions);
  const parentDisconnected = () => process.exit(1);
  process.once('disconnect', parentDisconnected);
  runWorker(botDir, jobDir, dimensions, maxRows).then(result => {
    process.send!({ kind: 'result', result }, error => {
      if (error) process.exit(1);
      process.off('disconnect', parentDisconnected);
      process.disconnect();
    });
  }).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
