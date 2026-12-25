import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { segmentForIndex } from '../dist/common/text.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';

const BOT = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };

function withEngine(fn, initialConfig = {}) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-recall-'));
    const db = openMemoryDb(dir, 'NORMAL');
    const authority = new AccessAuthority();
    let config = mergeConfig({}, initialConfig);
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

function dmCtx(authority, userId, capabilities = ['read_memory', 'read_raw_episode', 'write_governance']) {
  return authority.issue(BOT, {
    requesterId: userId,
    role: 'user',
    capabilities,
    messageType: 'private',
    chatId: userId,
  });
}

function groupCtx(authority, groupId, userId, role = 'user', capabilities = ['read_memory', 'read_raw_episode', 'write_governance']) {
  return authority.issue(BOT, {
    requesterId: userId,
    role,
    capabilities,
    messageType: 'group',
    chatId: groupId,
  });
}

function ownerCtx(authority) {
  return authority.issue(BOT, {
    requesterId: 'u1',
    role: 'bot_owner',
    capabilities: ['read_memory', 'write_governance'],
    messageType: 'private',
    chatId: 'u1',
  });
}

// 256-dim stub vector space: 莲白 → axis 0, 合同 → axis 2, everything else → axis 1.
// Seeded vectors are int8-scaled like the real store; the provider returns unit floats.
const STUB_DIMENSIONS = 256;
function axisVector(entries) {
  const vector = new Array(STUB_DIMENSIONS).fill(0);
  for (const [index, value] of Object.entries(entries)) vector[Number(index)] = value;
  return vector;
}
const dishAxis = axisVector({ 0: 127 });
const contractAxis = axisVector({ 2: 127 });

function stubEmbedding(engine, authority) {
  return engine.updateConfig(ownerCtx(authority), {
    retrieval: { annIndex: 'disabled' },
    embedding: {
      mode: 'custom_provider',
      fingerprint: 'test-anchor-256',
      dimensions: STUB_DIMENSIONS,
      destination: 'local',
      async embedBatch(texts) {
        return texts.map((t) => (t.includes('莲白')
          ? axisVector({ 0: 1 })
          : t.includes('合同') ? axisVector({ 2: 1 }) : axisVector({ 1: 1 })));
      },
    },
  });
}

function postDm(engine, now, messageId, text, minutesAgo) {
  return engine.handleOneBotEvent({
    platform: 'onebot', self_id: '9999', post_type: 'message', message_type: 'private',
    user_id: 'u1', message_id: messageId,
    time: Math.floor((now - minutesAgo * 60_000) / 1000),
    sender: { user_id: 'u1' },
    message: [{ type: 'text', data: { text } }],
  });
}

function seedEpisode(db, {
  id,
  scopeType = 'group',
  chatId = 'g1',
  eventDateStart = '2026-12-01',
  eventDateEnd = eventDateStart,
  startTs = Date.UTC(2026, 11, 1, 10, 0),
  endTs = startTs + 60_000,
  topic = '测试话题',
  summary = '测试摘要',
  outcome = 'resolved',
  salienceScore = 4,
  participants = ['u1'],
  vector = null,
}) {
  db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end,
      start_ts, end_ts, topic, summary, summary_segmented,
      outcome, salience_score, semantic_processed, created_at, deleted
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0)
  `).run(
    id, scopeType, chatId, eventDateStart, eventDateEnd,
    startTs, endTs, topic, summary, segmentForIndex(`${topic} ${summary}`),
    outcome, salienceScore, endTs,
  );
  const insertPart = db.prepare('INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)');
  for (const uid of participants) insertPart.run(id, uid);
  const vecId = createMemoryStore(db).ensureVectorEntry({
    targetType: 'episode',
    targetId: id,
    scopeType,
    chatId,
    subjectId: null,
    validUntil: null,
    active: true,
  });
  if (vector) {
    db.prepare('INSERT OR REPLACE INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)')
      .run(vecId, Buffer.from(vector));
  }
  return vecId;
}

function seedSemantic(db, store, {
  scopeType = 'group_member',
  chatId = 'g1',
  subjectId = 'u1',
  category = 'user_profile',
  subCategory = 'identity',
  content,
  certainty = 'explicit',
  temporalType = 'permanent',
  validUntil = null,
  now = Date.UTC(2026, 11, 5, 10, 0),
  vector = null,
}) {
  const { id } = store.insertSemantic({
    scopeType,
    chatId,
    subjectId,
    category,
    subCategory,
    content,
    certainty,
    temporalType,
    validUntil,
    episodeIds: [],
    now,
    origin: 'auto',
  });
  if (vector) {
    const vecId = db.prepare("SELECT vec_id FROM vector_entries WHERE target_type = 'semantic' AND target_id = ?").pluck().get(id);
    db.prepare('INSERT OR REPLACE INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)')
      .run(vecId, Buffer.from(vector));
  }
  return id;
}

test('getSessionContext keeps DM to the private scene and summarises pullable group scopes', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();

  db.prepare("INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at) VALUES ('private', 'u1', 'u1', '老张', ?)").run(now);
  db.prepare("INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at) VALUES ('group', 'g1', 'u1', '运维-老张', ?)").run(now);

  // DM private profile + tentative (must be excluded) + expired transient (must be excluded)
  seedSemantic(db, store, { scopeType: 'dm', chatId: 'u1', subjectId: 'u1', category: 'user_profile', subCategory: 'personal_fact', content: 'GitHub 账号是 laozhang-ops', now });
  seedSemantic(db, store, { scopeType: 'dm', chatId: 'u1', subjectId: 'u1', category: 'user_profile', subCategory: 'preference', content: '可能喜欢喝美式', certainty: 'inferred', now });
  seedSemantic(db, store, { scopeType: 'dm', chatId: 'u1', subjectId: 'u1', category: 'user_profile', subCategory: 'personal_fact', content: '上周出差去上海', temporalType: 'transient', validUntil: now - 10_000, now });

  // Group g1 member profile + group_context + 1-hop semantic graph edge
  const g1ProfId = seedSemantic(db, store, { scopeType: 'group_member', chatId: 'g1', subjectId: 'u1', category: 'user_profile', subCategory: 'identity', content: '后端群 Redis 运维负责人', now });
  const g1CtxId = seedSemantic(db, store, { scopeType: 'group', chatId: 'g1', subjectId: null, category: 'group_context', subCategory: null, content: '本群是后端开发运维交流群，禁止发广告', now });
  const u1Node = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'User', canonicalKey: 'u1', name: '运维-老张' }, now);
  const redisNode = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'Entity', canonicalKey: 'redis集群', name: '测试环境 Redis 集群' }, now);
  const ep1 = 'ep_graph_1';
  seedEpisode(db, { id: ep1, scopeType: 'group', chatId: 'g1', participants: ['u1'], startTs: now - 60_000, endTs: now - 30_000 });
  store.insertGraphEdge({
    scopeType: 'group',
    chatId: 'g1',
    sourceNodeId: u1Node,
    relationType: 'OWNS',
    label: '负责维护',
    targetNodeId: redisNode,
    certainty: 'explicit',
    episodeId: ep1,
    episodeEndTs: now - 30_000,
    evidenceDay: '2026-12-05',
    now,
  });

  // DM session context carries this DM's own profile only, plus the group scopes that hold more.
  const dm = await engine.getSessionContext(dmCtx(authority, 'u1'));
  assert.equal(dm.scene, 'dm');
  assert.ok(dm.userProfile);
  assert.equal(dm.userProfile.name, '老张');
  assert.equal(dm.userProfile.personalFacts.length, 1);
  assert.equal(dm.userProfile.personalFacts[0].source, undefined); // single scope: no provenance noise
  assert.equal(dm.userProfile.identity.length, 0);
  assert.equal(dm.userProfile.preferences.length, 0); // tentative excluded
  assert.equal(dm.userProfile.relations.length, 0);
  assert.deepEqual(dm.groupScopes.map((scope) => [scope.groupId, scope.itemCount]), [['g1', 1]]);

  // The group item and its 1-hop relation stay reachable through an explicit group scope.
  const pulled = await engine.getUserProfile(dmCtx(authority, 'u1'), { scopes: { groupId: 'g1' } });
  assert.equal(pulled.profiles[0].identity.length, 1);
  assert.equal(pulled.profiles[0].identity[0].source, undefined);
  assert.equal(pulled.profiles[0].relations.length, 1);
  assert.equal(pulled.profiles[0].relations[0].relation, 'OWNS');
  assert.equal(pulled.profiles[0].relations[0].target, '测试环境 Redis 集群');
  assert.equal(pulled.profiles[0].relations[0].source, undefined);

  // Excluding single item from DM hides it immediately, in the scope list and in the pull.
  await engine.admin.excludeSemantic(dmCtx(authority, 'u1'), { semanticId: g1ProfId, targetGroupId: 'dm' });
  const dmAfterEx = await engine.getSessionContext(dmCtx(authority, 'u1'));
  assert.equal(dmAfterEx.scene, 'dm');
  assert.deepEqual(dmAfterEx.groupScopes, []);
  const pulledAfterEx = await engine.getUserProfile(dmCtx(authority, 'u1'), { scopes: { groupId: 'g1' } });
  assert.equal(pulledAfterEx.profiles[0].identity.length, 0);

  // Disabling group->DM sync hides the synced graph edge from explicit pulls too.
  await engine.admin.setGroupDmSync(dmCtx(authority, 'u1'), { groupId: 'g1', enabled: false });
  const pulledNoSync = await engine.getUserProfile(dmCtx(authority, 'u1'), { scopes: { groupId: 'g1' } });
  assert.equal(pulledNoSync.profiles[0].relations.length, 0);

  // Group session context returns only group_context
  const grp = await engine.getSessionContext(groupCtx(authority, 'g1', 'u1'));
  assert.equal(grp.scene, 'group');
  assert.equal(grp.groupContext.length, 1);
  assert.equal(grp.groupContext[0].id, g1CtxId);
  assert.match(grp.groupContext[0].content, /后端开发运维交流群/);
}));

test('searchMemory supports multi-keyword co-occurrence boost, dateRange, memoryTypes, vector RRF, reranker & strict auth isolation', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.UTC(2026, 11, 8, 12, 0);

  // Seed 2 episodes in g1: ep_both matches both Redis and OOM; ep_one matches only Redis
  seedEpisode(db, {
    id: 'ep_both',
    scopeType: 'group',
    chatId: 'g1',
    eventDateStart: '2026-11-18',
    eventDateEnd: '2026-11-18',
    startTs: Date.UTC(2026, 10, 18, 14, 0),
    endTs: Date.UTC(2026, 10, 18, 14, 30),
    topic: 'Redis 连接异常排查',
    summary: '运维老张排查发现测试环境 Redis 因内存上限触发 OOM，重启容器后恢复。',
    salienceScore: 5,
    participants: ['u1', 'u2'],
  });
  seedEpisode(db, {
    id: 'ep_one',
    scopeType: 'group',
    chatId: 'g1',
    eventDateStart: '2026-12-05',
    eventDateEnd: '2026-12-05',
    startTs: Date.UTC(2026, 11, 5, 10, 0),
    endTs: Date.UTC(2026, 11, 5, 10, 30),
    topic: 'Redis 版本升级计划',
    summary: '小李讨论了下个月将 Redis 从 6 升级到 7 的方案。',
    salienceScore: 3,
    participants: ['u2'], // u1 did NOT participate
  });
  // Another group g2 episode (must never leak into g1)
  seedEpisode(db, {
    id: 'ep_g2',
    scopeType: 'group',
    chatId: 'g2',
    eventDateStart: '2026-11-18',
    topic: '秘密 Redis 故障',
    summary: '另一个群的 Redis OOM 故障记录。',
    participants: ['u3'],
  });

  // Semantic domain_fact in g1 + tentative in g1 (must be excluded)
  seedSemantic(db, store, {
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '测试环境 Redis 容器内存上限已调整至 4GB 防止 OOM。',
    now: Date.UTC(2026, 10, 18, 15, 0),
  });
  seedSemantic(db, store, {
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: 'Redis OOM 可能是缓存未设过期时间',
    certainty: 'inferred',
    now,
  });

  // Multi-keyword search in g1
  const g1Res = await engine.searchMemory(groupCtx(authority, 'g1', 'u1'), {
    keywords: ['Redis', 'OOM'],
    limit: 5,
  });
  assert.ok(g1Res.items.length >= 2);
  // ep_g2 and tentative semantic must NOT appear
  assert.equal(g1Res.items.some((item) => item.id === 'ep_g2'), false);
  assert.equal(g1Res.items.some((item) => item.content.includes('缓存未设过期时间')), false);
  // Items matching both Redis and OOM must outrank ep_one (matches only Redis)
  const idxBoth = g1Res.items.findIndex((item) => item.id === 'ep_both');
  const idxOne = g1Res.items.findIndex((item) => item.id === 'ep_one');
  assert.ok(idxBoth >= 0);
  if (idxOne >= 0) assert.ok(idxBoth < idxOne);

  // memoryTypes filter: episodic only + dateRange filter
  const epOnly = await engine.searchMemory(groupCtx(authority, 'g1', 'u1'), {
    keywords: ['Redis'],
    memoryTypes: ['episodic'],
    dateRange: { startDate: '2026-11-01', endDate: '2026-11-30' },
  });
  assert.equal(epOnly.items.length, 1);
  assert.equal(epOnly.items[0].id, 'ep_both');
  assert.equal(epOnly.items[0].type, 'episodic');
  assert.equal(epOnly.items[0].source, 'group:g1');

  // DM sync: u1 sees ep_both (participated), does NOT see ep_one (not participated)
  const dmRes = await engine.searchMemory(dmCtx(authority, 'u1'), {
    keywords: ['Redis'],
    memoryTypes: ['episodic'],
  });
  assert.equal(dmRes.items.length, 1);
  assert.equal(dmRes.items[0].id, 'ep_both');
  assert.equal(dmRes.items[0].source, 'group:g1(synced)');

  // Validation errors
  await assert.rejects(() => engine.searchMemory(groupCtx(authority, 'g1', 'u1'), { keywords: [] }), TypeError);
  await assert.rejects(() => engine.searchMemory(groupCtx(authority, 'g1', 'u1'), {
    keywords: ['Redis'],
    dateRange: { startDate: '2026-12-10', endDate: '2026-12-01' },
  }), RangeError);
}));

test('getUserProfile enforces group scope_grants, hides cross-group source ID, and attaches 1-hop relations', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();

  db.prepare("INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at) VALUES ('group', 'g2', 'u1', '老张', ?)").run(now);

  // u1 has DM personal_fact and preference, plus g1 identity
  const dmPrefId = seedSemantic(db, store, { scopeType: 'dm', chatId: 'u1', subjectId: 'u1', category: 'user_profile', subCategory: 'preference', content: '偏爱 Rust 写系统工具', now });
  seedSemantic(db, store, { scopeType: 'dm', chatId: 'u1', subjectId: 'u1', category: 'user_profile', subCategory: 'personal_fact', content: '住在杭州西湖区', now });
  seedSemantic(db, store, { scopeType: 'group_member', chatId: 'g1', subjectId: 'u1', category: 'user_profile', subCategory: 'identity', content: '前司架构师', now });

  // Before grants: g2 sees nothing for u1
  const before = await engine.getUserProfile(groupCtx(authority, 'g2', 'u2'), { userIds: ['u1'] });
  assert.equal(before.profiles.length, 1);
  assert.equal(before.profiles[0].preferences.length, 0);
  assert.equal(before.profiles[0].identity.length, 0);

  // Grant DM preference -> g2, and g1 identity -> '*'
  await engine.admin.addScopeGrant(dmCtx(authority, 'u1'), { sourceScopeType: 'dm', subCategory: 'preference', targetGroupId: 'g2' });
  await engine.admin.addScopeGrant(dmCtx(authority, 'u1'), { sourceScopeType: 'group_member', sourceGroupId: 'g1', subCategory: 'identity', targetGroupId: '*' });

  const after = await engine.getUserProfile(groupCtx(authority, 'g2', 'u2'), { userIds: ['u1'] });
  assert.equal(after.profiles[0].preferences.length, 1);
  assert.equal(after.profiles[0].preferences[0].source, 'dm(shared)');
  assert.equal(after.profiles[0].personalFacts.length, 0); // not granted
  assert.equal(after.profiles[0].identity.length, 1);
  assert.equal(after.profiles[0].identity[0].source, 'shared'); // hides g1

  // Exclude dmPrefId from g2
  await engine.admin.excludeSemantic(dmCtx(authority, 'u1'), { semanticId: dmPrefId, targetGroupId: 'g2' });
  const afterEx = await engine.getUserProfile(groupCtx(authority, 'g2', 'u2'), { userIds: ['u1'] });
  assert.equal(afterEx.profiles[0].preferences.length, 0);

  // Group requires userIds; DM works with no args
  await assert.rejects(() => engine.getUserProfile(groupCtx(authority, 'g2', 'u2')), TypeError);
  const dmSelf = await engine.getUserProfile(dmCtx(authority, 'u1'));
  assert.equal(dmSelf.profiles.length, 1);
  assert.equal(dmSelf.profiles[0].userId, 'u1');
  assert.equal(dmSelf.profiles[0].personalFacts.length, 1);
}));

test('inspectSocialContext traverses 1-2 hop semantic graph by user or entity, includes rule interactions, and returns empty in DM', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();

  // Ingest 2 group messages with @mention to generate rule-based interaction signal
  await engine.handleOneBotEvent({
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u2',
    message_id: 'm1',
    time: Math.floor((now - 10_000) / 1000),
    sender: { user_id: 'u2', card: '后端-小李' },
    message: [{ type: 'text', data: { text: '大家好' } }],
  });
  await engine.handleOneBotEvent({
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    message_id: 'm2',
    time: Math.floor((now - 5_000) / 1000),
    sender: { user_id: 'u1', card: '运维-老张' },
    message: [{ type: 'at', data: { qq: 'u2' } }, { type: 'text', data: { text: ' 看看日志' } }],
  });

  // Build 2-hop semantic graph: u1 --OWNS--> Redis --DEPENDS_ON--> OrderCache
  const epId = 'ep_soc_1';
  seedEpisode(db, { id: epId, scopeType: 'group', chatId: 'g1', participants: ['u1', 'u2'], startTs: now - 60_000, endTs: now - 30_000 });
  const nU1 = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'User', canonicalKey: 'u1', name: '运维-老张' }, now);
  const nRedis = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'Entity', canonicalKey: 'redis集群', name: '测试环境 Redis 集群' }, now);
  const nOrder = store.upsertGraphNode({ scopeType: 'group', chatId: 'g1', nodeType: 'Entity', canonicalKey: '订单缓存服务', name: '订单缓存服务' }, now);

  store.insertGraphEdge({
    scopeType: 'group', chatId: 'g1', sourceNodeId: nU1, relationType: 'OWNS', label: '负责维护',
    targetNodeId: nRedis, certainty: 'explicit', episodeId: epId, episodeEndTs: now - 30_000, evidenceDay: '2026-12-08', now,
  });
  store.insertGraphEdge({
    scopeType: 'group', chatId: 'g1', sourceNodeId: nOrder, relationType: 'DEPENDS_ON', label: '依赖',
    targetNodeId: nRedis, certainty: 'explicit', episodeId: epId, episodeEndTs: now - 30_000, evidenceDay: '2026-12-08', now,
  });

  // 2-hop from u1 reaches both edges + rule-based interaction with u2
  const byUser = await engine.inspectSocialContext(groupCtx(authority, 'g1', 'u1'));
  assert.equal(byUser.semanticRelations.length, 2);
  assert.equal(byUser.semanticRelations[0].from, '运维-老张(u1)');
  assert.equal(byUser.interactions.length, 1);
  assert.equal(byUser.interactions[0].userId, 'u2');
  assert.equal(byUser.interactions[0].signals.at, 1);
  assert.match(byUser.interactions[0].lastInteractionAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(byUser.note, /互动频次信号/);

  // 1-hop from entity "Redis"
  const byEntity = await engine.inspectSocialContext(groupCtx(authority, 'g1', 'u1'), { entity: 'Redis', maxHops: 1 });
  assert.equal(byEntity.semanticRelations.length, 2);
  assert.equal(byEntity.interactions.length, 0);

  // DM returns empty
  const inDm = await engine.inspectSocialContext(dmCtx(authority, 'u1'));
  assert.equal(inDm.semanticRelations.length, 0);
  assert.equal(inDm.interactions.length, 0);
}));

test('prepareTurnContext respects DM/Group & turn_profile/auto_recall modes and integrates with beginTrackedReply', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();

  // DM turn_profile returns empty
  const dmHint = await engine.prepareTurnContext(dmCtx(authority, 'u1'), { mode: 'turn_profile' });
  assert.deepEqual(dmHint, {
    profiles: [],
    memoryCandidates: [],
    sources: [],
    participantProfilesTruncated: false,
  });

  // Group setup: u1 & u2 profiles + domain_fact + inbound message m1
  seedSemantic(db, store, { scopeType: 'group_member', chatId: 'g1', subjectId: 'u1', category: 'user_profile', subCategory: 'identity', content: '后端老张', now });
  seedSemantic(db, store, { scopeType: 'group_member', chatId: 'g1', subjectId: 'u2', category: 'user_profile', subCategory: 'identity', content: '前端小李', now });
  const factId = seedSemantic(db, store, { scopeType: 'group', chatId: 'g1', subjectId: null, category: 'domain_fact', subCategory: null, content: '网关服务默认端口为 8080 且启用了限流插件', now });

  await engine.handleOneBotEvent({
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u2',
    message_id: 'gm1',
    time: Math.floor((now - 5_000) / 1000),
    sender: { user_id: 'u2', card: '前端小李' },
    message: [{ type: 'text', data: { text: '先看一下网关配置' } }],
  });
  await engine.handleOneBotEvent({
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    message_id: 'gm2',
    time: Math.floor((now - 1_000) / 1000),
    sender: { user_id: 'u1', card: '后端老张' },
    message: [{ type: 'at', data: { qq: 'u2' } }, { type: 'text', data: { text: ' 网关服务端口和限流插件是多少' } }],
  });

  const gCtx = groupCtx(authority, 'g1', 'u1');

  // Group turn_profile: returns u1 + u2 profiles, no memoryCandidates
  const grpHint = await engine.prepareTurnContext(gCtx, {
    mode: 'turn_profile',
    turn: {
      messageId: 'gm2',
      message: [{ type: 'at', data: { qq: 'u2' } }, { type: 'text', data: { text: ' 网关服务端口和限流插件是多少' } }],
    },
  });
  assert.equal(grpHint.profiles.length, 2);
  assert.equal(grpHint.memoryCandidates.length, 0);

  // Group auto_recall: returns profiles + domain_fact candidate
  const grpAuto = await engine.prepareTurnContext(gCtx, {
    mode: 'auto_recall',
    turn: {
      messageId: 'gm2',
      message: [{ type: 'at', data: { qq: 'u2' } }, { type: 'text', data: { text: ' 网关服务端口和限流插件是多少' } }],
    },
  });
  assert.equal(grpAuto.profiles.length, 2);
  assert.ok(grpAuto.memoryCandidates.some((c) => c.id === factId));

  // beginTrackedReply accepts new v23 sources and blocks after forget
  const tracker = engine.beginTrackedReply(gCtx, 'gm2');
  tracker.addSources(grpAuto.sources);
  await engine.admin.forgetMemoriesByKeyword(
    groupCtx(authority, 'g1', 'u1', 'group_admin'),
    { keyword: '限流插件' },
  );
  const confirmed = await tracker.confirm({
    messageType: 'group',
    chatId: 'g1',
    messageId: 'bot_reply_1',
    content: '默认端口 8080',
    timestamp: Date.now(),
  });
  assert.equal(confirmed.persisted, false);
}));

test('searchMemory fuses vector search via vector_entries and supports optional reranker with fail-closed fallback', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();
  const ownerCtx = authority.issue(BOT, {
    requesterId: 'u1',
    role: 'bot_owner',
    capabilities: ['read_memory', 'write_governance'],
    messageType: 'group',
    chatId: 'g1',
  });

  // Enable custom 256-dim local embedding provider
  await engine.updateConfig(ownerCtx, {
    retrieval: { annIndex: 'disabled' },
    embedding: {
      mode: 'custom_provider',
      fingerprint: 'test-256',
      dimensions: STUB_DIMENSIONS,
      destination: 'local',
      async embedBatch(texts) {
        return texts.map((t) => axisVector({ [t.includes('容器') ? 0 : 1]: 1 }));
      },
    },
  });

  // Seed 2 items whose lexical text doesn't contain "容器", only vector matches
  seedEpisode(db, {
    id: 'ep_vec_1',
    scopeType: 'group',
    chatId: 'g1',
    topic: '部署排查',
    summary: '服务重启后恢复正常',
    vector: axisVector({ 0: 120 }),
    startTs: now - 20_000,
    endTs: now - 10_000,
  });
  const semVecId = seedSemantic(db, store, {
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '线上实例默认内存配额为 4GB',
    vector: axisVector({ 0: 90, 1: 60 }),
    now,
  });

  const gCtx = groupCtx(authority, 'g1', 'u1');
  const vecOnly = await engine.searchMemory(gCtx, { keywords: ['容器'], limit: 5 });
  assert.equal(vecOnly.items.length, 2);
  assert.equal(vecOnly.items[0].id, 'ep_vec_1');
  assert.equal(vecOnly.items[1].id, semVecId);

  // Active reranker promotes semVecId to top
  await engine.updateConfig(ownerCtx, {
    reranker: {
      destination: 'local',
      async rerank({ candidates }) {
        return candidates.map((c) => ({
          id: c.id,
          score: c.id === `semantic:${semVecId}` ? 0.99 : 0.1,
        }));
      },
    },
  });
  const reranked = await engine.searchMemory(gCtx, { keywords: ['容器'], limit: 5 });
  assert.equal(reranked.items[0].id, semVecId);

  // Failing reranker degrades gracefully to Stage-1 RRF order
  await engine.updateConfig(ownerCtx, {
    reranker: {
      destination: 'local',
      async rerank() {
        throw new Error('reranker down');
      },
    },
  });
  const degraded = await engine.searchMemory(gCtx, { keywords: ['容器'], limit: 5 });
  assert.equal(degraded.items[0].id, 'ep_vec_1');
}));

test('auto_recall keeps a strongly matched current question above unrelated small talk from the 2h window', withEngine(async (_t, { db, engine, authority }) => {
  const now = Date.now();
  const daysAgo = (days) => now - days * 86_400_000;
  await stubEmbedding(engine, authority);

  // Historical episodes: two small-talk ones that the window queries will match,
  // and one talking about the current question's dish.
  seedEpisode(db, {
    id: 'ep_greet_morning', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(2), endTs: daysAgo(2) + 60_000, topic: '早晨问候',
    summary: '阿明 发来哈喽打招呼，我回应哈喽呀，并问他今天想聊点啥。',
  });
  seedEpisode(db, {
    id: 'ep_greet_night', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(1), endTs: daysAgo(1) + 60_000, topic: '深夜私聊寒暄',
    summary: '阿明 又发哈喽打招呼，我问他这么晚怎么还不睡，他说才二十二点。',
  });
  seedEpisode(db, {
    id: 'ep_lianbai_dish', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(4), endTs: daysAgo(4) + 60_000, topic: '阿明 分享做炝炒莲白',
    summary: '阿明 说他刚做了炝炒莲白，用干辣椒和花椒爆香，又辣又下饭，能多吃两碗白饭。',
    vector: dishAxis,
  });

  // Window inside the 2h budget: greeting small talk only.
  await postDm(engine, now, 'dm_hello', '哈喽', 9);
  await engine.recordBotReply({
    messageType: 'private', chatId: 'u1', messageId: 'dm_hello_reply',
    content: '哈喽～这么晚还没睡呀', timestamp: now - 8.5 * 60_000,
  });
  await postDm(engine, now, 'dm_late', '不是才 22点吗', 7);
  await postDm(engine, now, 'dm_current', '炝炒莲白吗？', 0);

  const result = await engine.prepareTurnContext(dmCtx(authority, 'u1'), {
    mode: 'auto_recall',
    turn: { messageId: 'dm_current', message: [{ type: 'text', data: { text: '炝炒莲白吗？' } }] },
  });

  const ids = result.memoryCandidates.map((item) => item.id);
  assert.ok(ids.includes('ep_lianbai_dish'), `expected the dish episode, got ${ids.join(',')}`);
  assert.ok(!ids.includes('ep_greet_morning'), `small talk leaked into candidates: ${ids.join(',')}`);
  assert.ok(!ids.includes('ep_greet_night'), `small talk leaked into candidates: ${ids.join(',')}`);
}));

test('auto_recall drops a window dominated by one topic when the question matches another memory', withEngine(async (_t, { db, engine, authority }) => {
  const now = Date.now();
  const daysAgo = (days) => now - days * 86_400_000;
  await stubEmbedding(engine, authority);

  // The window keeps repeating /今日猪猪, which the pig episode matches three times over,
  // while the contract question only matches through the current sentence.
  seedEpisode(db, {
    id: 'ep_pig_daily', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(1), endTs: daysAgo(1) + 60_000, topic: '/今日猪猪 打卡',
    summary: '阿明 连着三天发 /今日猪猪 签到，说今日猪猪表情包又上新了。',
  });
  seedEpisode(db, {
    id: 'ep_factory_contract', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(6), endTs: daysAgo(6) + 60_000, topic: '工厂合同尾款',
    summary: '阿明 和工厂的合同还差尾款没结，对方说月底前打款，他打算再催一次。',
    vector: contractAxis,
  });

  await postDm(engine, now, 'dm_pig_1', '/今日猪猪', 12);
  await postDm(engine, now, 'dm_pig_2', '今日猪猪打卡', 11);
  await postDm(engine, now, 'dm_pig_3', '/今日猪猪 今天也来了', 10);
  await postDm(engine, now, 'dm_contract_q', '小红那个工厂合同最后咋样了', 0);

  const result = await engine.prepareTurnContext(dmCtx(authority, 'u1'), {
    mode: 'auto_recall',
    turn: {
      messageId: 'dm_contract_q',
      message: [{ type: 'text', data: { text: '小红那个工厂合同最后咋样了' } }],
    },
  });

  const ids = result.memoryCandidates.map((item) => item.id);
  assert.ok(ids.includes('ep_factory_contract'), `expected the contract episode, got ${ids.join(',')}`);
  assert.ok(!ids.includes('ep_pig_daily'), `window topic crowded out the question: ${ids.join(',')}`);
}));

async function referentialFollowUp({ db, engine, authority, now, messageId, text }) {
  const daysAgo = (days) => now - days * 86_400_000;
  await stubEmbedding(engine, authority);
  seedEpisode(db, {
    id: 'ep_lianbai_dish', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(4), endTs: daysAgo(4) + 60_000, topic: '阿明 分享做炝炒莲白',
    summary: '阿明 说他刚做了炝炒莲白，用干辣椒和花椒爆香，又辣又下饭。',
    vector: dishAxis,
  });
  seedEpisode(db, {
    id: 'ep_greet_morning', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(2), endTs: daysAgo(2) + 60_000, topic: '早晨问候',
    summary: '阿明 发来哈喽打招呼，我回应哈喽呀。',
  });
  await engine.recordBotReply({
    messageType: 'private', chatId: 'u1', messageId: `${messageId}_reply`,
    content: '刚才说的炝炒莲白，加点干辣椒和花椒爆香，又辣又下饭',
    timestamp: now - 3 * 60_000,
  });
  await postDm(engine, now, messageId, text, 0);
  const result = await engine.prepareTurnContext(dmCtx(authority, 'u1'), {
    mode: 'auto_recall',
    turn: { messageId, message: [{ type: 'text', data: { text } }] },
  });
  return result.memoryCandidates.map((item) => item.id);
}

test('auto_recall still falls back to window context when the question refers back', withEngine(async (_t, { db, engine, authority }) => {
  const ids = await referentialFollowUp({
    db, engine, authority, now: Date.now(),
    messageId: 'dm_followup', text: '按你说的那样做就行吗？',
  });
  assert.ok(ids.includes('ep_lianbai_dish'), `referential question lost window context, got ${ids.join(',')}`);
}));

test('auto_recall keeps window context for English follow-ups that point back', withEngine(async (_t, { db, engine, authority }) => {
  const ids = await referentialFollowUp({
    db, engine, authority, now: Date.now(),
    messageId: 'dm_followup_en', text: 'what about the one you mentioned?',
  });
  assert.ok(ids.includes('ep_lianbai_dish'), `referential English question lost window context, got ${ids.join(',')}`);
}));

test('auto_recall ranks an anchor-only memory above one that also rides the window', withEngine(async (_t, { db, engine, authority }) => {
  const now = Date.now();
  const daysAgo = (days) => now - days * 86_400_000;
  await stubEmbedding(engine, authority);

  // ep_anchor_only is what the question is about (cosine 1.0 with the anchor query).
  // ep_window_rider is only a weak match (0.707) but the window repeats its topic three times,
  // so accumulation alone would let it outrank the real answer.
  seedEpisode(db, {
    id: 'ep_anchor_only', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(4), endTs: daysAgo(4) + 60_000, topic: '阿明 分享做炝炒莲白',
    summary: '阿明 说他刚做了炝炒莲白，用干辣椒和花椒爆香，又辣又下饭。',
    vector: dishAxis,
  });
  seedEpisode(db, {
    id: 'ep_window_rider', scopeType: 'dm', chatId: 'u1', participants: ['u1'],
    startTs: daysAgo(1), endTs: daysAgo(1) + 60_000, topic: '今日猪猪打卡',
    summary: '阿明 连着几天在群里发今日猪猪签到，说今日猪猪表情包又上新了。',
    vector: axisVector({ 0: 90, 2: 90 }),
  });

  await postDm(engine, now, 'dm_pig_1', '今日猪猪', 12);
  await postDm(engine, now, 'dm_pig_2', '今日猪猪打卡', 11);
  await postDm(engine, now, 'dm_pig_3', '今日猪猪 今天也来了', 10);
  await postDm(engine, now, 'dm_dish_q', '炝炒莲白吗？', 0);

  const result = await engine.prepareTurnContext(dmCtx(authority, 'u1'), {
    mode: 'auto_recall',
    turn: { messageId: 'dm_dish_q', message: [{ type: 'text', data: { text: '炝炒莲白吗？' } }] },
  });

  const ids = result.memoryCandidates.map((item) => item.id);
  assert.equal(ids[0], 'ep_anchor_only', `window rider outranked the answer: ${ids.join(',')}`);
}));
