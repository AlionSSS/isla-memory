import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';

const BOT = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };
const NOW = Date.UTC(2026, 11, 12, 10, 0);

function withEngine(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v25-profile-scope-'));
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

function dmCtx(authority, userId) {
  return authority.issue(BOT, {
    requesterId: userId,
    role: 'user',
    capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
    messageType: 'private',
    chatId: userId,
  });
}

function groupCtx(authority, groupId, userId) {
  return authority.issue(BOT, {
    requesterId: userId,
    role: 'user',
    capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
    messageType: 'group',
    chatId: groupId,
  });
}

function seedProfile(store, { scopeType, chatId, subCategory, content, subjectId = 'u1', now = NOW }) {
  return store.insertSemantic({
    scopeType,
    chatId,
    subjectId,
    category: 'user_profile',
    subCategory,
    content,
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [],
    now,
    origin: 'auto',
  }).id;
}

function groupMessage({ groupId, messageId, groupName, time }) {
  return {
    platform: 'onebot',
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    ...(groupName === undefined ? {} : { group_name: groupName }),
    user_id: 'u1',
    message_id: messageId,
    time,
    sender: { user_id: 'u1' },
    message: [{ type: 'text', data: { text: 'hi' } }],
  };
}

test('DM profile reads default to the private scene and reach one group only when asked', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  db.prepare("INSERT INTO chat_members(scope, chat_id, user_id, display_name, updated_at) VALUES ('private', 'u1', 'u1', '老张', ?)").run(NOW);
  seedProfile(store, { scopeType: 'dm', chatId: 'u1', subCategory: 'identity', content: 'GitHub 账号是 laozhang-ops' });
  const g1Item = seedProfile(store, { scopeType: 'group_member', chatId: 'g1', subCategory: 'identity', content: '后端群 Redis 运维负责人' });
  seedProfile(store, { scopeType: 'group_member', chatId: 'g2', subCategory: 'preference', content: '喜欢深夜改代码' });

  const ctx = dmCtx(authority, 'u1');
  const current = await engine.getUserProfile(ctx);
  assert.equal(current.profiles.length, 1);
  assert.equal(current.profiles[0].name, '老张');
  assert.equal(current.profiles[0].identity.length, 1);
  assert.equal(current.profiles[0].identity[0].source, undefined); // one scope: scope is already the query
  assert.equal(current.profiles[0].preferences.length, 0);
  assert.deepEqual(current.groupScopes.map((scope) => scope.groupId), ['g1', 'g2']);

  const all = await engine.getUserProfile(ctx, { scopes: 'all' });
  assert.equal(all.profiles[0].identity.length, 2);
  assert.equal(all.profiles[0].preferences.length, 1);
  // Multi-scope reads must keep provenance so dm and group items stay distinguishable.
  assert.deepEqual(
    [...new Set([...all.profiles[0].identity, ...all.profiles[0].preferences].map((item) => item.source))].sort(),
    ['dm', 'group:g1(synced)', 'group:g2(synced)'],
  );

  const one = await engine.getUserProfile(ctx, { scopes: { groupId: 'g2' } });
  assert.equal(one.profiles[0].identity.length, 0);
  assert.equal(one.profiles[0].preferences.length, 1);
  assert.equal(one.profiles[0].preferences[0].source, undefined);

  // A DM exclusion still wins over an explicit group scope, and drops the scope listing.
  await engine.admin.excludeSemantic(ctx, { semanticId: g1Item, targetGroupId: 'dm' });
  const afterExclusion = await engine.getUserProfile(ctx, { scopes: { groupId: 'g1' } });
  assert.equal(afterExclusion.profiles[0].identity.length, 0);
  assert.deepEqual(afterExclusion.groupScopes.map((scope) => scope.groupId), ['g2']);

  // A disabled Group->DM switch also wins.
  await engine.admin.setGroupDmSync(ctx, { groupId: 'g2', enabled: false });
  const afterSyncOff = await engine.getUserProfile(ctx, { scopes: { groupId: 'g2' } });
  assert.equal(afterSyncOff.profiles[0].preferences.length, 0);
  assert.deepEqual(afterSyncOff.groupScopes, []);
}));

test('group chats cannot select profile scopes', withEngine(async (_t, { engine, authority, db }) => {
  const store = createMemoryStore(db);
  seedProfile(store, { scopeType: 'group_member', chatId: 'g1', subCategory: 'identity', content: '本群运维' });
  const ctx = groupCtx(authority, 'g1', 'u1');

  for (const scopes of ['all', { groupId: 'g2' }, 'current']) {
    await assert.rejects(
      () => engine.getUserProfile(ctx, { userIds: ['u1'], scopes }),
      /only selectable in private chats/,
    );
  }

  const visible = await engine.getUserProfile(ctx, { userIds: ['u1'] });
  assert.equal(visible.profiles[0].identity.length, 1);
  assert.equal(visible.groupScopes, undefined);
}));

test('group scopes list synced groups only, ordered by item count, and carry captured titles', withEngine(async (_t, { db, engine, authority }) => {
  const store = createMemoryStore(db);
  seedProfile(store, { scopeType: 'group_member', chatId: 'g1', subCategory: 'identity', content: 'A' });
  seedProfile(store, { scopeType: 'group_member', chatId: 'g1', subCategory: 'preference', content: 'B' });
  seedProfile(store, { scopeType: 'group_member', chatId: 'g2', subCategory: 'personal_fact', content: 'C' });
  seedProfile(store, { scopeType: 'group_member', chatId: 'g3', subCategory: 'identity', content: 'D' });
  db.prepare("INSERT INTO chat_titles(group_id, title, updated_at) VALUES ('g1', '摸鱼研究所', ?)").run(NOW);
  await engine.admin.setGroupDmSync(dmCtx(authority, 'u1'), { groupId: 'g3', enabled: false });

  const { groupScopes } = await engine.getUserProfile(dmCtx(authority, 'u1'));
  assert.deepEqual(groupScopes, [
    { groupId: 'g1', name: '摸鱼研究所', itemCount: 2, lastSupportedAt: NOW },
    { groupId: 'g2', name: null, itemCount: 1, lastSupportedAt: NOW },
  ]);
}));

test('inbound group events record the group title from group_name', withEngine(async (_t, { db, engine }) => {
  await engine.handleOneBotEvent(groupMessage({ groupId: 'g7', messageId: 'm1', groupName: ' 摸鱼研究所 ', time: Math.floor(NOW / 1000) }));
  assert.equal(db.prepare('SELECT title FROM chat_titles WHERE group_id = ?').pluck().get('g7'), '摸鱼研究所');

  await engine.handleOneBotEvent(groupMessage({ groupId: 'g7', messageId: 'm2', groupName: '摸鱼研究所（改名）', time: Math.floor(NOW / 1000) + 60 }));
  assert.equal(db.prepare('SELECT title FROM chat_titles WHERE group_id = ?').pluck().get('g7'), '摸鱼研究所（改名）');

  // Gateways that omit the name must not erase a captured title.
  await engine.handleOneBotEvent(groupMessage({ groupId: 'g7', messageId: 'm3', time: Math.floor(NOW / 1000) + 120 }));
  assert.equal(db.prepare('SELECT title FROM chat_titles WHERE group_id = ?').pluck().get('g7'), '摸鱼研究所（改名）');
}));
