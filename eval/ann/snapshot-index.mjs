import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Index, MetricKind, ScalarKind } from 'usearch';
import { acquireLock, openMemoryDb } from '../../dist/storage/db.js';
import { dimensions } from '../vector-fixture.mjs';
import { readDrillSourceStamp } from './source-clock.mjs';

export const newDrillIndex = () => new Index({ dimensions, metric: MetricKind.Cos, quantization: ScalarKind.I8, connectivity: 16,
  expansion_add: 128, expansion_search: 128, multi: false });
const format = 'isla-ann-recovery/1';
export const indexFilename = 'vectors.usearch';
export const stagingFilename = `${indexFilename}.tmp`;
export const nativeFilename = `${indexFilename}.build.tmp`;
export const checkpointKey = 'ann_drill_checkpoint';

function* chunks(path) {
  const input = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes;
    while ((bytes = readSync(input, buffer)) > 0) yield buffer.subarray(0, bytes);
  } finally { closeSync(input); }
}

export function digest(path) {
  const hash = createHash('sha256');
  for (const chunk of chunks(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function drillVectorRows(db, { byKey = false } = {}) {
  return db.prepare(`SELECT v.vec_id AS rowid, v.vec, ve.valid_until AS expires
    FROM memory_vectors v JOIN vector_entries ve ON ve.vec_id = v.vec_id
    LEFT JOIN chat_governance g
      ON g.scope = CASE ve.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END AND g.chat_id = ve.chat_id
    WHERE v.generation = ? AND ve.active = 1
    AND ve.scope_type IN ('group', 'group_member') AND ve.chat_id = '10'
    AND coalesce(g.collect_enabled, 1) <> 0 ${byKey ? 'AND v.vec_id = ?' : 'ORDER BY v.vec_id'}`).safeIntegers();
}

export function drillCheckpoint({ generation, sequence }, count, sha256) {
  return { format, index_generation: generation, last_applied_seq: sequence, count, sha256 };
}

export function writeDrillCheckpoint(db, checkpoint) {
  db.prepare(`INSERT INTO system_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(checkpointKey, JSON.stringify(checkpoint));
}

function loadPublished(path, raw, generation, sequence) {
  if (raw === undefined) return { reason: 'missing-checkpoint' };
  try {
    const checkpoint = JSON.parse(raw);
    if (checkpoint.format !== format || !/^[0-9a-f]{64}$/.test(checkpoint.sha256) ||
        !Number.isSafeInteger(checkpoint.count) || checkpoint.count < 0) return { reason: 'invalid-checkpoint' };
    if (checkpoint.index_generation !== generation) return { reason: 'generation-mismatch' };
    if (checkpoint.last_applied_seq !== sequence) return { reason: 'sequence-mismatch' };
    if (digest(path) !== checkpoint.sha256) return { reason: 'invalid-file' };
    // The drill loads a private copy so it never holds a Windows mmap across a rename.
    const index = newDrillIndex();
    index.load(path);
    if (index.size() !== checkpoint.count) return { reason: 'invalid-file' };
    return { index };
  } catch {
    return { reason: 'invalid-file' };
  }
}

// Offline only: all source writes must run through the instrumented drill connection.
export async function openDrillIndex(dir, { rebuild, onStage = () => {} }) {
  const unlock = acquireLock(dir);
  try {
    const db = openMemoryDb(dir, 'FULL');
    try {
      const meta = db.prepare('SELECT value FROM system_meta WHERE key = ?').pluck();
      const { generation, sequence } = readDrillSourceStamp(db);
      const published = join(dir, indexFilename);
      const stage = join(dir, stagingFilename);
      const native = join(dir, nativeFilename);
      const existing = loadPublished(published, meta.get(checkpointKey), generation, sequence);
      if (!rebuild) return existing;

      const removeStaging = () => {
        rmSync(stage, { force: true });
        rmSync(native, { force: true });
      };
      removeStaging();
      if (existing.index) return existing;

      const rows = drillVectorRows(db).all(generation);
      const index = newDrillIndex();
      const matrix = new Int8Array(rows.length * dimensions);
      const keys = BigUint64Array.from(rows, ({ rowid, vec }, i) => {
        if (vec.length !== dimensions) throw new Error('Unexpected vector width in ANN drill');
        matrix.set(vec, i * dimensions);
        return BigInt(rowid);
      });
      if (keys.length) index.add(keys, matrix, 1);

      try {
        index.save(native);
        const hash = createHash('sha256');
        const output = openSync(stage, 'wx', 0o600);
        try {
          let first = true;
          for (const chunk of chunks(native)) {
            writeFileSync(output, chunk);
            hash.update(chunk);
            if (first) {
              first = false;
              await onStage('partial-write');
            }
          }
          fsyncSync(output);
        } finally { closeSync(output); }

        const checkpoint = drillCheckpoint({ generation, sequence }, rows.length, hash.digest('hex'));
        renameSync(stage, published);
        await onStage('after-rename');
        // If killed between rename and this commit, startup rejects the mismatched pair.
        writeDrillCheckpoint(db, checkpoint);
        return { index, rebuiltFrom: existing.reason };
      } finally { removeStaging(); }
    } finally { db.close(); }
  } finally { unlock(); }
}
