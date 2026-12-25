import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { embeddingFingerprint } from '../dist/llm/embedding.js';
import { createVectorEngine, loadUsearch } from '../dist/vectors/index.js';
import { openMemoryDb } from '../dist/storage/db.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-v23-vec-'));
}

const bot = { platform: 'onebot', accountId: '9999' };
const DIMS = 256;

function makeVec(head) {
  const arr = new Int8Array(DIMS);
  for (let i = 0; i < head.length; i++) arr[i] = head[i];
  return Buffer.from(arr.buffer);
}

function makeFloatVec(head) {
  const arr = new Array(DIMS).fill(0);
  for (let i = 0; i < head.length; i++) arr[i] = head[i];
  return arr;
}

test('vector_entries maps both episodes and semantic_memories for exact search and ANN', async () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    await loadUsearch().catch(() => undefined);
    const now = Date.now();
    db.prepare("UPDATE system_meta SET value = '1' WHERE key = 'active_vector_generation'").run();

    // Seed 1 episode in g1, 1 semantic in g1, 1 semantic in g2 (inaccessible from g1)
    db.prepare(`
      INSERT INTO episodes(id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
        topic, summary, summary_segmented, outcome, salience_score, created_at)
      VALUES ('ep_g1', 'group', 'g1', '2026-12-08', '2026-12-08', ?, ?, 'Redis', 'Redis 连接池耗尽', 'redis 连接池 耗尽', 'resolved', 4, ?)
    `).run(now, now, now);

    db.prepare(`
      INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
        content, content_segmented, status, created_at, last_supported_at, updated_at)
      VALUES
        ('sm_g1', 'group', 'g1', NULL, 'domain_fact', NULL, 'Redis 内存上限 4G', 'redis 内存 上限 4g', 'confirmed', ?, ?, ?),
        ('sm_g2', 'group', 'g2', NULL, 'domain_fact', NULL, '其他群的秘密 Redis', '其他群 秘密 redis', 'confirmed', ?, ?, ?)
    `).run(now, now, now, now, now, now);

    const vEp = createMemoryStore(db).ensureVectorEntry({ targetType: 'episode', targetId: 'ep_g1', scopeType: 'group', chatId: 'g1' });
    const vSm1 = createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_g1', scopeType: 'group', chatId: 'g1' });
    const vSm2 = createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_g2', scopeType: 'group', chatId: 'g2' });
    assert.notEqual(vEp, vSm1);
    assert.notEqual(vSm1, vSm2);

    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(vEp, makeVec([100, 10]));
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(vSm1, makeVec([80, 60]));
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(vSm2, makeVec([120, 0]));

    const authority = new AccessAuthority();
    const access = authority.forBot({ bot, db });
    const grpG1 = authority.issue(bot, {
      requesterId: 'u1', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: 'g1',
    });

    // Exact search across both tables via createVectorRetrieval: sees ep_g1 + sm_g1, NEVER sm_g2
    const config = {
      retrieval: { annIndex: 'enabled' },
      embedding: {
        mode: 'custom_provider',
        fingerprint: 'test-ann-256',
        dimensions: DIMS,
        destination: 'local',
        async embedBatch(texts) {
          return texts.map(() => makeFloatVec([1, 0]));
        },
      },
    };
    db.prepare(`INSERT INTO system_meta(key, value) VALUES ('embedding_fingerprint', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(embeddingFingerprint(config.embedding));

    const engine = createVectorEngine({
      db,
      access,
      botDir: dir,
      getConfig: () => config,
      scanLimit: 10,
      annOptions: { minRowsToBuild: 2, autoSchedule: false },
    });
    engine.reconfigure();
    try {
      const [allHits] = await engine.search(grpG1, ['Redis'], { depth: 5, now });
      assert.deepEqual(allHits.map((h) => h.targetId), ['ep_g1', 'sm_g1']);

      // Filter to semantic only
      const [semHits] = await engine.search(grpG1, ['Redis'], {
        depth: 5, targetTypes: ['semantic'], now,
      });
      assert.deepEqual(semHits.map((h) => h.targetId), ['sm_g1']);

      // ANN worker build + unified retrieval dispatch over the same vector_entries space
      await engine.waitForReady();
      const maintainRes = await engine.maintain();
      assert.equal(maintainRes.status, 'published');

      const annEngine = createVectorEngine({
        db,
        access,
        botDir: dir,
        getConfig: () => config,
        scanLimit: 1,
        annOptions: { minRowsToBuild: 2, autoSchedule: false },
      });
      annEngine.reconfigure();
      await annEngine.waitForReady();
      try {
        const annDiag = await annEngine.searchWithDiagnostics(grpG1, ['Redis'], { depth: 5, now });
        assert.equal(annDiag.route, 'ann');
        assert.deepEqual(annDiag.hits[0].map((r) => r.targetId), ['ep_g1', 'sm_g1']);
      } finally {
        await annEngine.stop();
      }
    } finally {
      await engine.stop();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createVectorIndex embeds pending episodes and confirmed semantics via vector_entries', async () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const now = Date.now();
    db.prepare(`
      INSERT INTO episodes(id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
        topic, summary, summary_segmented, outcome, salience_score, created_at)
      VALUES ('ep_1', 'dm', 'u1', '2026-12-08', '2026-12-08', ?, ?, 'Topic', '第一条情景摘要', '第一条 情景 摘要', 'casual', 2, ?)
    `).run(now, now, now);
    db.prepare(`
      INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
        content, content_segmented, status, created_at, last_supported_at, updated_at)
      VALUES ('sm_1', 'dm', 'u1', 'u1', 'user_profile', 'preference', '喜欢喝美式咖啡', '喜欢 喝 美式 咖啡', 'confirmed', ?, ?, ?)
    `).run(now, now, now);

    createMemoryStore(db).ensureVectorEntry({ targetType: 'episode', targetId: 'ep_1', scopeType: 'dm', chatId: 'u1' });
    createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_1', scopeType: 'dm', chatId: 'u1', subjectId: 'u1' });

    const seenTexts = [];
    const config = {
      triggers: { pollIntervalMs: 50 },
      embedding: {
        mode: 'custom_provider',
        fingerprint: 'mock-v23-256',
        dimensions: DIMS,
        destination: 'local',
        async embedBatch(texts) {
          seenTexts.push(...texts);
          return texts.map(() => makeFloatVec([0.7, 0.7]));
        },
      },
    };
    const authority = new AccessAuthority();
    const access = authority.forBot({ bot, db });
    const index = createVectorEngine({ db, access, getConfig: () => config });
    try {
      index.reconfigure();
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const count = db.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 1').pluck().get();
        if (count === 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(db.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 1').pluck().get(), 2);
      assert.deepEqual(seenTexts.sort(), ['Topic：第一条情景摘要', '喜欢喝美式咖啡']);

      // Updating episode topic must invalidate its cached vector via trg_ep_vec_invalidate.
      db.prepare("UPDATE episodes SET topic = 'NewTopic' WHERE id = 'ep_1'").run();
      assert.equal(db.prepare('SELECT count(*) FROM memory_vectors WHERE generation = 1').pluck().get(), 1);
    } finally {
      await index.stop();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createVectorRetrieval applies filters before gating embedding and exact-scan dispatch', async () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    await loadUsearch().catch(() => undefined);
    const now = Date.now();
    db.prepare("UPDATE system_meta SET value = '1' WHERE key = 'active_vector_generation'").run();

    db.prepare(`
      INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
        content, content_segmented, status, created_at, last_supported_at, updated_at)
      VALUES
        ('sm_df1', 'group', 'g1', NULL, 'domain_fact', NULL, '部署规范 A', '部署 规范 a', 'confirmed', ?, ?, ?),
        ('sm_df2', 'group', 'g1', NULL, 'domain_fact', NULL, '部署规范 B', '部署 规范 b', 'confirmed', ?, ?, ?),
        ('sm_gc1', 'group', 'g1', NULL, 'group_context', NULL, '群里的周五大扫除暗号', '群里 周五 大扫除 暗号', 'confirmed', ?, ?, ?)
    `).run(now, now, now, now, now, now, now, now, now);

    const v1 = createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_df1', scopeType: 'group', chatId: 'g1' });
    const v2 = createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_df2', scopeType: 'group', chatId: 'g1' });
    const v3 = createMemoryStore(db).ensureVectorEntry({ targetType: 'semantic', targetId: 'sm_gc1', scopeType: 'group', chatId: 'g1' });
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(v1, makeVec([100, 0]));
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(v2, makeVec([90, 10]));
    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(v3, makeVec([80, 20]));

    let embedCalls = 0;
    const config = {
      embedding: {
        mode: 'custom_provider',
        fingerprint: 'test-filtered-gate-256',
        dimensions: DIMS,
        destination: 'local',
        async embedBatch(texts) {
          embedCalls += 1;
          return texts.map(() => makeFloatVec([1, 0]));
        },
      },
    };
    db.prepare(`INSERT INTO system_meta(key, value) VALUES ('embedding_fingerprint', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(embeddingFingerprint(config.embedding));

    const authority = new AccessAuthority();
    const access = authority.forBot({ bot, db });
    const grpG1 = authority.issue(bot, {
      requesterId: 'u1', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: 'g1',
    });

    const retrieval = createVectorEngine({ db, access, getConfig: () => config, scanLimit: 2 });
    retrieval.reconfigure();
    try {
      // Unfiltered visible count is 3 > scanLimit (2) with no ANN ready -> fall back to exact scan.
      const unfiltered = await retrieval.search(grpG1, ['暗号'], {
        depth: 5, targetTypes: ['semantic'], now,
      });
      assert.equal(embedCalls, 1);
      assert.deepEqual(unfiltered[0].map((h) => h.targetId), ['sm_df1', 'sm_df2', 'sm_gc1']);

      // Filtered count for group_context is 1 <= scanLimit (2) -> embeds and returns exact-scan hit.
      const filtered = await retrieval.search(grpG1, ['暗号'], {
        depth: 5,
        targetTypes: ['semantic'],
        filters: { categories: ['group_context'] },
        now,
      });
      assert.equal(embedCalls, 2);
      assert.deepEqual(filtered[0].map((h) => h.targetId), ['sm_gc1']);
    } finally {
      await retrieval.stop();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
