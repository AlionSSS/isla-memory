import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { segmentForIndex } from '../dist/common/text.js';
import {
  mergeConfig, reflectionDefaults, resolveReflectionModel, resolveSemanticModel,
} from '../dist/config/config.js';
import { loadCoreConfigFile } from '../dist/config/config-file.js';
import { createExtractionPipeline } from '../dist/extraction/pipeline.js';
import { createMemoryStore, DAY_MS, groundSemanticScope, TENTATIVE_TTL_MS } from '../dist/storage/memory-store.js';
import { createDailyLlmQuota } from '../dist/llm/daily-quota.js';
import { openMemoryDb } from '../dist/storage/db.js';
import { createInvalidation } from '../dist/storage/invalidation.js';

function withTempDb(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-sem-'));
    const db = openMemoryDb(dir, 'NORMAL');
    try {
      await fn(t, db, dir);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function startMockLlm(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const reply = handler(body, requests.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }],
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

function seedEpisode(db, {
  id,
  scopeType = 'group',
  chatId = 'g1',
  eventDateStart = '2026-12-01',
  eventDateEnd = eventDateStart,
  startTs,
  endTs = startTs,
  topic = '日常讨论',
  summary = '测试情景摘要',
  outcome = 'casual',
  salienceScore = 4,
  semanticProcessed = 0,
  participants = ['u1'],
  sourceMessageIds = [],
}) {
  db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
      topic, summary, summary_segmented, outcome, salience_score, semantic_processed, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, scopeType, chatId, eventDateStart, eventDateEnd, startTs, endTs,
    topic, summary, segmentForIndex(`${topic} ${summary}`), outcome, salienceScore, semanticProcessed, endTs,
  );
  const rawScope = scopeType === 'dm' ? 'private' : 'group';
  for (const uid of participants) {
    db.prepare('INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)').run(id, uid);
    db.prepare(`
      INSERT OR IGNORE INTO chat_members(scope, chat_id, user_id, display_name, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(rawScope, chatId, uid, `成员_${uid}`, endTs);
  }
  for (const msgId of sourceMessageIds) {
    db.prepare('INSERT OR IGNORE INTO episode_sources(episode_id, scope, chat_id, message_id) VALUES (?, ?, ?, ?)')
      .run(id, rawScope, chatId, msgId);
  }
  createMemoryStore(db).ensureVectorEntry({ targetType: 'episode', targetId: id, scopeType, chatId, active: true });
}

test('config layering: semanticLlm/reflectionLlm fallback, reflection defaults and config-file keys', withTempDb((_t, _db, dir) => {
  const baseCfg = mergeConfig({}, {
    extractorLlm: { mode: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'base-llm' },
  });
  assert.equal(resolveSemanticModel(baseCfg)?.model, 'base-llm');
  assert.equal(resolveReflectionModel(baseCfg)?.model, 'base-llm');
  assert.deepEqual(baseCfg.reflection, reflectionDefaults);

  const overrideCfg = mergeConfig(baseCfg, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'sem-llm' },
    reflectionLlm: { mode: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'refl-llm' },
    reflection: { enabled: true, intervalDays: 14, maxEpisodesPerChunk: 60 },
  });
  assert.equal(resolveSemanticModel(overrideCfg)?.model, 'sem-llm');
  assert.equal(resolveReflectionModel(overrideCfg)?.model, 'refl-llm');
  assert.equal(overrideCfg.reflection?.intervalDays, 14);
  assert.equal(overrideCfg.reflection?.maxEpisodesPerChunk, 60);

  assert.throws(() => mergeConfig({}, { reflection: { intervalDays: 0 } }), RangeError);
  assert.throws(() => mergeConfig({}, { reflection: { maxEpisodesPerChunk: 5 } }), RangeError);

  writeFileSync(join(dir, 'isla-memory.config.json'), JSON.stringify({
    semanticLlm: { mode: 'disabled' },
    reflectionLlm: { mode: 'disabled' },
    reflection: { enabled: false, intervalDays: 7, maxEpisodesPerChunk: 120 },
  }));
  const loaded = loadCoreConfigFile(dir);
  assert.equal(loaded.semanticLlm?.mode, 'disabled');
  assert.equal(loaded.reflection?.enabled, false);
}));

test('fast-path ADD saves 2nd LLM call; similar hit triggers single batched Resolve (UPDATE + edited_at lock)', withTempDb(async (t, db) => {
  const t1 = Date.parse('2026-12-01T10:00:00+08:00');
  const t2 = Date.parse('2026-12-02T10:00:00+08:00');
  seedEpisode(db, {
    id: 'ep_1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-01',
    startTs: t1, topic: '自我介绍', summary: 'u1 说自己是杭州的后端工程师，并且喜欢喝美式咖啡。',
    salienceScore: 4, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-02',
    startTs: t2, topic: '搬家换工作', summary: 'u1 说自己搬到上海做架构师了，但还是很喜欢美式咖啡。',
    salienceScore: 4, participants: ['u1'],
  });

  const llm = await startMockLlm(t, (body) => {
    const sys = body.messages[0].content;
    const user = JSON.parse(body.messages[1].content);
    if (sys.includes('语义记忆与语义图谱提炼器')) {
      if (user.targetEpisode.id === 'ep_1') {
        return {
          semantics: [
            {
              category: 'user_profile', subCategory: 'identity', subjectId: 'u1',
              statement: 'u1 是杭州的后端工程师', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
            },
            {
              category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
              statement: 'u1 喜欢喝美式咖啡', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
            },
          ],
          graphEdges: [],
        };
      }
      return {
        semantics: [
          {
            category: 'user_profile', subCategory: 'identity', subjectId: 'u1',
            statement: 'u1 是上海的后端架构师', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
          },
          {
            category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
            statement: 'u1 非常喜欢喝美式咖啡', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    // Resolve call: model tries to UPDATE both (even though preference is manually locked).
    const decisions = user.semanticCandidates.map((item) => ({
      index: item.index,
      action: 'UPDATE',
      targetId: item.existing[0].id,
      content: item.candidate.statement,
    }));
    return { semanticDecisions: decisions, graphDecisions: [] };
  });

  const config = mergeConfig({}, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-sem' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config, quota: createDailyLlmQuota(db), botSelfId: 'bot999' });

  // Episode 1: no existing similar items -> fast-path ADD (exactly 1 LLM call!)
  const s1 = await pipeline.runStage('semantic', new AbortController().signal, t1 + 1_000);
  assert.equal(s1?.processed, true);
  assert.equal(s1?.llmCalls, 1);
  assert.equal(s1?.fastPathAdded, 2);

  const initialRows = db.prepare('SELECT id, sub_category AS sub, content, status FROM semantic_memories ORDER BY rowid').all();
  assert.equal(initialRows.length, 2);
  const identityId = initialRows.find((r) => r.sub === 'identity').id;
  const prefId = initialRows.find((r) => r.sub === 'preference').id;

  // Manually lock the preference row with edited_at!
  db.prepare('UPDATE semantic_memories SET edited_at = ? WHERE id = ?').run(t1 + 5_000, prefId);

  // Episode 2: hits similar items -> triggers batched Resolve (2 LLM calls).
  const s2 = await pipeline.runStage('semantic', new AbortController().signal, t2 + 1_000);
  assert.equal(s2?.processed, true);
  assert.equal(s2?.llmCalls, 2);
  assert.equal(s2?.updated, 1); // identity updated; locked preference rejected!

  const oldIdentity = db.prepare('SELECT status, superseded_by FROM semantic_memories WHERE id = ?').get(identityId);
  assert.equal(oldIdentity.status, 'superseded');
  assert.ok(oldIdentity.superseded_by);
  const newIdentity = db.prepare('SELECT content, predecessor_id, status FROM semantic_memories WHERE id = ?').get(oldIdentity.superseded_by);
  assert.equal(newIdentity.content, 'u1 是上海的后端架构师');
  assert.equal(newIdentity.predecessor_id, identityId);
  assert.equal(newIdentity.status, 'confirmed');

  // Vector entry of superseded identity must be deactivated; new identity active = 1.
  const oldVec = db.prepare("SELECT active FROM vector_entries WHERE target_type = 'semantic' AND target_id = ?").get(identityId);
  const newVec = db.prepare("SELECT active FROM vector_entries WHERE target_type = 'semantic' AND target_id = ?").get(oldIdentity.superseded_by);
  assert.equal(oldVec.active, 0);
  assert.equal(newVec.active, 1);

  // Locked preference row must remain confirmed & untouched.
  const lockedPref = db.prepare('SELECT content, status, edited_at FROM semantic_memories WHERE id = ?').get(prefId);
  assert.equal(lockedPref.content, 'u1 喜欢喝美式咖啡');
  assert.equal(lockedPref.status, 'confirmed');
  assert.equal(lockedPref.edited_at, t1 + 5_000);
}));

test('tentative observation period: same-day debounce blocks promotion, cross-day promotes, 30d expires', withTempDb(async (t, db) => {
  const day1a = Date.parse('2026-12-01T10:00:00+08:00');
  const day1b = Date.parse('2026-12-01T11:30:00+08:00');
  const day2 = Date.parse('2026-12-02T09:00:00+08:00');

  seedEpisode(db, {
    id: 'ep_d1a', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-12-01',
    startTs: day1a, topic: '吐槽加班', summary: 'u1 抱怨今天不太想写前端代码', salienceScore: 3, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_d1b', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-12-01',
    startTs: day1b, topic: '继续吐槽', summary: 'u1 过了一小时又说不喜欢写前端样式', salienceScore: 3, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_d2', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-12-02',
    startTs: day2, topic: '技术选型', summary: 'u1 再次提到自己不喜欢写前端代码', salienceScore: 3, participants: ['u1'],
  });

  const llm = await startMockLlm(t, (body) => {
    const sys = body.messages[0].content;
    const user = JSON.parse(body.messages[1].content);
    if (sys.includes('语义记忆与语义图谱提炼器')) {
      return {
        semantics: [{
          category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
          statement: 'u1 不喜欢写前端代码', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
        }],
        graphEdges: [],
      };
    }
    return {
      semanticDecisions: user.semanticCandidates.map((item) => ({
        index: item.index,
        action: 'REINFORCE',
        targetId: item.existing[0].id,
        content: null,
      })),
      graphDecisions: [],
    };
  });

  const config = mergeConfig({}, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-sem' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });

  // Day 1a: inferred -> tentative, invisible in semantic_fts and vector_entries.active = 0.
  await pipeline.runStage('semantic', new AbortController().signal, day1a + 1_000);
  const afterD1a = db.prepare('SELECT id, status, evidence_count, tentative_expires_at FROM semantic_memories').get();
  assert.equal(afterD1a.status, 'tentative');
  assert.equal(afterD1a.evidence_count, 1);
  assert.equal(afterD1a.tentative_expires_at, day1a + TENTATIVE_TTL_MS);
  assert.equal(db.prepare('SELECT count(*) FROM semantic_fts').pluck().get(), 0);
  assert.equal(db.prepare("SELECT active FROM vector_entries WHERE target_id = ?").pluck().get(afterD1a.id), 0);

  // Day 1b (same local calendar day): REINFORCE adds source & advances last_supported_at, but does NOT promote!
  await pipeline.runStage('semantic', new AbortController().signal, day1b + 1_000);
  const afterD1b = db.prepare('SELECT status, evidence_count, last_supported_at FROM semantic_memories WHERE id = ?').get(afterD1a.id);
  assert.equal(afterD1b.status, 'tentative');
  assert.equal(afterD1b.evidence_count, 1);
  assert.equal(afterD1b.last_supported_at, day1b);
  assert.equal(db.prepare('SELECT count(*) FROM semantic_sources WHERE semantic_id = ?').pluck().get(afterD1a.id), 2);

  // Day 2 (different local calendar day): REINFORCE increments evidence_count to 2 -> promotes to confirmed!
  await pipeline.runStage('semantic', new AbortController().signal, day2 + 1_000);
  const afterD2 = db.prepare('SELECT status, evidence_count, tentative_expires_at FROM semantic_memories WHERE id = ?').get(afterD1a.id);
  assert.equal(afterD2.status, 'confirmed');
  assert.equal(afterD2.evidence_count, 2);
  assert.equal(afterD2.tentative_expires_at, null);
  assert.equal(db.prepare('SELECT count(*) FROM semantic_fts').pluck().get(), 1);
  assert.equal(db.prepare("SELECT active FROM vector_entries WHERE target_id = ?").pluck().get(afterD1a.id), 1);

  // Verify 30-day automatic expiry sweep on another tentative item & transient item.
  const store = createMemoryStore(db);
  const stale = store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 可能想学滑雪', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_d1a', evidenceDay: '2026-12-01', endTs: day1a }],
    now: day1a,
  });
  const transient = store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: null,
    category: 'domain_fact', subCategory: null,
    content: 'u1 本周出差去北京', certainty: 'explicit', temporalType: 'transient',
    validUntil: day1a + 3 * DAY_MS,
    episodeIds: [{ id: 'ep_d1a', evidenceDay: '2026-12-01', endTs: day1a }],
    now: day1a,
  });
  const swept = store.sweepExpired(day1a + 31 * DAY_MS);
  assert.equal(swept.expiredTentativeSemantics, 1);
  assert.equal(swept.expiredTransientSemantics, 1);
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(stale.id), 'expired');
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(transient.id), 'expired');
}));

test('semantic graph: 4 node types, exact-match deterministic REINFORCE, conflict Resolve supersede', withTempDb(async (t, db) => {
  const day1 = Date.parse('2026-12-01T14:00:00+08:00');
  const day2 = Date.parse('2026-12-02T14:00:00+08:00');
  const day3 = Date.parse('2026-12-03T14:00:00+08:00');

  seedEpisode(db, {
    id: 'ep_g1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-01',
    startTs: day1, summary: 'u1 似乎负责测试环境 Redis 集群', salienceScore: 4, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_g2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-02',
    startTs: day2, summary: 'u1 再次重启了测试环境 Redis 集群', salienceScore: 4, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_g3', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-03',
    startTs: day3, summary: 'u1 转去负责订单缓存服务，不再管 Redis', salienceScore: 4, participants: ['u1'],
  });

  const llm = await startMockLlm(t, (body) => {
    const sys = body.messages[0].content;
    const user = JSON.parse(body.messages[1].content);
    if (sys.includes('语义记忆与语义图谱提炼器')) {
      const epId = user.targetEpisode.id;
      if (epId === 'ep_g1' || epId === 'ep_g2') {
        return {
          semantics: [],
          graphEdges: [{
            source: { type: 'User', key: 'u1', name: '老张' },
            relationType: 'OWNS',
            label: '负责维护',
            target: { type: 'Entity', key: '测试环境 Redis 集群', name: '测试环境 Redis 集群' },
            certainty: 'inferred',
          }],
        };
      }
      return {
        semantics: [],
        graphEdges: [{
          source: { type: 'User', key: 'u1', name: '老张' },
          relationType: 'OWNS',
          label: '负责维护',
          target: { type: 'Entity', key: '订单缓存服务', name: '订单缓存服务' },
          certainty: 'explicit',
        }],
      };
    }
    // Resolve conflict for exclusive OWNS relation
    return {
      semanticDecisions: [],
      graphDecisions: user.graphCandidates.map((c) => ({
        index: c.index,
        action: 'UPDATE',
        targetId: c.existingConflicts[0].id,
        label: c.candidate.label,
      })),
    };
  });

  const config = mergeConfig({}, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-sem' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });

  // Ep1: inferred graph edge -> tentative (1 LLM call).
  const s1 = await pipeline.runStage('semantic', new AbortController().signal, day1 + 1_000);
  assert.equal(s1?.llmCalls, 1);
  assert.equal(s1?.graphAdded, 1);

  // Ep2 (next day): exact match -> deterministic REINFORCE without Resolve call (1 LLM call) & promotes!
  const s2 = await pipeline.runStage('semantic', new AbortController().signal, day2 + 1_000);
  assert.equal(s2?.llmCalls, 1);
  assert.equal(s2?.graphReinforced, 1);
  assert.equal(s2?.promoted, 1);

  // Ep3: conflicting OWNS target -> triggers Resolve (2 LLM calls) & supersedes old edge!
  const s3 = await pipeline.runStage('semantic', new AbortController().signal, day3 + 1_000);
  assert.equal(s3?.llmCalls, 2);
  assert.equal(s3?.graphUpdated, 1);

  const edges = db.prepare('SELECT status, superseded_by FROM semantic_graph_edges ORDER BY created_at').all();
  assert.equal(edges.length, 2);
  assert.equal(edges[0].status, 'superseded');
  assert.ok(edges[0].superseded_by);
  assert.equal(edges[1].status, 'confirmed');
}));

test('global reflection: mines cross-day low-salience patterns, adjudicates tentative, merges unlocked only, chunks busy chats', withTempDb(async (t, db) => {
  const d1 = Date.parse('2026-12-01T23:00:00+08:00');
  const d2 = Date.parse('2026-12-03T23:30:00+08:00');
  const d3 = Date.parse('2026-12-05T23:45:00+08:00');
  const d4 = Date.parse('2026-12-06T23:50:00+08:00');

  // Low-salience episodes (score 1-2, semantic_processed = 1) that real-time skipped.
  seedEpisode(db, { id: 'ep_r1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-01', startTs: d1, summary: 'u1 深夜 11 点还在群里闲聊', salienceScore: 1, semanticProcessed: 1, participants: ['u1'] });
  seedEpisode(db, { id: 'ep_r2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-03', startTs: d2, summary: 'u1 深夜 11 点半说刚写完代码', salienceScore: 2, semanticProcessed: 1, participants: ['u1'] });
  seedEpisode(db, { id: 'ep_r3', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-05', startTs: d3, summary: 'u1 晚上快 12 点在群里冒泡', salienceScore: 1, semanticProcessed: 1, participants: ['u1'] });
  seedEpisode(db, { id: 'ep_r4', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-06', startTs: d4, summary: 'u1 表示本周的考试已经考完了', salienceScore: 2, semanticProcessed: 1, participants: ['u1'] });

  const store = createMemoryStore(db);
  // Seed a tentative item from Day 1, two duplicate confirmed items, one locked item, and one transient item.
  const tent = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 习惯深夜活跃', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-01', endTs: d1 }],
    now: d1,
  });
  const dupA = store.insertSemantic({
    scopeType: 'group', chatId: 'g1', subjectId: null,
    category: 'group_context', subCategory: null,
    content: '本群是后端技术交流群', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-01', endTs: d1 }],
    now: d1,
  });
  const dupB = store.insertSemantic({
    scopeType: 'group', chatId: 'g1', subjectId: null,
    category: 'group_context', subCategory: null,
    content: '群定位为后端研发技术讨论', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_r2', evidenceDay: '2026-12-03', endTs: d2 }],
    now: d2,
  });
  const locked = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'identity',
    content: 'u1 昵称叫阿强', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-01', endTs: d1 }],
    now: d1,
  });
  db.prepare('UPDATE semantic_memories SET edited_at = ? WHERE id = ?').run(d1 + 1000, locked.id);

  const trans = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'personal_fact',
    content: 'u1 本周有考试', certainty: 'explicit', temporalType: 'transient', validUntil: d4 + 30 * DAY_MS,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-01', endTs: d1 }],
    now: d1,
  });

  const llm = await startMockLlm(t, (_body, callNum) => {
    if (callNum === 1) {
      // Chunk 1 (ep_r1, ep_r2): mine cross-day habit, promote tentative with ep_r2, merge dupA+dupB, attempt illegal merge with locked.
      return {
        newSemantics: [{
          category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
          statement: 'u1 经常在深夜写代码并在群里活动', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
          sourceEpisodeIds: ['ep_r1', 'ep_r2'],
        }],
        tentativeDecisions: [{ id: tent.id, action: 'promote', additionalEpisodeIds: ['ep_r2'] }],
        merges: [
          {
            supersededIds: [dupA.id, dupB.id],
            mergedContent: '本群定位为后端研发技术交流群',
            category: 'group_context', subCategory: null, subjectId: null,
            temporalType: 'permanent', validUntil: null,
          },
          {
            supersededIds: [locked.id, dupA.id],
            mergedContent: '非法合并锁定项',
            category: 'user_profile', subCategory: 'identity', subjectId: 'u1',
            temporalType: 'permanent', validUntil: null,
          },
        ],
        expireTransientIds: [],
      };
    }
    // Chunk 2 (ep_r3, ep_r4): expire transient exam item.
    return {
      newSemantics: [],
      tentativeDecisions: [],
      merges: [],
      expireTransientIds: [trans.id],
    };
  });

  // Use small chunk size via custom config override (bypassing min=10? wait: min is 10, so let's seed 12 episodes or use maxEpisodesPerChunk=10!).
  // Seed 8 more low-salience episodes so total = 12 episodes -> 2 chunks with maxEpisodesPerChunk = 10.
  for (let i = 5; i <= 12; i++) {
    seedEpisode(db, {
      id: `ep_r${i}`, scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-06',
      startTs: d4 + i * 1_000, summary: `日常闲聊 ${i}`, salienceScore: 1, semanticProcessed: 1, participants: ['u1'],
    });
  }

  const config = mergeConfig({}, {
    reflectionLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-refl' },
    reflection: { enabled: true, intervalDays: 7, maxEpisodesPerChunk: 10 },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });
  const runNow = d4 + 8 * DAY_MS;

  // Chunk 1: processes 10 episodes; cursor advances episode_rowid but keeps last_reflected_at = 0 so chunk 2 runs immediately.
  const r1 = await pipeline.runStage('reflection', new AbortController().signal, runNow);
  assert.equal(r1?.reflected, true);
  assert.equal(r1?.episodeCount, 10);
  assert.equal(r1?.newSemanticsCount, 1);
  assert.equal(r1?.promotedCount, 1);
  assert.equal(r1?.mergedCount, 1); // dupA+dupB merged; locked merge rejected!

  // Chunk 2: processes remaining 2 episodes and completes cycle (sets last_reflected_at).
  const r2 = await pipeline.runStage('reflection', new AbortController().signal, runNow + 1_000);
  assert.equal(r2?.reflected, true);
  assert.equal(r2?.episodeCount, 2);
  assert.equal(r2?.expiredTransientCount, 1);

  // Immediately running again within intervalDays should be a no-op.
  const r3 = await pipeline.runStage('reflection', new AbortController().signal, runNow + 2_000);
  assert.equal(r3, undefined);

  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(tent.id), 'confirmed');
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(dupA.id), 'superseded');
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(dupB.id), 'superseded');
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(locked.id), 'confirmed');
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(trans.id), 'expired');
}));

test('strict two-hop forget cascade vs ADR-0019 recall isolation', withTempDb((_t, db) => {
  const now = Date.parse('2026-12-08T12:00:00+08:00');
  const invalidation = createInvalidation(db);
  const store = createMemoryStore(db);

  // Seed 2 raw messages + 1 raw image
  const r1 = db.prepare(`
    INSERT INTO raw_episodes(scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp)
    VALUES ('group', 'g1', 'm1', 'u1', '老张', '秘密代号是凤凰计划', 0, ?)
  `).run(now - 60_000);
  db.prepare(`
    INSERT INTO raw_images(raw_rowid, ordinal, media_type, bytes, sha256, data)
    VALUES (?, 0, 'image/png', 4, 'deadbeef', ?)
  `).run(r1.lastInsertRowid, Buffer.from([1, 2, 3, 4]));
  db.prepare(`
    INSERT INTO raw_episodes(scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp)
    VALUES ('group', 'g1', 'm2', 'u1', '老张', '平时喜欢用 Rust 写工具', 0, ?)
  `).run(now - 30_000);

  seedEpisode(db, {
    id: 'ep_secret', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-08',
    startTs: now - 60_000, topic: '凤凰计划', summary: 'u1 提到了凤凰计划与 Rust 工具',
    participants: ['u1'], sourceMessageIds: ['m1'],
  });
  seedEpisode(db, {
    id: 'ep_rust2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-08',
    startTs: now - 30_000, topic: '技术栈', summary: 'u1 喜欢用 Rust 写 CLI',
    participants: ['u1'], sourceMessageIds: ['m2'],
  });

  // sem_single: supported ONLY by ep_secret -> must cascade delete when ep_secret is forgotten.
  const semSingle = store.insertSemantic({
    scopeType: 'group', chatId: 'g1', subjectId: null,
    category: 'domain_fact', subCategory: null,
    content: '项目内部代号为代号X', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_secret', evidenceDay: '2026-12-08', endTs: now - 60_000 }],
    now,
  });
  // sem_multi: supported by BOTH ep_secret and ep_rust2 -> must survive when only ep_secret is forgotten!
  const semMulti = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 偏爱 Rust', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [
      { id: 'ep_secret', evidenceDay: '2026-12-08', endTs: now - 60_000 },
      { id: 'ep_rust2', evidenceDay: '2026-12-08', endTs: now - 30_000 },
    ],
    now,
  });
  // Graph edge supported ONLY by ep_secret -> must cascade delete!
  const n1 = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'User', canonicalKey: 'u1', name: '老张' }, now);
  const n2 = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'Entity', canonicalKey: '代号X', name: '代号X' }, now);
  const edge = store.insertGraphEdge({
    scopeType: 'group', chatId: 'g1', sourceNodeId: n1, relationType: 'OWNS', label: '负责',
    targetNodeId: n2, certainty: 'explicit', episodeId: 'ep_secret', episodeEndTs: now - 60_000,
    evidenceDay: '2026-12-08', now,
  });

  // 1. ADR-0019 recall: redacts m1 & deletes raw_images, but leaves ep_secret, semSingle, semMulti, and edge untouched!
  const recallRes = invalidation.recall('group', 'g1', 'm1', true);
  assert.equal(recallRes.persisted, true);
  assert.equal(db.prepare("SELECT recalled FROM raw_episodes WHERE message_id = 'm1'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT count(*) FROM raw_images').pluck().get(), 0);
  assert.equal(db.prepare("SELECT deleted FROM episodes WHERE id = 'ep_secret'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT deleted FROM semantic_memories WHERE id = ?').pluck().get(semSingle.id), 0);
  assert.equal(db.prepare('SELECT deleted FROM semantic_graph_edges WHERE id = ?').pluck().get(edge.id), 0);

  // 2. Explicit forget('凤凰计划'): deletes ep_secret -> cascades to semSingle & edge, but keeps semMulti!
  const forgetRes = invalidation.forget('group', 'g1', null, '凤凰计划');
  assert.equal(forgetRes.deletedEpisodesCount, 1);
  assert.equal(forgetRes.deletedSemanticCount, 1);
  assert.equal(forgetRes.deletedSemanticEdgesCount, 1);

  assert.equal(db.prepare("SELECT deleted FROM episodes WHERE id = 'ep_secret'").pluck().get(), 1);
  assert.equal(db.prepare('SELECT deleted FROM semantic_memories WHERE id = ?').pluck().get(semSingle.id), 1);
  assert.equal(db.prepare('SELECT deleted FROM semantic_graph_edges WHERE id = ?').pluck().get(edge.id), 1);
  assert.equal(db.prepare("SELECT active FROM vector_entries WHERE target_id = ?").pluck().get(semSingle.id), 0);

  // semMulti survives with 1 remaining link (ep_rust2).
  assert.equal(db.prepare('SELECT deleted FROM semantic_memories WHERE id = ?').pluck().get(semMulti.id), 0);
  const remainingLinks = db.prepare('SELECT episode_id FROM semantic_sources WHERE semantic_id = ?').pluck().all(semMulti.id);
  assert.deepEqual(remainingLinks, ['ep_rust2']);
}));

test('SemanticStore enforces forget tombstones on auto writes (including merges) while allowing manual profiles', withTempDb((_t, db) => {
  const t1 = Date.parse('2026-12-08T10:00:00+08:00');
  const t2 = Date.parse('2026-12-08T11:00:00+08:00');
  const t3 = Date.parse('2026-12-08T12:00:00+08:00');
  const store = createMemoryStore(db);

  seedEpisode(db, {
    id: 'ep_tomb1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-08',
    startTs: t1, topic: '偏好', summary: 'u1 提到了咖啡', participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_tomb2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-08',
    startTs: t1 + 10_000, topic: '饮品', summary: 'u1 喜欢美式', participants: ['u1'],
  });

  const a = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 喜欢手冲豆子', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_tomb1', evidenceDay: '2026-12-08', endTs: t1 }],
    now: t1,
  });
  const b = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 经常喝美式', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_tomb2', evidenceDay: '2026-12-08', endTs: t1 + 10_000 }],
    now: t1 + 10_000,
  });
  assert.equal(a.applied, true);
  assert.equal(b.applied, true);

  // Record a forget tombstone for '咖啡' at t2 (after ep_tomb1/ep_tomb2).
  db.prepare(`
    INSERT INTO forget_tombstones(scope, chat_id, target_user_id, keyword, created_at)
    VALUES ('group', 'g1', 'u1', '咖啡', ?)
  `).run(t2);

  // 1. insertSemantic blocked by tombstone.
  const blockedInsert = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 偏爱手冲咖啡', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_tomb1', evidenceDay: '2026-12-08', endTs: t1 }],
    now: t3,
  });
  assert.deepEqual(blockedInsert, { applied: false, reason: 'tombstoned' });

  // 2. supersedeSemantic blocked by tombstone without superseding the old row.
  const blockedSupersede = store.supersedeSemantic(a.id, {
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 改喝冰美式咖啡', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_tomb1', evidenceDay: '2026-12-08', endTs: t1 }],
    now: t3,
  });
  assert.deepEqual(blockedSupersede, { applied: false, reason: 'tombstoned' });
  assert.equal(store.getSemantic(a.id)?.status, 'confirmed');

  // 3. mergeSemantics compares against max(lastSupportedAt) of sources even when episodeIds is empty.
  const blockedMerge = store.mergeSemantics([a.id, b.id], {
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 喜欢手冲与美式咖啡', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [],
    now: t3,
  });
  assert.deepEqual(blockedMerge, { applied: false, reason: 'tombstoned' });
  assert.equal(store.getSemantic(a.id)?.status, 'confirmed');
  assert.equal(store.getSemantic(b.id)?.status, 'confirmed');

  // 4. Manual profile CRUD bypasses tombstones, sets edited_at lock, updates segmented content, and soft-deletes.
  const manual = store.insertManualProfile({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    subCategory: 'preference', content: 'u1 手动确认喜欢咖啡', evidenceDay: '2026-12-08', now: t3,
  });
  const manualRow = store.getSemantic(manual.id);
  assert.equal(manualRow?.origin, 'manual');
  assert.equal(manualRow?.editedAt, t3);
  assert.equal(db.prepare('SELECT active FROM vector_entries WHERE target_id = ?').pluck().get(manual.id), 1);

  assert.equal(store.updateManualProfile(manual.id, 'u1', 'u1 改为只喝拿铁', t3 + 1000), true);
  assert.equal(store.getSemantic(manual.id)?.editedAt, t3 + 1000);
  assert.equal(
    db.prepare('SELECT content_segmented FROM semantic_memories WHERE id = ?').pluck().get(manual.id),
    segmentForIndex('u1 改为只喝拿铁'),
  );

  assert.equal(store.removeManualProfile(manual.id, 'u1', t3 + 2000), true);
  assert.equal(store.getSemantic(manual.id)?.deleted, 1);
  assert.equal(store.getSemantic(manual.id)?.content, '');
}));

test('groundSemanticScope and SemanticStore enforce three-tier scope and subject invariants', withTempDb((_t, db) => {
  const now = Date.parse('2026-12-08T12:00:00+08:00');
  const store = createMemoryStore(db);

  const profileUsers = new Set(['u1']);
  const chatUsers = new Set(['u1', 'u2']);

  // group_context only valid in group.
  assert.equal(groundSemanticScope({
    episodeScopeType: 'dm', chatId: 'u1', category: 'group_context', subjectId: null, profileUsers, chatUsers,
  }), null);
  assert.deepEqual(groundSemanticScope({
    episodeScopeType: 'group', chatId: 'g1', category: 'group_context', subjectId: 'u999', profileUsers, chatUsers,
  }), { scopeType: 'group', subjectId: null });

  // user_profile enforces strict DM owner and group participant set.
  assert.deepEqual(groundSemanticScope({
    episodeScopeType: 'dm', chatId: 'u1', category: 'user_profile', subjectId: null, profileUsers, chatUsers,
  }), { scopeType: 'dm', subjectId: 'u1' });
  assert.equal(groundSemanticScope({
    episodeScopeType: 'dm', chatId: 'u1', category: 'user_profile', subjectId: 'u2', profileUsers, chatUsers,
  }), null);
  assert.equal(groundSemanticScope({
    episodeScopeType: 'group', chatId: 'g1', category: 'user_profile', subjectId: 'u2', profileUsers, chatUsers,
  }), null);
  assert.deepEqual(groundSemanticScope({
    episodeScopeType: 'group', chatId: 'g1', category: 'user_profile', subjectId: 'u1', profileUsers, chatUsers,
  }), { scopeType: 'group_member', subjectId: 'u1' });

  // Write-side defensive assertions reject structurally illegal scope/category combinations.
  assert.throws(() => store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: null,
    category: 'group_context', subCategory: null,
    content: '非法群语境', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [], now,
  }), TypeError);
  assert.throws(() => store.insertSemantic({
    scopeType: 'group', chatId: 'g1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: '非法作用域画像', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [], now,
  }), TypeError);
  assert.throws(() => store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: null,
    category: 'user_profile', subCategory: 'preference',
    content: '缺少主体画像', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [], now,
  }), TypeError);
  assert.throws(() => store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u1',
    category: 'domain_fact', subCategory: null,
    content: '非画像用 group_member', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
    episodeIds: [], now,
  }), TypeError);
}));
