import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { mergeConfig } from '../dist/config/config.js';
import { embeddingFingerprint } from '../dist/llm/embedding.js';
import { createMemorySearch } from '../dist/recall/search.js';
import { openMemoryDb } from '../dist/storage/db.js';
import { createVectorEngine, loadUsearch, vectorScanLimit } from '../dist/vectors/index.js';

const dimensions = 256;
const bot = { platform: 'onebot', accountId: '42' };
const grant = { role: 'user', requesterId: '100', messageType: 'group', chatId: '10', capabilities: ['read_memory'] };

/** Deterministic int8 vector; the target row reuses the query so it wins by a wide margin. */
function pattern(seed, output) {
  let bits = (seed ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < output.length; i++) {
    if (i % 32 === 0) {
      bits ^= bits << 13; bits >>>= 0;
      bits ^= bits >>> 17;
      bits ^= bits << 5; bits >>>= 0;
    }
    output.writeInt8(((bits >>> (i % 32)) & 0xff) - 128, i);
  }
  return output;
}

function int8ToFloat(buf) {
  const out = new Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf.readInt8(i) / 127;
  return out;
}

function seed(db, count) {
  const now = Date.now();
  const target = pattern(7, Buffer.alloc(dimensions));
  const insert = db.prepare(`INSERT INTO semantic_memories (
    id, scope_type, chat_id, subject_id, category, sub_category, content, content_segmented,
    status, origin, temporal_type, valid_until, evidence_count, last_evidence_day,
    created_at, last_supported_at, updated_at, deleted
  ) VALUES (?, 'group', '10', NULL, 'domain_fact', NULL, ?, ?, 'confirmed', 'auto', 'permanent', NULL, 1, '2026-12-08', ?, ?, ?, 0)`);
  const putEntry = db.prepare(`INSERT INTO vector_entries (vec_id, target_type, target_id, scope_type, chat_id, subject_id, active)
    VALUES (?, 'semantic', ?, 'group', '10', NULL, 1)`);
  const putVec = db.prepare('INSERT INTO memory_vectors (vec_id, generation, vec) VALUES (?, 1, ?)');
  db.transaction(() => {
    db.prepare("UPDATE system_meta SET value = '1' WHERE key = 'active_vector_generation'").run();
    for (let vecId = 1; vecId <= count; vecId++) {
      const content = vecId === 1 ? 'orchid anchor' : `filler ${vecId}`;
      insert.run(`m${vecId}`, content, content, now, now, now);
      putEntry.run(vecId, `m${vecId}`);
      putVec.run(vecId, vecId === 1 ? target : pattern(vecId, Buffer.alloc(dimensions)));
    }
  })();
  return target;
}

function makeConfig(queryBuf, annEnabled) {
  const queryFloat = int8ToFloat(queryBuf);
  return mergeConfig({}, {
    triggers: { pollIntervalMs: 60_000 },
    retrieval: { annIndex: annEnabled ? 'enabled' : 'disabled' },
    embedding: {
      mode: 'custom_provider',
      fingerprint: `vector-limit-${dimensions}`,
      dimensions,
      destination: 'local',
      async embedBatch(texts) {
        return texts.map(() => queryFloat);
      },
    },
  });
}

test('the reader ranks exactly up to vectorScanLimit and hands over to ANN one row above', { timeout: 120_000 }, async t => {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-vector-limit-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-vector-limit-[a-z0-9]{6}$/i);
    rmSync(resolved, { recursive: true });
  });
  await loadUsearch().catch(() => undefined);
  const lifecycle = new AbortController().signal;

  for (const count of [vectorScanLimit - 1, vectorScanLimit, vectorScanLimit + 1]) {
    const dir = join(root, String(count));
    mkdirSync(dir);
    const db = openMemoryDb(dir, 'NORMAL');
    try {
      const query = seed(db, count);
      const config = makeConfig(query, true);
      db.prepare(`INSERT INTO system_meta(key, value) VALUES ('embedding_fingerprint', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(embeddingFingerprint(config.embedding));
      const authority = new AccessAuthority();
      const access = authority.forBot({ bot, db });
      const ctx = authority.issue(bot, grant);

      const vectorEngine = createVectorEngine({
        db,
        access,
        botDir: dir,
        getConfig: () => config,
        annOptions: { autoSchedule: false },
      });
      vectorEngine.reconfigure();
      await vectorEngine.waitForReady();
      try {
        const diag = await vectorEngine.searchWithDiagnostics(ctx, ['orchid'], { depth: 5, now: Date.now() });
        const search = createMemorySearch({
          db,
          access,
          getConfig: () => config,
          vectorRetrieval: vectorEngine,
          getClosingSignal: () => lifecycle,
          getRerankerEpochSignal: () => lifecycle,
        });
        const res = await search.searchMemory(ctx, { keywords: ['orchid'], limit: 5 });
        const target = res.items.find(hit => hit.id === 'm1');
        assert.ok(target, `${count}: the lexical hit must survive`);
        if (count <= vectorScanLimit) {
          assert.equal(diag.annReason, undefined, `${count}: exact scan must not touch the ANN path`);
        } else {
          assert.ok(diag.annReason, `${count}: one row past the limit must enter the ANN path`);
        }
      } finally {
        await vectorEngine.stop();
      }
    } finally { db.close(); }
  }
});

test('one row past the scan limit falls back to exact vector scan when ANN is unavailable', { timeout: 120_000 }, async t => {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-vector-limit-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-vector-limit-[a-z0-9]{6}$/i);
    rmSync(resolved, { recursive: true });
  });
  await loadUsearch().catch(() => undefined);
  const scanLimit = 2;

  for (const annMode of ['absent', 'not-ready']) {
    const dir = join(root, annMode);
    mkdirSync(dir);
    const db = openMemoryDb(dir, 'NORMAL');
    try {
      const query = seed(db, scanLimit + 1);
      const config = makeConfig(query, annMode === 'not-ready');
      db.prepare(`INSERT INTO system_meta(key, value) VALUES ('embedding_fingerprint', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(embeddingFingerprint(config.embedding));
      const authority = new AccessAuthority();
      const access = authority.forBot({ bot, db });
      const ctx = authority.issue(bot, grant);

      const vectorEngine = createVectorEngine({
        db,
        access,
        ...(annMode === 'absent' ? {} : { botDir: dir }),
        getConfig: () => config,
        scanLimit,
        annOptions: { autoSchedule: false },
      });
      vectorEngine.reconfigure();
      await vectorEngine.waitForReady();
      try {
        const diag = await vectorEngine.searchWithDiagnostics(ctx, ['unmatched query'], {
          depth: 5,
          now: Date.now(),
          excludeExpired: true,
        });
        assert.ok(diag.route === 'exact_usearch' || diag.route === 'exact_js', `${annMode}: exact route`);
        assert.equal(diag.candidateCount, scanLimit + 1);
        assert.ok(diag.hits[0].some(hit => hit.targetId === 'm1'), `${annMode}: exact vector hit must survive`);
      } finally {
        await vectorEngine.stop();
      }
    } finally { db.close(); }
  }
});
