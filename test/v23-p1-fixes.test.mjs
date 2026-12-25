import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { segmentForIndex } from '../dist/common/text.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { createReflectionProcessor } from '../dist/extraction/global-reflection.js';
import { createSemanticProcessor } from '../dist/extraction/semantic-extraction.js';
import { createMemoryStore, DAY_MS } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';

const BOT = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };

function withEngine(fn, extraConfig = {}) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-p1-'));
    const db = openMemoryDb(dir, 'NORMAL');
    const authority = new AccessAuthority();
    let config = mergeConfig({}, extraConfig);
    const { engine, stopWorker } = createEngine({
      bot: BOT,
      db,
      botDir: dir,
      authority,
      getConfig: () => config,
      saveConfig: (next) => { config = next; },
      touch: () => {},
      shutdown: async () => { await stopWorker(); },
    });
    try {
      await fn(t, { db, engine, authority, dir });
    } finally {
      await stopWorker();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function dmCtx(authority, userId) {
  return authority.issue(BOT, {
    requesterId: userId,
    role: 'user',
    capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
    messageType: 'private',
    chatId: userId,
  });
}

function groupCtx(authority, groupId, userId, role = 'user') {
  return authority.issue(BOT, {
    requesterId: userId,
    role,
    capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
    messageType: 'group',
    chatId: groupId,
  });
}

function insertEpisode(db, ep) {
  db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
      topic, summary, summary_segmented, outcome, salience_score, semantic_processed, created_at, deleted
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', ?, 0, ?, 0)
  `).run(
    ep.id,
    ep.scopeType,
    ep.chatId,
    ep.date,
    ep.date,
    ep.ts - 60_000,
    ep.ts,
    ep.topic,
    ep.summary,
    segmentForIndex(`${ep.topic} ${ep.summary}`),
    ep.salience ?? 4,
    ep.ts,
  );
  for (const uid of ep.participants ?? []) {
    db.prepare('INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)').run(ep.id, uid);
  }
}

function vecOf(dim, hotIndex, value = 100) {
  const buf = Buffer.alloc(dim);
  buf.writeInt8(value, hotIndex);
  return buf;
}

async function withMockLlm(handler, fn) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const content = await handler(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({
      mode: 'local_openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'mock-model',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('P1-4: manual edit converts transient profile to permanent and sweepExpired respects edited_at lock', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();
  const u1Dm = dmCtx(authority, 'u1');

  const activeTransient = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'personal_fact',
    content: '本周在出差',
    certainty: 'explicit',
    temporalType: 'transient',
    validUntil: now + DAY_MS,
    episodeIds: [],
    now,
  });

  const alreadyExpired = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'personal_fact',
    content: '上周感冒了',
    certainty: 'explicit',
    temporalType: 'transient',
    validUntil: now - 1_000,
    episodeIds: [],
    now: now - 2 * DAY_MS,
  });

  // Expired transient item must not appear in listMyProfiles and cannot be edited
  const listed = await engine.admin.listMyProfiles(u1Dm);
  assert.deepEqual(listed.items.map((x) => x.id), [activeTransient.id]);
  const editExpired = await engine.admin.updateManualProfile(u1Dm, alreadyExpired.id, '改写已过期');
  assert.equal(editExpired.updated, false);

  // Manual edit upgrades active transient item to permanent and clears valid_until
  const edited = await engine.admin.updateManualProfile(u1Dm, activeTransient.id, '常驻杭州远程办公');
  assert.equal(edited.updated, true);

  const row = db.prepare('SELECT temporal_type, valid_until, edited_at, status FROM semantic_memories WHERE id = ?').get(activeTransient.id);
  assert.equal(row.temporal_type, 'permanent');
  assert.equal(row.valid_until, null);
  assert.ok(row.edited_at !== null);

  // Even if an edited row somehow had a past valid_until, sweepExpired must never expire edited_at IS NOT NULL rows
  db.prepare("UPDATE semantic_memories SET temporal_type = 'transient', valid_until = ? WHERE id = ?").run(now - 5_000, activeTransient.id);
  store.sweepExpired(now + 10 * DAY_MS);
  const afterSweep = db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(activeTransient.id);
  assert.equal(afterSweep, 'confirmed');
}));

test('P1-5: Stage 2 semantic matcher uses vector similarity (including extraVectors for tentative rows)', withEngine(async (_t, { db }) => {
  const store = createMemoryStore(db);
  const processor = createSemanticProcessor(db);
  const day1 = Date.UTC(2026, 5, 1, 10, 0, 0);
  const day2 = Date.UTC(2026, 5, 3, 10, 0, 0);

  insertEpisode(db, {
    id: 'ep_day1',
    scopeType: 'dm',
    chatId: 'u1',
    date: '2026-06-01',
    ts: day1,
    topic: '居住地',
    summary: '用户随口提到住在魔都',
    participants: ['u1'],
  });
  insertEpisode(db, {
    id: 'ep_day2',
    scopeType: 'dm',
    chatId: 'u1',
    date: '2026-06-03',
    ts: day2,
    topic: '居住地',
    summary: '用户说一直在上海生活工作',
    participants: ['u1'],
  });

  // Existing tentative semantic with zero lexical overlap against the new candidate statement
  const existing = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'identity',
    content: '定居在魔都',
    certainty: 'tentative',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_day1', evidenceDay: '2026-06-01', endTs: day1 }],
    now: day1,
  });
  assert.equal(existing.status, 'tentative');

  let resolveCalled = false;
  let embeddedBatch = [];
  const vec = vecOf(8, 2, 100);
  const stats = await withMockLlm(
    async (payload) => {
      const userPrompt = payload.messages?.[1]?.content ?? '';
      if (!userPrompt.includes(existing.id)) {
        return JSON.stringify({
          semantics: [{
            category: 'user_profile',
            subCategory: 'identity',
            subjectId: 'u1',
            statement: '长期在上海生活工作',
            certainty: 'tentative',
            temporalType: 'permanent',
          }],
          graphEdges: [],
        });
      }
      resolveCalled = true;
      return JSON.stringify({
        semanticDecisions: [{ index: 0, action: 'REINFORCE', targetId: existing.id }],
        graphDecisions: [],
      });
    },
    (model) => processor.processEpisode('ep_day2', {
      model,
      signal: new AbortController().signal,
      referenceNow: day2,
      vectorMatcher: {
        activeGeneration: () => 1,
        async embedForMatch(texts) {
          embeddedBatch = [...texts];
          return { generation: 1, vectors: texts.map(() => vec) };
        },
      },
    }),
  );

  assert.equal(stats.processed, true);
  assert.equal(resolveCalled, true);
  assert.equal(stats.reinforced, 1);
  assert.equal(stats.promoted, 1);
  assert.ok(embeddedBatch.includes('长期在上海生活工作'));
  assert.ok(embeddedBatch.includes('定居在魔都'));
  const status = db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(existing.id);
  assert.equal(status, 'confirmed');
}));

test('P1-5b: Stage 2 matcher deduplicates slice embeddings and resolves exclusive graph conflicts', withEngine(async (_t, { db }) => {
  const store = createMemoryStore(db);
  const processor = createSemanticProcessor(db);
  const day1 = Date.UTC(2026, 5, 1, 10, 0, 0);
  const day2 = Date.UTC(2026, 5, 3, 10, 0, 0);

  insertEpisode(db, {
    id: 'ep_g1',
    scopeType: 'group',
    chatId: 'g1',
    date: '2026-06-01',
    ts: day1,
    topic: '分工',
    summary: 'u1 担任后端负责人',
    participants: ['u1'],
  });
  insertEpisode(db, {
    id: 'ep_g2',
    scopeType: 'group',
    chatId: 'g1',
    date: '2026-06-03',
    ts: day2,
    topic: '转岗',
    summary: 'u1 改任架构师并提到近况',
    participants: ['u1'],
  });

  const existingProfile = store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '偏爱深烘手冲咖啡',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g1', evidenceDay: '2026-06-01', endTs: day1 }],
    now: day1,
  });

  const userNodeId = store.upsertGraphNode({
    scopeType: 'group',
    chatId: 'g1',
    nodeType: 'User',
    canonicalKey: 'u1',
    name: '小明',
  }, day1);
  const oldRoleNodeId = store.upsertGraphNode({
    scopeType: 'group',
    chatId: 'g1',
    nodeType: 'Role',
    canonicalKey: 'backend_lead',
    name: '后端负责人',
  }, day1);
  const oldEdge = store.insertGraphEdge({
    scopeType: 'group',
    chatId: 'g1',
    sourceNodeId: userNodeId,
    relationType: 'HAS_ROLE',
    label: '担任',
    targetNodeId: oldRoleNodeId,
    certainty: 'explicit',
    episodeId: 'ep_g1',
    episodeEndTs: day1,
    evidenceDay: '2026-06-01',
    now: day1,
  });

  let embedCalls = 0;
  let embeddedTexts = [];
  let resolveSawOldEdge = false;
  const stats = await withMockLlm(
    async (payload) => {
      const userPrompt = payload.messages?.[1]?.content ?? '';
      if (!userPrompt.includes(oldEdge.id)) {
        return JSON.stringify({
          semantics: [
            {
              category: 'user_profile',
              subCategory: 'preference',
              subjectId: 'u1',
              statement: '喜欢喝冰美式',
              certainty: 'explicit',
              temporalType: 'permanent',
            },
            {
              category: 'user_profile',
              subCategory: 'preference',
              subjectId: 'u1',
              statement: '早上必喝浓缩咖啡',
              certainty: 'explicit',
              temporalType: 'permanent',
            },
          ],
          graphEdges: [{
            source: { type: 'User', key: 'u1', name: '小明' },
            relationType: 'HAS_ROLE',
            label: '担任',
            target: { type: 'Role', key: 'architect', name: '架构师' },
            certainty: 'explicit',
          }],
        });
      }
      resolveSawOldEdge = true;
      return JSON.stringify({
        semanticDecisions: [],
        graphDecisions: [{ index: 0, action: 'UPDATE', targetId: oldEdge.id, label: '担任' }],
      });
    },
    (model) => processor.processEpisode('ep_g2', {
      model,
      signal: new AbortController().signal,
      referenceNow: day2,
      vectorMatcher: {
        activeGeneration: () => 1,
        async embedForMatch(texts) {
          embedCalls += 1;
          embeddedTexts = [...texts];
          return {
            generation: 1,
            vectors: texts.map((_, i) => vecOf(8, i % 8, 100)),
          };
        },
      },
    }),
  );

  assert.equal(stats.processed, true);
  assert.equal(embedCalls, 1);
  // Two candidates share one slice, so the existing unembedded row should appear only once in the batch.
  assert.equal(embeddedTexts.filter((t) => t === '偏爱深烘手冲咖啡').length, 1);
  assert.equal(resolveSawOldEdge, true);
  assert.equal(stats.graphUpdated, 1);
  const oldStatus = db.prepare('SELECT status FROM semantic_graph_edges WHERE id = ?').pluck().get(oldEdge.id);
  assert.equal(oldStatus, 'superseded');
}));

test('P1-6: DM forget removes domain_fact (subject_id IS NULL) and Entity->Entity semantic graph edges', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();
  const u1Dm = dmCtx(authority, 'u1');

  const fact = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '项目代号星火采用 Rust 重写',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });

  const srcNode = store.upsertGraphNode({
    scopeType: 'dm',
    chatId: 'u1',
    nodeType: 'Entity',
    canonicalKey: '星火',
    name: '星火项目',
  }, now);
  const tgtNode = store.upsertGraphNode({
    scopeType: 'dm',
    chatId: 'u1',
    nodeType: 'Entity',
    canonicalKey: 'rust',
    name: 'Rust',
  }, now);
  insertEpisode(db, {
    id: 'ep_p1_6',
    scopeType: 'dm',
    chatId: 'u1',
    date: '2026-06-01',
    ts: now,
    topic: '星火技术选型',
    summary: '讨论星火项目',
    participants: ['u1'],
  });
  const edge = store.insertGraphEdge({
    scopeType: 'dm',
    chatId: 'u1',
    sourceNodeId: srcNode,
    relationType: 'RELATED_TO',
    label: '使用语言',
    targetNodeId: tgtNode,
    certainty: 'explicit',
    episodeId: 'ep_p1_6',
    episodeEndTs: now,
    evidenceDay: '2026-06-01',
    now,
  });

  const res = await engine.admin.forgetMemoriesByKeyword(u1Dm, { keyword: '星火' });
  assert.ok(res.deletedSemanticCount >= 1);
  assert.ok(res.deletedSemanticEdgesCount >= 1);
  assert.equal(db.prepare('SELECT deleted FROM semantic_memories WHERE id = ?').pluck().get(fact.id), 1);
  assert.equal(db.prepare('SELECT deleted FROM semantic_graph_edges WHERE id = ?').pluck().get(edge.id), 1);
}));

test('P1-7: reflection blocks cross-user merge, inherits exclusions, protects promoted rows, and re-checks live episodes', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const reflector = createReflectionProcessor(db);
  const now = Date.UTC(2026, 5, 10, 12, 0, 0);

  // 1. Cross-user merge rejection + exclusion inheritance on valid merge & supersede
  const u1Sem1 = store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '喜欢喝拿铁',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });
  const u1Sem2 = store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '偏好冰拿铁不加糖',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });
  const u2Sem = store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u2',
    category: 'user_profile',
    subCategory: 'preference',
    content: '喜欢喝美式',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });

  db.prepare('INSERT INTO semantic_exclusions(semantic_id, target_group_id, created_at) VALUES (?, ?, ?)').run(u1Sem1.id, 'g2', now);

  const crossMerge = store.mergeSemantics([u1Sem1.id, u2Sem.id], {
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '非法跨人合并',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });
  assert.equal(crossMerge.applied, false);
  assert.equal(crossMerge.reason, 'mismatch');

  const validMerge = store.mergeSemantics([u1Sem1.id, u1Sem2.id], {
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '喜欢喝无糖冰拿铁',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
  });
  assert.equal(validMerge.applied, true);
  const mergedEx = db.prepare('SELECT target_group_id FROM semantic_exclusions WHERE semantic_id = ?').pluck().all(validMerge.newId);
  assert.deepEqual(mergedEx, ['g2']);

  const superseded = store.supersedeSemantic(validMerge.newId, {
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '现在改喝燕麦拿铁',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now: now + 1_000,
  });
  assert.equal(superseded.applied, true);
  const supersededEx = db.prepare('SELECT target_group_id FROM semantic_exclusions WHERE semantic_id = ?').pluck().all(superseded.newId);
  assert.deepEqual(supersededEx, ['g2']);

  // 2. Async race: tentative promoted to confirmed while reflection LLM is in-flight + episode deleted mid-flight
  insertEpisode(db, {
    id: 'ep_ref_1',
    scopeType: 'dm',
    chatId: 'u1',
    date: '2026-06-09',
    ts: now - DAY_MS,
    topic: '隐私话题',
    summary: '讨论了机密口令',
    participants: ['u1'],
  });
  const tent = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '爱看科幻小说',
    certainty: 'tentative',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now: now - DAY_MS,
  });

  const epRow = db.prepare(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome, salience_score AS salienceScore
    FROM episodes WHERE id = 'ep_ref_1'
  `).get();

  const res = await withMockLlm(
    async () => {
      // Simulate concurrent Stage 2 promotion and user forgetting the episode mid-flight
      db.prepare("UPDATE semantic_memories SET status = 'confirmed', tentative_expires_at = NULL WHERE id = ?").run(tent.id);
      await engine.admin.forgetMemoriesByKeyword(dmCtx(authority, 'u1'), { keyword: '机密口令' });
      return JSON.stringify({
        newSemantics: [{
          category: 'domain_fact',
          subCategory: null,
          subjectId: null,
          statement: '记录机密口令',
          certainty: 'explicit',
          temporalType: 'permanent',
          sourceEpisodeIds: ['ep_ref_1'],
        }],
        tentativeDecisions: [{ id: tent.id, action: 'expire' }],
        merges: [],
        expireTransientIds: [],
      });
    },
    (model) => reflector.reflectChunk('dm', 'u1', [epRow], {
      model,
      signal: new AbortController().signal,
      referenceNow: now,
    }),
  );

  assert.equal(res.newSemanticsCount, 0);
  assert.equal(res.expiredTentativeCount, 0);
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(tent.id), 'confirmed');
}));

test('P1-8: vector search pushes down categories and dateRange before Top-K truncation', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.UTC(2026, 5, 10, 12, 0, 0);
  const u1Dm = dmCtx(authority, 'u1');

  // Seed 25 user_profile vectors with perfect cosine (1.0) that would starve Top-K if post-filtered
  const qVec = vecOf(256, 0, 100);
  const activeGen = Number(db.prepare("SELECT value FROM system_meta WHERE key = 'active_vector_generation'").pluck().get() ?? 1);
  const insertVec = db.prepare('INSERT OR REPLACE INTO memory_vectors(vec_id, generation, vec) VALUES (?, ?, ?)');
  for (let i = 0; i < 25; i += 1) {
    const prof = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'preference',
      content: `无关画像偏好_${i}`,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [],
      now,
    });
    const vid = createMemoryStore(db).ensureVectorEntry({
      targetType: 'semantic',
      targetId: prof.id,
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      active: true,
    });
    insertVec.run(vid, activeGen, qVec);
  }

  // Target domain_fact with slightly lower cosine (still high) and zero FTS match against query
  const targetVec = Buffer.alloc(256);
  targetVec.writeInt8(90, 0);
  targetVec.writeInt8(20, 1);

  const fact = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '数据库主从切换流程已验证通过',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now: Date.UTC(2026, 5, 5, 12, 0, 0),
  });
  const factVid = createMemoryStore(db).ensureVectorEntry({
    targetType: 'semantic',
    targetId: fact.id,
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: null,
    active: true,
  });
  insertVec.run(factVid, activeGen, targetVec);

  // Use custom provider with identical query vector
  const res = await engine.searchMemory(u1Dm, {
    keywords: ['完全不重合词法查询'],
    memoryTypes: ['semantic'],
    categories: ['domain_fact'],
    dateRange: { startDate: '2026-06-01', endDate: '2026-06-06' },
    limit: 2,
  });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].id, fact.id);
}, {
  retrieval: { annIndex: 'disabled' },
  embedding: {
    mode: 'custom_provider',
    dimensions: 256,
    destination: 'local',
    fingerprint: 'p1-256-test',
    async embedBatch(texts) {
      const v = new Float32Array(256);
      v[0] = 1;
      return texts.map(() => v);
    },
  },
}));

test('P1-9: inspectMemorySource forbids cross-group inspection, allows shared DM semantic, and blocks paused/expired', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();
  const u1Dm = dmCtx(authority, 'u1');
  const g1Ctx = groupCtx(authority, 'g1', 'u1', 'group_admin');
  const g2Ctx = groupCtx(authority, 'g2', 'u2');

  const g1Prof = await engine.admin.addManualProfile(u1Dm, {
    subCategory: 'identity',
    content: 'G1 的核心架构师',
    groupId: 'g1',
  });
  const dmProf = await engine.admin.addManualProfile(u1Dm, {
    subCategory: 'preference',
    content: '私聊公开偏好：喜欢简洁回复',
  });
  const expiredTransient = store.insertSemantic({
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '昨晚临时维护窗口',
    certainty: 'explicit',
    temporalType: 'transient',
    validUntil: now - 10_000,
    episodeIds: [],
    now: now - DAY_MS,
  });

  // Share both g1 profile and DM profile to g2
  await engine.admin.addScopeGrant(u1Dm, {
    sourceScopeType: 'group_member',
    sourceGroupId: 'g1',
    subCategory: '*',
    targetGroupId: 'g2',
  });
  await engine.admin.addScopeGrant(u1Dm, {
    sourceScopeType: 'dm',
    subCategory: '*',
    targetGroupId: 'g2',
  });

  // g2 MUST NOT inspect g1's profile source (cross-group forbidden)
  const crossGroup = await engine.admin.inspectMemorySource(g2Ctx, g1Prof.id);
  assert.equal(crossGroup, null);

  // g2 CAN inspect shared DM semantic (owner explicitly shared DM profile)
  const sharedDm = await engine.admin.inspectMemorySource(g2Ctx, dmProf.id);
  assert.ok(sharedDm !== null && sharedDm.kind === 'semantic');
  assert.equal(sharedDm.semantic.id, dmProf.id);
  assert.equal(sharedDm.supportingEpisodes.length, 0);

  // Expired transient semantic must not be inspectable
  const expiredRes = await engine.admin.inspectMemorySource(g1Ctx, expiredTransient.id);
  assert.equal(expiredRes, null);

  // Paused group cannot inspect its own memories
  await engine.admin.setGroupPolicy(g1Ctx, { collectEnabled: false });
  const pausedRes = await engine.admin.inspectMemorySource(g1Ctx, g1Prof.id);
  assert.equal(pausedRes, null);
}));

test('P1-10 & Plan B: group greeting still resolves participant profiles with identity+preferences only', withEngine(async (_t, { engine, authority }) => {
  const now = Date.now();
  const u1Dm = dmCtx(authority, 'u1');
  const u2Dm = dmCtx(authority, 'u2');
  const g1Ctx = groupCtx(authority, 'g1', 'u1');

  await engine.admin.addManualProfile(u1Dm, { subCategory: 'identity', content: '全栈开发者', groupId: 'g1' });
  await engine.admin.addManualProfile(u1Dm, { subCategory: 'personal_fact', content: '家住浦东新区', groupId: 'g1' });
  await engine.admin.addManualProfile(u1Dm, { subCategory: 'preference', content: '回复尽量简短', groupId: 'g1' });
  await engine.admin.addManualProfile(u2Dm, { subCategory: 'identity', content: '资深前端', groupId: 'g1' });
  await engine.admin.addManualProfile(u2Dm, { subCategory: 'personal_fact', content: '养了两只猫', groupId: 'g1' });

  // u2 spoke earlier, then u1 sends a short greeting mentioning u2
  await engine.handleOneBotEvent({
    platform: 'onebot',
    post_type: 'message',
    message_type: 'group',
    self_id: '9999',
    group_id: 'g1',
    user_id: 'u2',
    message_id: 'm1',
    time: Math.floor((now - 10_000) / 1000),
    sender: { nickname: '小红' },
    message: [{ type: 'text', data: { text: '今天需求评审改到下午三点' } }],
  });
  await engine.handleOneBotEvent({
    platform: 'onebot',
    post_type: 'message',
    message_type: 'group',
    self_id: '9999',
    group_id: 'g1',
    user_id: 'u1',
    message_id: 'm2',
    time: Math.floor(now / 1000),
    sender: { nickname: '小明' },
    message: [
      { type: 'at', data: { qq: 'u2' } },
      { type: 'text', data: { text: ' 你好' } },
    ],
  });

  const turnCtx = await engine.prepareTurnContext(g1Ctx, {
    mode: 'turn_profile',
    turn: {
      messageId: 'm2',
      message: [
        { type: 'at', data: { qq: 'u2' } },
        { type: 'text', data: { text: ' 你好' } },
      ],
    },
  });

  const ids = turnCtx.profiles.map((p) => p.userId).sort();
  assert.deepEqual(ids, ['u1', 'u2']);

  const u1Card = turnCtx.profiles.find((p) => p.userId === 'u1');
  assert.equal(u1Card.identity.length, 1);
  assert.equal(u1Card.preferences.length, 1);
  assert.equal(u1Card.personalFacts.length, 0);
  assert.equal(u1Card.relations.length, 0);

  // Full profile (including personalFacts) remains available via getUserProfile tool
  const full = await engine.getUserProfile(g1Ctx, { userIds: ['u1', 'u2'] });
  assert.equal(full.profiles.find((p) => p.userId === 'u1').personalFacts.length, 1);
  assert.equal(full.profiles.find((p) => p.userId === 'u2').personalFacts.length, 1);
}));
