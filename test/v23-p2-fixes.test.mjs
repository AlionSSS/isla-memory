import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from './support/robots.mjs';
import { segmentForIndex } from '../dist/common/text.js';
import { mergeConfig } from '../dist/config/config.js';
import { loadCoreConfigFile } from '../dist/config/config-file.js';
import { createEpisodeProcessor } from '../dist/extraction/episode-extraction.js';
import { parseEpisodeExtraction } from '../dist/extraction/episode-model.js';
import { createReflectionProcessor } from '../dist/extraction/global-reflection.js';
import { createExtractionPipeline } from '../dist/extraction/pipeline.js';
import { parseGlobalReflection } from '../dist/extraction/reflection-model.js';
import { createSemanticProcessor } from '../dist/extraction/semantic-extraction.js';
import { parseSemanticExtract, parseSemanticResolve } from '../dist/extraction/semantic-model.js';
import { createMemoryStore, DAY_MS, TENTATIVE_TTL_MS } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';
import { runRebuild } from '../scripts/rebuild-memory.mjs';

function withTempDb(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-p2-'));
    const db = openMemoryDb(dir, 'NORMAL');
    try {
      await fn(t, db, dir);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function withTempDir(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-p2-reg-'));
    try {
      await fn(t, dir);
    } finally {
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
  topic = '日常',
  summary = '测试情景',
  outcome = 'casual',
  salienceScore = 2,
  semanticProcessed = 1,
  participants = ['u1'],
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
  createMemoryStore(db).ensureVectorEntry({ targetType: 'episode', targetId: id, scopeType, chatId, active: true });
}

test('P2-11 & P2-20: new chat waits full reflection interval and does not skip unprocessed high-salience episodes', withTempDb(async (t, db) => {
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  seedEpisode(db, {
    id: 'ep_1', scopeType: 'group', chatId: 'g1', startTs: t0, salienceScore: 1, semanticProcessed: 1,
  });

  const llm = await startMockLlm(t, () => ({
    newSemantics: [], tentativeDecisions: [], merges: [], expireTransientIds: [],
  }));
  const config = mergeConfig({}, {
    reflectionLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-refl' },
    reflection: { enabled: true, intervalDays: 7, maxEpisodesPerChunk: 20 },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });

  // Only 60 seconds after the very first episode: must NOT run yet.
  const tooEarly = await pipeline.runStage('reflection', new AbortController().signal, t0 + 60_000);
  assert.equal(tooEarly, undefined);
  assert.equal(llm.requests.length, 0);

  // Add an unprocessed high-salience episode before a later low-salience episode.
  seedEpisode(db, {
    id: 'ep_2_pending', scopeType: 'group', chatId: 'g1', startTs: t0 + DAY_MS, salienceScore: 4, semanticProcessed: 0,
  });
  seedEpisode(db, {
    id: 'ep_3_low', scopeType: 'group', chatId: 'g1', startTs: t0 + 2 * DAY_MS, salienceScore: 1, semanticProcessed: 1,
  });

  // After 7 days, reflection runs ONLY on the contiguous processed prefix (ep_1), never skipping ep_2_pending!
  const firstRun = await pipeline.runStage('reflection', new AbortController().signal, t0 + 7 * DAY_MS);
  assert.equal(firstRun?.reflected, true);
  assert.equal(firstRun?.episodeCount, 1);

  const cursor = db.prepare('SELECT last_reflected_episode_rowid FROM reflection_cursors WHERE scope_type = ? AND chat_id = ?').pluck().get('group', 'g1');
  const ep1Rowid = db.prepare('SELECT rowid FROM episodes WHERE id = ?').pluck().get('ep_1');
  assert.equal(cursor, ep1Rowid);
}));

test('reflection never deadlocks on low-salience semantic_processed=0, editEpisode/reextractEpisode guard salience>=3, and manual run reports running=true', withTempDb(async (t, db) => {
  const t0 = Date.parse('2026-12-01T10:00:00+08:00');
  const store = createMemoryStore(db);

  seedEpisode(db, {
    id: 'ep_low_stuck', scopeType: 'group', chatId: 'g_low', startTs: t0, salienceScore: 2, semanticProcessed: 0,
  });
  seedEpisode(db, {
    id: 'ep_after_low', scopeType: 'group', chatId: 'g_low', startTs: t0 + 60_000, salienceScore: 1, semanticProcessed: 1,
  });
  seedEpisode(db, {
    id: 'ep_high_pending', scopeType: 'group', chatId: 'g_low', startTs: t0 + 120_000, salienceScore: 3, semanticProcessed: 0,
  });

  // Low-salience episodes cannot be re-queued as semantic_processed=0.
  assert.equal(store.reextractEpisode('ep_low_stuck'), false);
  const editedLow = store.editEpisode('ep_low_stuck', { salienceScore: 2, reextractSemantic: true });
  assert.equal(editedLow?.semanticProcessed, true);
  // Lowering a pending high-salience episode below 3 automatically marks it processed.
  const lowered = store.editEpisode('ep_high_pending', { salienceScore: 2 });
  assert.equal(lowered?.semanticProcessed, true);

  // Put ep_low_stuck back to 0 to simulate pre-existing dirty data: reflection must still pass through it.
  db.prepare('UPDATE episodes SET semantic_processed = 0 WHERE id = ?').run('ep_low_stuck');

  let observedRunning = false;
  const llm = await startMockLlm(t, () => {
    observedRunning = pipeline.status().reflection.running;
    return { newSemantics: [], tentativeDecisions: [], merges: [], expireTransientIds: [] };
  });
  const config = mergeConfig({}, {
    reflectionLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-refl' },
    reflection: { enabled: true, intervalDays: 7, maxEpisodesPerChunk: 20 },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });

  const run = await pipeline.runStage('reflection', new AbortController().signal, t0 + 7 * DAY_MS, { forceDue: true });
  assert.equal(run?.reflected, true);
  assert.equal(run?.episodeCount, 3);
  assert.equal(observedRunning, true);
  assert.equal(pipeline.status().reflection.running, false);
}));

test('P2-12: reflection promotes in-window tentative before final expiry sweep', withTempDb(async (t, db) => {
  const createdAt = Date.parse('2026-11-01T10:00:00+08:00');
  const epTs = createdAt + 28 * DAY_MS; // before 30-day tentative expiry
  const windowEnd = createdAt + 35 * DAY_MS; // after 30-day tentative expiry

  seedEpisode(db, {
    id: 'ep_init', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-11-01', startTs: createdAt, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_support', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-11-29', startTs: epTs, participants: ['u1'],
  });

  const store = createMemoryStore(db);
  const promotedTarget = store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 喜欢听轻音乐', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_init', evidenceDay: '2026-11-01', endTs: createdAt }],
    now: createdAt,
  });
  const unconfirmedStale = store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 可能想去跳伞', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_init', evidenceDay: '2026-11-01', endTs: createdAt }],
    now: createdAt,
  });

  const llm = await startMockLlm(t, (body) => {
    const user = JSON.parse(body.messages[1].content);
    // Both tentative items must still be visible to the reflection prompt!
    assert.ok(user.tentativeSemantics.some((item) => item.id === promotedTarget.id));
    assert.ok(user.tentativeSemantics.some((item) => item.id === unconfirmedStale.id));
    return {
      newSemantics: [],
      tentativeDecisions: [{ id: promotedTarget.id, action: 'promote', additionalEpisodeIds: ['ep_support'] }],
      merges: [],
      expireTransientIds: [],
    };
  });

  const processor = createReflectionProcessor(db);
  const epRow = db.prepare(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome, salience_score AS salienceScore
    FROM episodes WHERE id = 'ep_support'
  `).get();

  const stats = await processor.reflectChunk('dm', 'u1', [epRow], {
    model: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-refl' },
    signal: new AbortController().signal,
    referenceNow: windowEnd,
  });
  assert.equal(stats.promotedCount, 1);
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(promotedTarget.id), 'confirmed');
  // Unpromoted stale tentative is swept at windowEnd after commit.
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(unconfirmedStale.id), 'expired');
}));

test('P2-12 & P2-20: semantic extraction anchors clock to ep.endTs, rejects foreign DM subjectId, deduplicates intra-episode', withTempDb(async (t, db) => {
  const day1 = Date.parse('2026-11-01T10:00:00+08:00');
  const day2 = Date.parse('2026-11-05T10:00:00+08:00');
  const wallClockNow = day1 + 45 * DAY_MS; // far past 30-day tentative TTL

  seedEpisode(db, {
    id: 'ep_dm_1', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-11-01',
    startTs: day1, salienceScore: 4, semanticProcessed: 1, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_dm_2', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-11-05',
    startTs: day2, salienceScore: 4, semanticProcessed: 0, participants: ['u1'],
  });
  // Another episode with the exact same timestamp as ep_dm_2 inserted later (higher rowid): must NOT appear in context!
  seedEpisode(db, {
    id: 'ep_dm_same_ts_later', scopeType: 'dm', chatId: 'u1', eventDateStart: '2026-11-05',
    startTs: day2, salienceScore: 2, semanticProcessed: 1, participants: ['u1'],
  });

  const store = createMemoryStore(db);
  const existingTentative = store.insertSemantic({
    scopeType: 'dm', chatId: 'u1', subjectId: 'u1',
    category: 'user_profile', subCategory: 'preference',
    content: 'u1 喜欢手冲咖啡', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_dm_1', evidenceDay: '2026-11-01', endTs: day1 }],
    now: day1,
  });
  const expAt = db.prepare('SELECT tentative_expires_at FROM semantic_memories WHERE id = ?').pluck().get(existingTentative.id);
  assert.equal(expAt, day1 + TENTATIVE_TTL_MS);

  const llm = await startMockLlm(t, (body) => {
    const sys = body.messages[0].content;
    const user = JSON.parse(body.messages[1].content);
    if (sys.includes('语义记忆与语义图谱提炼器')) {
      // Strict causality: same-ts higher-rowid episode must not leak into readOnlyContextEpisodes.
      assert.ok(!user.readOnlyContextEpisodes.some((ep) => ep.id === 'ep_dm_same_ts_later'));
      return {
        semantics: [
          {
            category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
            statement: 'u1 喜欢手冲咖啡', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
          },
          // Duplicate candidate in same episode (diff spacing/case) -> must be deduped.
          {
            category: 'user_profile', subCategory: 'preference', subjectId: 'u1',
            statement: '  u1   喜欢手冲咖啡 ', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
          },
          // Foreign subjectId in DM -> must be dropped instead of overwritten to u1.
          {
            category: 'user_profile', subCategory: 'identity', subjectId: 'foreign_user',
            statement: 'foreign_user 是产品经理', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    return {
      semanticDecisions: user.semanticCandidates.map((c) => ({
        index: c.index,
        action: 'REINFORCE',
        targetId: c.existing[0].id,
        content: null,
      })),
      graphDecisions: [],
    };
  });

  const config = mergeConfig({}, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-sem' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });
  // Even though wall clock is 45 days later, backlog episode ep_dm_2 runs anchored to day2 and promotes existingTentative!
  const stats = await pipeline.runStage('semantic', new AbortController().signal, wallClockNow);
  assert.equal(stats?.processed, true);
  assert.equal(stats?.promoted, 1);
  assert.equal(stats?.fastPathAdded, 0);

  const rows = db.prepare('SELECT id, content, status FROM semantic_memories WHERE deleted = 0').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, existingTentative.id);
  assert.equal(rows[0].status, 'confirmed');
}));

test('P2-13: rebuild-memory loadBatchImages slices maxPerBatch before computing imageCounts', withTempDb(async (t, db, dir) => {
  const dbPath = join(dir, 'memory.db');
  const now = Date.parse('2026-12-08T10:00:00+08:00');
  const r1 = db.prepare(`
    INSERT INTO raw_episodes(scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp)
    VALUES ('group', 'g1', 'm1', 'u1', '老张', '看图一 [image]', 0, ?)
  `).run(now);
  const r2 = db.prepare(`
    INSERT INTO raw_episodes(scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp)
    VALUES ('group', 'g1', 'm2', 'u1', '老张', '看图二 [image]', 0, ?)
  `).run(now + 1000);
  db.prepare(`
    INSERT INTO raw_images(raw_rowid, ordinal, media_type, bytes, sha256, data)
    VALUES (?, 0, 'image/png', 4, 'h1', ?), (?, 0, 'image/png', 4, 'h2', ?)
  `).run(r1.lastInsertRowid, Buffer.from([1, 2, 3, 4]), r2.lastInsertRowid, Buffer.from([5, 6, 7, 8]));
  db.close();

  const seenImgCounts = [];
  const llm = await startMockLlm(t, (body) => {
    const content = body.messages[1].content;
    const textPart = Array.isArray(content) ? content.find((p) => p.type === 'text').text : content;
    const imageParts = Array.isArray(content) ? content.filter((p) => p.type === 'image_url') : [];
    const lines = textPart.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
    const jsonlImgsTotal = lines.reduce((sum, l) => sum + (l.imgs ?? 0), 0);
    seenImgCounts.push({ jsonlImgsTotal, sentImages: imageParts.length });
    return { episodes: [] };
  });

  await runRebuild({
    dbPath,
    apply: true,
    skipVectors: true,
    config: {
      extractorLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-ep' },
      extractionImages: { enabled: true, maxPerBatch: 1 },
      reflection: { enabled: false },
    },
  });

  assert.equal(seenImgCounts.length, 1);
  assert.equal(seenImgCounts[0].sentImages, 1);
  assert.equal(seenImgCounts[0].jsonlImgsTotal, 1);
}));

test('P2-14, P2-15, P2-16, P2-17, P2-18 & P2-20: recall, admin, vector topic, lazy auth, rerank refresh', withTempDir(async (t, dir) => {
  // P2-20: config-file rejects removed `autoProfile` key
  const cfgDir = join(dir, 'cfg-check');
  mkdtempSync(join(dir, 'cfg-'));
  writeFileSync(join(dir, 'isla-memory.config.json'), JSON.stringify({ autoProfile: { enabled: true } }));
  assert.throws(() => loadCoreConfigFile(dir), /Unknown key "autoProfile"/);
  rmSync(join(dir, 'isla-memory.config.json'));
  void cfgDir;

  // Track embedded texts to verify P2-18 (episode embeds topic + summary)
  const embeddedInputs = [];
  const embeddingProvider = {
    mode: 'custom_provider',
    fingerprint: 'test-vec-v1',
    dimensions: 256,
    destination: 'local',
    async embedBatch(texts) {
      embeddedInputs.push(...texts);
      return texts.map(() => {
        const v = new Float32Array(256);
        v[0] = 1;
        return v;
      });
    },
  };

  // Async reranker that triggers a mid-flight manual profile update to verify P2-20 content refresh
  let midFlightEdit;
  const reranker = {
    destination: 'local',
    async rerank(params) {
      if (midFlightEdit) {
        const fn = midFlightEdit;
        midFlightEdit = undefined;
        await fn();
      }
      return params.candidates.map((c, idx) => ({ id: c.id, score: 1 - idx * 0.1 }));
    },
  };

  const registry = new BotRegistry();
  await registry.init(dir, {
    retrieval: { annIndex: 'disabled' },
    embedding: embeddingProvider,
    reranker,
    reflection: { enabled: false },
    triggers: { pollIntervalMs: 20 },
  });
  try {
  const bot = { platform: 'default', accountId: '42' };
  const engine = await openTestEngine(registry, bot);
  const dmCtx = registry.createAccessContext(bot, {
    chatId: 'u1', requesterId: 'u1', messageType: 'private',
    role: 'user', capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
  });
  const groupBCtx = registry.createAccessContext(bot, {
    chatId: 'gB', requesterId: 'u1', messageType: 'group',
    role: 'user', capabilities: ['read_memory', 'read_raw_episode'],
  });
  const rawOnlyCtx = registry.createAccessContext(bot, {
    chatId: 'gB', requesterId: 'u1', messageType: 'group',
    role: 'user', capabilities: ['read_raw_episode'],
  });

  // P2-20: beginTrackedReply succeeds with only `read_raw_episode` capability (no `read_memory`).
  const now = Date.now() - 5_000;
  await engine.handleOneBotEvent({
    post_type: 'message', platform: 'default', self_id: '42', message_type: 'group', sub_type: 'normal',
    group_id: 'gB', user_id: 'u1', message_id: 'm_raw_1', time: now, message: '测试消息',
    sender: { nickname: '群B名片' },
  });
  const tracker = engine.beginTrackedReply(rawOnlyCtx, 'm_raw_1');
  const confirmed = await tracker.confirm({
    messageType: 'group', chatId: 'gB', messageId: 'm_bot_1', content: '收到', timestamp: now + 500,
  });
  assert.equal(confirmed.persisted, true);

  // P2-16: admin rejects '*' / 'dm' as concrete groupId or sourceGroupId.
  await assert.rejects(() => engine.admin.addManualProfile(dmCtx, {
    subCategory: 'identity', content: '测试', groupId: '*',
  }), TypeError);
  await assert.rejects(() => engine.admin.addManualProfile(dmCtx, {
    subCategory: 'identity', content: '测试', groupId: 'dm',
  }), TypeError);
  await assert.rejects(() => engine.admin.addScopeGrant(dmCtx, {
    sourceScopeType: 'group_member', sourceGroupId: '*', subCategory: '*', targetGroupId: 'gB',
  }), TypeError);
  await assert.rejects(() => engine.admin.addScopeGrant(dmCtx, {
    sourceScopeType: 'group_member', sourceGroupId: 'dm', subCategory: '*', targetGroupId: 'gB',
  }), TypeError);

  // P2-17: u2 has a group card in gA only; reading u2's profile in gB must NOT leak gA's nickname.
  await engine.handleOneBotEvent({
    post_type: 'message', platform: 'default', self_id: '42', message_type: 'group', sub_type: 'normal',
    group_id: 'gA', user_id: 'u2', message_id: 'm_ga_1', time: now, message: '大家好',
    sender: { card: '秘密群A马甲' },
  });
  const u2ProfileInB = await engine.getUserProfile(groupBCtx, { userIds: ['u2'] });
  assert.equal(u2ProfileInB.profiles[0].name, 'u2');

  // P2-14: inspectSocialContext escapes SQL LIKE wildcards and validates userId even when entity is set.
  const dbPath = join(dir, 'bots', 'default_42', 'memory.db');
  const dbDirect = openMemoryDb(join(dir, 'bots', 'default_42'), 'NORMAL');
  try {
    const store = createMemoryStore(dbDirect);
    // Seed a tentative semantic to verify P2-16 excludeSemantic rejects non-confirmed rows.
    seedEpisode(dbDirect, {
      id: 'ep_vec_topic', scopeType: 'group', chatId: 'gB', startTs: now,
      topic: '星辰计划主题', summary: '讨论了架构方案', salienceScore: 2, semanticProcessed: 1, participants: ['u1'],
    });
    const tent = store.insertSemantic({
      scopeType: 'dm', chatId: 'u1', subjectId: 'u1',
      category: 'user_profile', subCategory: 'preference',
      content: '待观察偏好', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
      episodeIds: [{ id: 'ep_vec_topic', evidenceDay: '2026-12-08', endTs: now }],
      now,
    });
    const exRes = await engine.admin.excludeSemantic(dmCtx, { semanticId: tent.id, targetGroupId: 'gB' });
    assert.equal(exRes.updated, false);

    // Seed an entity edge in gB so `entity: '%'` would have matched under unescaped LIKE.
    const n1 = store.upsertGraphNode({ scopeType: 'group', chatId: 'gB', nodeType: 'User', canonicalKey: 'u1', name: 'u1' }, now);
    const n2 = store.upsertGraphNode({ scopeType: 'group', chatId: 'gB', nodeType: 'Entity', canonicalKey: 'apollo', name: 'Apollo引擎' }, now);
    store.insertGraphEdge({
      scopeType: 'group', chatId: 'gB', sourceNodeId: n1, relationType: 'OWNS', label: '负责',
      targetNodeId: n2, certainty: 'explicit', episodeId: 'ep_vec_topic', episodeEndTs: now,
      evidenceDay: '2026-12-08', now,
    });

    // Seed long profiles for u1 in gB to trigger P2-15 budget truncation (> 600 chars single card).
    for (let i = 0; i < 4; i++) {
      await engine.admin.addManualProfile(dmCtx, {
        subCategory: 'identity',
        content: `身份条目_${i}_` + '长'.repeat(240),
        groupId: 'gB',
      });
    }
  } finally {
    dbDirect.close();
  }

  // P2-14 checks
  const wildcardRes = await engine.inspectSocialContext(groupBCtx, { entity: '%' });
  assert.equal(wildcardRes.semanticRelations.length, 0);
  const realEntityRes = await engine.inspectSocialContext(groupBCtx, { entity: 'Apollo' });
  assert.equal(realEntityRes.semanticRelations.length, 1);
  await assert.rejects(() => engine.inspectSocialContext(groupBCtx, { entity: 'Apollo', userId: '   ' }), TypeError);

  // P2-15: budget truncation sets participantProfilesTruncated = true and filters sources.
  const turnCtx = await engine.prepareTurnContext(groupBCtx, {
    mode: 'turn_profile',
    turn: { messageId: 'm_raw_1', message: '测试消息' },
  });
  assert.equal(turnCtx.participantProfilesTruncated, true);
  assert.equal(turnCtx.profiles.length, 1);
  assert.equal(turnCtx.profiles[0].identity.length, 2); // 2 * ~245 <= 600, 3rd exceeds 600
  const keptSemIds = new Set(turnCtx.profiles[0].identity.map((item) => item.id));
  const semSources = turnCtx.sources.filter((s) => s.kind === 'semantic');
  assert.equal(semSources.length, 2);
  assert.ok(semSources.every((s) => keptSemIds.has(s.id)));

  // P2-18: episode vectorization embeds `topic：summary`
  const deadline = performance.now() + 3_000;
  while (!embeddedInputs.includes('星辰计划主题：讨论了架构方案') && performance.now() < deadline) {
    await wait(20);
  }
  assert.ok(embeddedInputs.includes('星辰计划主题：讨论了架构方案'));

  // P2-20: async rerank refreshes mutated semantic content instead of returning stale snapshot
  const editable = await engine.admin.addManualProfile(dmCtx, {
    subCategory: 'personal_fact',
    content: '蓝鲸项目的原始端口是 8080',
  });
  midFlightEdit = async () => {
    await engine.admin.updateManualProfile(dmCtx, editable.id, '蓝鲸项目的最新端口已改为 9090');
  };
  const searchRes = await engine.searchMemory(dmCtx, {
    keywords: ['蓝鲸项目'],
    memoryTypes: ['semantic'],
    retrievalMode: 'fts',
  });
  assert.equal(searchRes.items.length, 1);
  assert.equal(searchRes.items[0].content, '蓝鲸项目的最新端口已改为 9090');
  void dbPath;
  } finally {
    await registry.shutdownAll();
  }
}));

test('Self profile: botSelfId allowed in both user_profile (group & DM) and semantic graph', withTempDir(async (t, dir) => {
  const seenPayloads = [];
  const llm = await startMockLlm(t, (body) => {
    const userPrompt = body.messages?.[1]?.content ?? '';
    const parsed = JSON.parse(userPrompt);
    seenPayloads.push(parsed);
    if (parsed.scopeType === 'dm') {
      return {
        semantics: [
          {
            category: 'user_profile',
            subCategory: 'preference',
            subjectId: '9999',
            statement: '我喜欢晚上和大家聊天。',
            certainty: 'explicit',
            temporalType: 'permanent',
            validUntil: null,
          },
          {
            category: 'user_profile',
            subCategory: 'identity',
            subjectId: 'foreign_user',
            statement: 'foreign_user 是陌生人。',
            certainty: 'explicit',
            temporalType: 'permanent',
            validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    return {
      semantics: [
        {
          category: 'user_profile',
          subCategory: 'identity',
          subjectId: '9999',
          statement: '我是一只小鲸鱼。',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
        },
        {
          category: 'user_profile',
          subCategory: 'identity',
          subjectId: 'u1',
          statement: '小明是我的主人。',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
        },
      ],
      graphEdges: [
        {
          source: { type: 'User', key: 'u1', name: '小明' },
          relationType: 'RELATED_TO',
          label: '我的主人',
          target: { type: 'User', key: '9999', name: '我' },
          certainty: 'explicit',
        },
      ],
    };
  });

  const registry = new BotRegistry();
  await registry.init(dir, {
    extractorLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock' },
    reflection: { enabled: false },
  });
  try {
    const bot = { platform: 'onebot_v11', accountId: '9999' };
    const engine = await openTestEngine(registry, bot);
    const db = openMemoryDb(join(dir, 'bots', 'onebot_v11_9999'), 'NORMAL');
    try {
      const now = Date.UTC(2026, 11, 10, 10, 0, 0);
      db.prepare(`
        INSERT OR REPLACE INTO chat_members(scope, chat_id, user_id, display_name, updated_at)
        VALUES ('group', 'g1', 'u1', '小明', ?)
      `).run(now);
      seedEpisode(db, {
        id: 'ep_tierb', scopeType: 'group', chatId: 'g1', startTs: now,
        topic: '主人关系', summary: '2026-12-10 小明提到他是我的主人，我也说自己是一只小鲸鱼。',
        salienceScore: 4, semanticProcessed: 0, participants: ['u1'],
      });
      seedEpisode(db, {
        id: 'ep_dm_self', scopeType: 'dm', chatId: 'u1', startTs: now + 60_000,
        topic: '私聊偏好', summary: '2026-12-10 我告诉 u1 我喜欢晚上和大家聊天。',
        salienceScore: 4, semanticProcessed: 0, participants: ['u1'],
      });
      const processor = createSemanticProcessor(db);
      const res = await processor.processEpisode('ep_tierb', {
        model: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock' },
        timeZone: 'Asia/Shanghai',
        signal: new AbortController().signal,
        botSelfId: '9999',
      });
      assert.equal(res.processed, true);
      assert.equal(res.graphAdded, 1);
      assert.equal(seenPayloads[0].selfUserId, '9999');

      const dmRes = await processor.processEpisode('ep_dm_self', {
        model: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock' },
        timeZone: 'Asia/Shanghai',
        signal: new AbortController().signal,
        botSelfId: '9999',
      });
      assert.equal(dmRes.processed, true);

      // user_profile for both botSelfId and human u1 kept; foreign_user in DM still dropped
      const profiles = db.prepare(
        `SELECT scope_type AS scopeType, subject_id AS subjectId FROM semantic_memories WHERE category = 'user_profile' ORDER BY rowid`,
      ).all();
      assert.deepEqual(profiles, [
        { scopeType: 'group_member', subjectId: '9999' },
        { scopeType: 'group_member', subjectId: 'u1' },
        { scopeType: 'dm', subjectId: '9999' },
      ]);

      // Group recall reads both botSelfId profile and graph edges
      const groupCtx = registry.createAccessContext(bot, {
        messageType: 'group', chatId: 'g1', requesterId: 'u1', role: 'user', capabilities: ['read_memory'],
      });
      const userProfile = await engine.getUserProfile(groupCtx, { userIds: ['u1', '9999'] });
      assert.equal(userProfile.profiles.length, 2);
      const u1Profile = userProfile.profiles.find((p) => p.userId === 'u1');
      const botProfile = userProfile.profiles.find((p) => p.userId === '9999');
      assert.equal(u1Profile.relations.length, 1);
      assert.equal(u1Profile.relations[0].label, '我的主人');
      assert.equal(u1Profile.relations[0].target, '我(9999)');
      assert.deepEqual(botProfile.identity.map((i) => i.content), ['我是一只小鲸鱼。']);

      // DM recall allows reading botSelfId while blocking foreign_user
      const dmCtx = registry.createAccessContext(bot, {
        messageType: 'private', chatId: 'u1', requesterId: 'u1', role: 'user', capabilities: ['read_memory'],
      });
      const dmSelfProfile = await engine.getUserProfile(dmCtx, { userIds: ['9999', 'foreign_user'] });
      assert.equal(dmSelfProfile.profiles.length, 1);
      assert.equal(dmSelfProfile.profiles[0].userId, '9999');
      assert.deepEqual(dmSelfProfile.profiles[0].preferences.map((i) => i.content), ['我喜欢晚上和大家聊天。']);

      const social = await engine.inspectSocialContext(groupCtx, { userId: '9999' });
      assert.equal(social.semanticRelations.length, 1);
      assert.equal(social.semanticRelations[0].from, '小明(u1)');
      assert.equal(social.semanticRelations[0].to, '我(9999)');
    } finally {
      db.close();
    }
  } finally {
    await registry.shutdownAll();
  }
}));

test('Gray resilience: negative OneBot message_id recovery and json_object parser tolerance', withTempDb(async (_t, db) => {
  // Episode parser tolerates stringified / float / snake_case salienceScore
  const drafts = parseEpisodeExtraction(JSON.stringify({
    episodes: [
      {
        topic: '负数消息测试',
        summary: '2026-12-10 小明发了一条消息。',
        outcome: 'casual',
        salience_score: '2.6',
        eventDateStart: '2026-12-10',
        eventDateEnd: '2026-12-10',
        participantIds: ['u1'],
        sourceMessageIds: ['10000001'],
      },
    ],
  }));
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].salienceScore, 3);

  // commitBatch recovers dropped leading '-' when '-10000001' is in the batch
  const now = Date.UTC(2026, 11, 10, 10, 0, 0);
  db.prepare(`
    INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled, event_type)
    VALUES ('-10000001', 'group', 'g1', 'u1', '小明', '测试消息', 0, ?, 0, 'msg')
  `).run(now);
  const row = db.prepare(`
    SELECT rowid, message_id AS messageId, scope, chat_id AS chatId, user_id AS userId,
      display_name AS displayName, content, is_self AS isSelf, timestamp, recalled,
      sender_role AS senderRole, reply_to_id AS replyToId, event_type AS eventType, notice_event AS noticeEvent
    FROM raw_episodes WHERE message_id = '-10000001'
  `).get();
  const processor = createEpisodeProcessor(db);
  const committed = processor.commitBatch(
    { cursor: { scope: 'group', chatId: 'g1', lastRowid: 0, lastExtractAt: 0, epoch: 0 }, newRows: [row], overlap: [] },
    drafts,
    { timeZone: 'Asia/Shanghai', now, skipConcurrencyCheck: true },
  );
  assert.equal(committed.persistedIds.length, 1);
  const cited = db.prepare('SELECT message_id FROM episode_sources WHERE episode_id = ?').pluck().all(committed.persistedIds[0]);
  assert.deepEqual(cited, ['-10000001']);

  // Semantic & reflection parsers tolerate omitted empty sibling arrays
  assert.deepEqual(parseSemanticExtract(JSON.stringify({ semantics: [] })).graphEdges, []);
  assert.deepEqual(parseSemanticResolve(JSON.stringify({ semanticDecisions: [] })).graphDecisions, []);
  const ref = parseGlobalReflection(JSON.stringify({ merges: [] }));
  assert.deepEqual(ref.newSemantics, []);
  assert.deepEqual(ref.tentativeDecisions, []);
  assert.deepEqual(ref.expireTransientIds, []);
}));

test('Group user_profile attribution rejects chat_members absent from episode_participants', withTempDb(async (t, db) => {
  const day1 = Date.UTC(2026, 11, 1, 10, 0, 0);
  const day2 = Date.UTC(2026, 11, 2, 10, 0, 0);
  const day3 = Date.UTC(2026, 11, 3, 10, 0, 0);

  // u3 is in chat_members, but did NOT participate in ep_g_1, ep_r1, or ep_r2.
  for (const uid of ['u1', 'u2', 'u3']) {
    db.prepare(`
      INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at)
      VALUES ('group', 'g1', ?, ?, ?)
    `).run(uid, `成员_${uid}`, day1);
  }
  seedEpisode(db, {
    id: 'ep_g_1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-01', startTs: day1,
    topic: '工厂讨论', summary: 'u1 和 u2 聊天，u3 未发言也未被提及。',
    salienceScore: 3, semanticProcessed: 0, participants: ['u1', 'u2'],
  });

  const semLlm = await startMockLlm(t, () => ({
    semantics: [
      {
        category: 'user_profile', subCategory: 'personal_fact', subjectId: 'u3',
        statement: 'u3 当前在做保安工作。', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
      },
      {
        category: 'user_profile', subCategory: 'personal_fact', subjectId: 'u1',
        statement: 'u1 在工厂上班。', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
      },
    ],
    graphEdges: [
      {
        source: { type: 'User', key: 'u1', name: '成员_u1' },
        relationType: 'COLLABORATES_WITH',
        label: '群友',
        target: { type: 'User', key: 'u3', name: '成员_u3' },
        certainty: 'explicit',
      },
    ],
  }));

  const processor = createSemanticProcessor(db);
  const res = await processor.processEpisode('ep_g_1', {
    model: { mode: 'openai_compatible', baseUrl: semLlm.baseUrl, model: 'mock-sem' },
    timeZone: 'Asia/Shanghai',
    signal: new AbortController().signal,
    botSelfId: 'bot999',
  });
  assert.equal(res.processed, true);
  assert.equal(res.fastPathAdded, 1);
  assert.equal(res.graphAdded, 1);
  assert.deepEqual(
    db.prepare("SELECT subject_id FROM semantic_memories WHERE category = 'user_profile'").pluck().all(),
    ['u1'],
  );

  // Global reflection: validate cited episodes' episode_participants for both newSemantics and tentative promote.
  seedEpisode(db, {
    id: 'ep_r0', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-01', startTs: day1 + 1_000,
    topic: 'u2 初次出现', summary: 'u2 说喜欢看电影。',
    salienceScore: 2, semanticProcessed: 1, participants: ['u2'],
  });
  seedEpisode(db, {
    id: 'ep_r1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-02', startTs: day2,
    topic: 'u1 单独聊', summary: 'u1 冒泡。',
    salienceScore: 2, semanticProcessed: 1, participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_r2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-03', startTs: day3,
    topic: 'u1 和 u2 聊', summary: 'u1 和 u2 冒泡。',
    salienceScore: 2, semanticProcessed: 1, participants: ['u1', 'u2'],
  });

  const store = createMemoryStore(db);
  const tentU2 = store.insertSemantic({
    scopeType: 'group_member', chatId: 'g1', subjectId: 'u2',
    category: 'user_profile', subCategory: 'preference',
    content: 'u2 喜欢看电影', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
    episodeIds: [{ id: 'ep_r0', evidenceDay: '2026-12-01', endTs: day1 + 1_000 }],
    now: day1 + 1_000,
  });

  const reflLlm = await startMockLlm(t, () => ({
    newSemantics: [
      {
        category: 'user_profile', subCategory: 'personal_fact', subjectId: 'u3',
        statement: 'u3 在家休息', certainty: 'explicit', temporalType: 'permanent', validUntil: null,
        sourceEpisodeIds: ['ep_r1', 'ep_r2'],
      },
      {
        category: 'user_profile', subCategory: 'preference', subjectId: 'u2',
        statement: 'u2 喜欢在群里聊天', certainty: 'inferred', temporalType: 'permanent', validUntil: null,
        sourceEpisodeIds: ['ep_r1', 'ep_r2'],
      },
    ],
    tentativeDecisions: [
      { id: tentU2.id, action: 'promote', additionalEpisodeIds: ['ep_r1'] },
    ],
    merges: [],
    expireTransientIds: [],
  }));

  const epRows = db.prepare(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome, salience_score AS salienceScore
    FROM episodes WHERE id IN ('ep_r1', 'ep_r2') ORDER BY rowid
  `).all();
  const reflector = createReflectionProcessor(db);
  const reflRes = await reflector.reflectChunk('group', 'g1', epRows, {
    model: { mode: 'openai_compatible', baseUrl: reflLlm.baseUrl, model: 'mock-refl' },
    timeZone: 'Asia/Shanghai',
    signal: new AbortController().signal,
    referenceNow: day3 + DAY_MS,
  });
  assert.equal(reflRes.reflected, true);
  assert.equal(reflRes.newSemanticsCount, 1); // u3 dropped, u2 kept
  assert.equal(reflRes.promotedCount, 0); // ep_r1 lacks u2 so tentU2 must NOT promote

  const u2NewId = db.prepare("SELECT id FROM semantic_memories WHERE subject_id = 'u2' AND content = 'u2 喜欢在群里聊天'").pluck().get();
  assert.ok(u2NewId);
  assert.deepEqual(
    db.prepare('SELECT episode_id FROM semantic_sources WHERE semantic_id = ?').pluck().all(u2NewId),
    ['ep_r2'],
  );
  assert.equal(db.prepare('SELECT status FROM semantic_memories WHERE id = ?').pluck().get(tentU2.id), 'tentative');
}));

test('Stage 2 context isolation: caps readOnlyContextEpisodes to 2 within 45min, strips participants, places target first', withTempDb(async (t, db) => {
  const targetStart = Date.parse('2026-12-11T21:45:00+08:00');
  const minMs = 60_000;

  seedEpisode(db, {
    id: 'ep_stale_75m', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-11',
    startTs: targetStart - 80 * minMs, endTs: targetStart - 75 * minMs,
    topic: '工厂夜班闲聊', summary: 'poi 在工厂连上 10 天夜班', participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_near_3', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-11',
    startTs: targetStart - 40 * minMs, endTs: targetStart - 35 * minMs,
    topic: '最近3', summary: '较早相邻情景', participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_near_2', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-11',
    startTs: targetStart - 25 * minMs, endTs: targetStart - 20 * minMs,
    topic: '最近2', summary: '倒数第二条情景', participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_near_1', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-11',
    startTs: targetStart - 12 * minMs, endTs: targetStart - 10 * minMs,
    topic: '最近1', summary: '紧邻上一条情景', participants: ['u1'],
  });
  seedEpisode(db, {
    id: 'ep_target', scopeType: 'group', chatId: 'g1', eventDateStart: '2026-12-11',
    startTs: targetStart, endTs: targetStart + 3 * minMs,
    topic: '目标情景', summary: '猫和 poi 聊起外号', salienceScore: 3, semanticProcessed: 0, participants: ['u1'],
  });

  let capturedPrompt = '';
  const llm = await startMockLlm(t, (body) => {
    capturedPrompt = body.messages[1].content;
    return { semantics: [], graphEdges: [] };
  });

  const config = mergeConfig({}, {
    semanticLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'mock-sem' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => config });
  const stats = await pipeline.runStage('semantic', new AbortController().signal);
  assert.equal(stats?.processed, true);

  const parsed = JSON.parse(capturedPrompt);
  assert.deepEqual(parsed.readOnlyContextEpisodes.map((e) => e.id), ['ep_near_2', 'ep_near_1']);
  for (const ctx of parsed.readOnlyContextEpisodes) {
    assert.deepEqual(Object.keys(ctx).sort(), ['eventDateEnd', 'id', 'summary', 'topic']);
  }
  assert.ok(capturedPrompt.indexOf('"targetEpisode"') < capturedPrompt.indexOf('"readOnlyContextEpisodes"'));
}));
