import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccessAuthority } from '../dist/common/access.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { cachedUsearch, loadUsearch, usearchDiagnostics, usearchLoadFailure } from '../dist/vectors/exact-scan.js';
import { acquireLock, openMemoryDb } from '../dist/storage/db.js';

/**
 * One hybrid retrieval scenario shared by both arms of the native-unavailable test: run directly
 * (native module loads) or after registering `usearch-unavailable-hooks.mjs` (load fails).
 */
const dimensions = 256;
const alpha = Array.from({ length: dimensions }, (_, index) => (index % 7 === 0 ? 60 : 127));
const mixed = alpha.map((value, index) => (index % 3 === 0 ? -value : value));
const beta = Array.from({ length: dimensions }, (_, index) => (index % 2 === 0 ? 127 : -96));
const patterns = { alpha, beta };

function quantize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  const buffer = Buffer.alloc(vector.length);
  for (let index = 0; index < vector.length; index++) buffer.writeInt8(Math.round(vector[index] / norm * 127), index);
  return buffer;
}

export async function runScenario() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'isla-exact-fallback-'));
  const dir = join(root, '42');
  mkdirSync(dir);
  const unlock = acquireLock(dir);
  const db = openMemoryDb(dir, 'FULL');
  const now = 1_760_000_000_000;
  const bot = { platform: 'onebot', accountId: '42' };
  const authority = new AccessAuthority();
  const ctx = authority.issue(bot, { role: 'user', requesterId: '100', messageType: 'group', chatId: '10',
    capabilities: ['read_memory'] });
  const config = mergeConfig({}, { triggers: { pollIntervalMs: 60_000 },
    retrieval: { annIndex: 'disabled' },
    embedding: { mode: 'custom_provider', fingerprint: 'fallback-256', dimensions, destination: 'local',
      async embedBatch(texts) { return texts.map(text => patterns[text.trim()] ?? alpha); } } });
  const handle = createEngine({ bot, db, authority, getConfig: () => config, saveConfig() {}, touch() {}, shutdown() {} });
  try {
    const rows = [
      { id: 'a1', content: 'alpha claim one', vector: alpha },
      { id: 'a2', content: 'alpha claim two', vector: mixed },
      { id: 'b1', content: 'beta claim', vector: beta },
      { id: 'o1', content: 'alpha other chat', vector: alpha, chat: '11' },
      { id: 'n1', content: 'alpha plain note', vector: alpha },
    ];
    const origNow = Date.now;
    Date.now = () => now;
    try {
      db.transaction(() => {
        const insert = db.prepare(`INSERT INTO semantic_memories (
          id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
          status, origin, temporal_type, valid_until, evidence_count, last_evidence_day,
          created_at, last_supported_at, updated_at, deleted
        ) VALUES (?, 'group', ?, NULL, 'domain_fact', NULL, ?, ?, 'confirmed', 'auto', 'permanent', NULL, 1, '2026-12-08', ?, ?, ?, 0)`);
        const insertVecEntry = db.prepare(`INSERT INTO vector_entries (target_type, target_id, scope_type, chat_id, subject_id, active)
          VALUES ('semantic', ?, 'group', ?, NULL, 1)`);
        const putVector = db.prepare('INSERT INTO memory_vectors (vec_id, generation, vec) VALUES (?, 1, ?)');
        for (const row of rows) {
          const chat = row.chat ?? '10';
          insert.run(row.id, chat, row.content, row.content, now, now, now);
          const vecId = insertVecEntry.run(row.id, chat).lastInsertRowid;
          if (row.vector) putVector.run(vecId, quantize(row.vector));
        }
      })();
      const options = { keywords: ['alpha', 'beta'], limit: 8 };
      const first = await handle.engine.searchMemory(ctx, options);
      await loadUsearch().catch(() => undefined);
      const second = await handle.engine.searchMemory(ctx, options);
      const failure = usearchLoadFailure();
      return {
        result: first,
        stable: JSON.stringify(first) === JSON.stringify(second),
        cached: cachedUsearch() !== undefined,
        diagnostics: usearchDiagnostics(),
        failure: failure instanceof Error ? failure.message : null,
      };
    } finally {
      Date.now = origNow;
    }
  } finally {
    await handle.stopWorker();
    db.close();
    unlock();
    rmSync(realpathSync(root), { recursive: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(await runScenario())}\n`);
}
