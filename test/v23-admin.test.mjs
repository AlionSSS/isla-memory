import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority, AccessDeniedError } from '../dist/common/access.js';
import { segmentForIndex } from '../dist/common/text.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';

const BOT = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };

function withEngine(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-admin-'));
    const db = openMemoryDb(dir, 'NORMAL');
    const authority = new AccessAuthority();
    let config = mergeConfig({}, {});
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
      await fn(t, { db, engine, authority });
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

test('manual user_profile CRUD enforces private owner access, edited_at lock, and group isolation', withEngine(async (_t, { db, engine, authority }) => {
  const u1Dm = dmCtx(authority, 'u1');
  const u2Dm = dmCtx(authority, 'u2');
  const u1Grp = groupCtx(authority, 'g1', 'u1');

  // Group cannot write personal profile
  await assert.rejects(() => engine.admin.addManualProfile(u1Grp, {
    subCategory: 'identity',
    content: '后端工程师',
  }), AccessDeniedError);

  // Add DM profile + group_member profile in DM
  const dmItem = await engine.admin.addManualProfile(u1Dm, {
    subCategory: 'preference',
    content: '喜欢用 Rust 写 CLI',
  });
  assert.equal(dmItem.origin, 'manual');
  assert.equal(dmItem.scopeType, 'dm');
  assert.ok(dmItem.editedAt !== null);

  const grpItem = await engine.admin.addManualProfile(u1Dm, {
    subCategory: 'identity',
    content: '测试群运维负责人',
    groupId: 'g1',
  });
  assert.equal(grpItem.scopeType, 'group_member');
  assert.equal(grpItem.chatId, 'g1');

  // Verify vector_entries created automatically
  const vecActive = db.prepare("SELECT active FROM vector_entries WHERE target_type = 'semantic' AND target_id = ?").pluck().get(dmItem.id);
  assert.equal(vecActive, 1);

  // listMyProfiles in DM sees both; in g1 sees only g1 entry (no DM leak)
  const dmList = await engine.admin.listMyProfiles(u1Dm);
  assert.equal(dmList.items.length, 2);
  const grpList = await engine.admin.listMyProfiles(u1Grp);
  assert.equal(grpList.items.length, 1);
  assert.equal(grpList.items[0].id, grpItem.id);

  // u2 cannot update or remove u1's profile
  assert.deepEqual(await engine.admin.updateManualProfile(u2Dm, dmItem.id, '篡改内容'), { updated: false });
  assert.deepEqual(await engine.admin.removeProfile(u2Dm, dmItem.id), { removed: false });

  // u1 updates profile -> edited_at stays set, auto supersede is blocked by edited_at lock
  const upd = await engine.admin.updateManualProfile(u1Dm, dmItem.id, '喜欢用 Rust 和 TypeScript');
  assert.deepEqual(upd, { updated: true });
  const store = createMemoryStore(db);
  const blocked = store.supersedeSemantic(dmItem.id, {
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'preference',
    content: '自动覆盖尝试',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now: Date.now(),
  });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.reason, 'locked');

  // Remove profile soft-deletes & deactivates vector_entries
  const rem = await engine.admin.removeProfile(u1Dm, dmItem.id);
  assert.deepEqual(rem, { removed: true });
  const vecAfter = db.prepare("SELECT active FROM vector_entries WHERE target_type = 'semantic' AND target_id = ?").pluck().get(dmItem.id);
  assert.equal(vecAfter, 0);
}));

test('policy auth admin commands manage member_dm_sync, scope_grants, and semantic_exclusions', withEngine(async (_t, { engine, authority }) => {
  const u1Dm = dmCtx(authority, 'u1');
  const u1Grp = groupCtx(authority, 'g1', 'u1');

  // Group rejected for policy mutations
  await assert.rejects(() => engine.admin.setGroupDmSync(u1Grp, { groupId: '*', enabled: false }), AccessDeniedError);

  // member_dm_sync default true -> set global false + g1 true override
  const initial = await engine.admin.listGroupDmSync(u1Dm);
  assert.equal(initial.defaultEnabled, true);
  assert.deepEqual(initial.overrides, []);

  await engine.admin.setGroupDmSync(u1Dm, { groupId: '*', enabled: false });
  await engine.admin.setGroupDmSync(u1Dm, { groupId: 'g1', enabled: true });
  const syncState = await engine.admin.listGroupDmSync(u1Dm);
  assert.equal(syncState.defaultEnabled, false);
  assert.equal(syncState.overrides.length, 1);
  assert.equal(syncState.overrides[0].groupId, 'g1');
  assert.equal(syncState.overrides[0].enabled, true);

  // scope_grants CRUD
  const grant = await engine.admin.addScopeGrant(u1Dm, {
    sourceScopeType: 'dm',
    subCategory: 'preference',
    targetGroupId: 'g1',
  });
  assert.equal(grant.ownerUserId, 'u1');
  const grants = await engine.admin.listScopeGrants(u1Dm);
  assert.equal(grants.length, 1);
  assert.equal(grants[0].id, grant.id);

  const revoked = await engine.admin.removeScopeGrant(u1Dm, grant.id);
  assert.deepEqual(revoked, { removed: true });
  assert.equal((await engine.admin.listScopeGrants(u1Dm)).length, 0);

  // semantic_exclusions CRUD
  const item = await engine.admin.addManualProfile(u1Dm, { subCategory: 'preference', content: '早睡早起' });
  assert.deepEqual(await engine.admin.excludeSemantic(u1Dm, { semanticId: item.id, targetGroupId: 'g1' }), { updated: true });
  const listed = await engine.admin.listMyProfiles(u1Dm);
  assert.deepEqual(listed.items[0].exclusions, ['g1']);
  assert.deepEqual(await engine.admin.removeSemanticExclusion(u1Dm, { semanticId: item.id, targetGroupId: 'g1' }), { removed: true });
  assert.deepEqual((await engine.admin.listMyProfiles(u1Dm)).items[0].exclusions, []);
}));

test('inspectMemorySource enforces strict two-level provenance and getExtractionHealth reports v23 backlog', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  const now = Date.now();

  // Persist raw message m1 in group g1
  await engine.handleOneBotEvent({
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: 'g1',
    user_id: 'u1',
    message_id: 'm1',
    time: Math.floor((now - 5_000) / 1000),
    sender: { user_id: 'u1', card: '老张' },
    message: [{ type: 'text', data: { text: '测试环境 Redis 内存改到 4G 了' } }],
  });

  // Seed episode linked to raw m1
  const epId = 'ep_prov_1';
  db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end,
      start_ts, end_ts, topic, summary, summary_segmented,
      outcome, salience_score, semantic_processed, created_at, deleted
    ) VALUES (?, 'group', 'g1', '2026-12-08', '2026-12-08', ?, ?, 'Redis 扩容', '老张把测试环境 Redis 内存调整到了 4G。', ?, 'resolved', 4, 0, ?, 0)
  `).run(epId, now - 5_000, now - 4_000, segmentForIndex('Redis 扩容 老张把测试环境 Redis 内存调整到了 4G'), now);
  db.prepare("INSERT INTO episode_sources(episode_id, scope, chat_id, message_id) VALUES (?, 'group', 'g1', 'm1')").run(epId);
  db.prepare("INSERT INTO episode_participants(episode_id, user_id) VALUES (?, 'u1')").run(epId);

  // Seed semantic memory linked to ep_prov_1 (plus one tentative for health check)
  const { id: semId } = store.insertSemantic({
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '测试环境 Redis 内存上限为 4GB',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: epId, evidenceDay: '2026-12-08', endTs: now - 4_000 }],
    now,
  });
  store.insertSemantic({
    scopeType: 'group',
    chatId: 'g1',
    subjectId: null,
    category: 'domain_fact',
    subCategory: null,
    content: '待观察的推断事实',
    certainty: 'inferred',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: epId, evidenceDay: '2026-12-08', endTs: now - 4_000 }],
    now,
  });

  const g1Ctx = groupCtx(authority, 'g1', 'u1', 'group_admin');
  const g2Ctx = groupCtx(authority, 'g2', 'u2', 'group_admin');

  // Inspect episode -> returns episode + raw message m1
  const epInspect = await engine.admin.inspectMemorySource(g1Ctx, epId);
  assert.equal(epInspect?.kind, 'episode');
  assert.equal(epInspect.rawMessages.length, 1);
  assert.equal(epInspect.rawMessages[0].messageId, 'm1');

  // Inspect semantic -> returns supporting episode, and optional rawMessages when includeRaw=true
  const semInspect = await engine.admin.inspectMemorySource(g1Ctx, semId);
  assert.equal(semInspect?.kind, 'semantic');
  assert.equal(semInspect.supportingEpisodes.length, 1);
  assert.equal(semInspect.supportingEpisodes[0].id, epId);
  assert.equal(semInspect.rawMessages, undefined);

  const semInspectRaw = await engine.admin.inspectMemorySource(g1Ctx, semId, { includeRaw: true });
  assert.equal(semInspectRaw?.kind, 'semantic');
  assert.equal(semInspectRaw.rawMessages?.length, 1);
  assert.equal(semInspectRaw.rawMessages[0].messageId, 'm1');

  // Cross-group cannot inspect g1's episode or semantic
  assert.equal(await engine.admin.inspectMemorySource(g2Ctx, epId), null);
  assert.equal(await engine.admin.inspectMemorySource(g2Ctx, semId), null);

  // Extraction health reports pendingRows, pendingEpisodes, tentativeSemantics
  const health = await engine.admin.getExtractionHealth(g1Ctx);
  assert.equal(health.pendingRows, 1);
  assert.equal(health.pendingEpisodes, 1);
  assert.equal(health.tentativeSemantics, 1);
}));
