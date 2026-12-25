import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openMemoryDb } from '../dist/storage/db.js';
import { normalizeEvent, renderNotice } from '../dist/protocol/onebot.js';
import { createReplyLookup, renderCompactJsonl } from '../dist/protocol/jsonl.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-v23-proto-'));
}

test('normalizeEvent parses sender_role, reply_to_id and 5 high-value group notices', () => {
  const msg = normalizeEvent({
    self_id: '9999',
    post_type: 'message',
    message_type: 'group',
    group_id: '88888',
    user_id: '1001',
    message_id: '1028',
    time: 1733639530,
    sender: { card: '运维-老张', nickname: '老张', role: 'admin' },
    message: [
      { type: 'reply', data: { id: '1020' } },
      { type: 'text', data: { text: '刚重启了容器' } },
    ],
  }, '9999', false);
  assert.equal(msg?.kind, 'message');
  assert.equal(msg.senderRole, 'admin');
  assert.equal(msg.replyToId, '1020');

  // DM ignores sender role
  const dm = normalizeEvent({
    self_id: '9999',
    post_type: 'message',
    message_type: 'private',
    user_id: '1001',
    message_id: '2001',
    time: 1733639530,
    sender: { nickname: '老张', role: 'admin' },
    message: '[CQ:reply,id=1999]好的',
  }, '9999', false);
  assert.equal(dm?.kind, 'message');
  assert.equal(dm.senderRole, null);
  assert.equal(dm.replyToId, '1999');

  // 5 supported notices
  const members = new Map([['1001', '运维-老张'], ['1003', '小王']]);
  const lookup = (uid) => members.get(uid);

  const ban = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban',
    group_id: '88888', user_id: '1003', operator_id: '1001', duration: 600, time: 1733639700,
  }, '9999', false);
  assert.equal(ban?.kind, 'notice');
  assert.equal(ban.noticeEvent, 'group_ban');
  assert.match(renderNotice(ban, lookup), /运维-老张\(1001\).*小王\(1003\).*10 分钟/);

  const inc = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'group_increase', sub_type: 'invite',
    group_id: '88888', user_id: '1003', operator_id: '1001', time: 1733639701,
  }, '9999', false);
  assert.equal(inc?.kind, 'notice');
  assert.match(renderNotice(inc, lookup), /邀请.*加入群聊/);

  const dec = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'group_decrease', sub_type: 'kick',
    group_id: '88888', user_id: '1003', operator_id: '1001', time: 1733639702,
  }, '9999', false);
  assert.equal(dec?.kind, 'notice');
  assert.match(renderNotice(dec, lookup), /移出群聊/);

  const adm = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'group_admin', sub_type: 'set',
    group_id: '88888', user_id: '1003', time: 1733639703,
  }, '9999', false);
  assert.equal(adm?.kind, 'notice');
  assert.match(renderNotice(adm, lookup), /设为群管理员/);

  const ess = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'essence', sub_type: 'add',
    group_id: '88888', sender_id: '1003', operator_id: '1001', message_id: '1020', time: 1733639704,
  }, '9999', false);
  assert.equal(ess?.kind, 'notice');
  assert.match(renderNotice(ess, lookup), /群精华/);

  // Group poke & private poke (SnowLuma friend_poke uses peerUin in user_id and actor in sender_id)
  const groupPoke = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    group_id: '88888', user_id: '1001', target_id: '1003', time: 1733639705,
  }, '9999', false);
  assert.equal(groupPoke?.kind, 'notice');
  assert.equal(groupPoke.scope, 'group');
  assert.equal(groupPoke.chatId, '88888');
  assert.equal(groupPoke.userId, '1001');
  assert.equal(groupPoke.targetId, '1003');
  assert.equal(groupPoke.isSelf, false);
  assert.equal(groupPoke.noticeEvent, 'poke');
  assert.equal(renderNotice(groupPoke, lookup), '运维-老张(1001) 戳了戳 小王(1003)');

  const dmPoke = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    user_id: '1001', sender_id: '1001', target_id: '9999', time: 1733639706,
  }, '9999', false);
  assert.equal(dmPoke?.kind, 'notice');
  assert.equal(dmPoke.scope, 'private');
  assert.equal(dmPoke.chatId, '1001');
  assert.equal(dmPoke.userId, '1001');
  assert.equal(dmPoke.targetId, '9999');
  assert.equal(dmPoke.isSelf, false);
  assert.equal(renderNotice(dmPoke, lookup, { selfId: '9999', selfName: 'Isla' }), '运维-老张(1001) 戳了戳 Isla(9999)');

  const dmSelfPokeEcho = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
    user_id: '1001', sender_id: '9999', target_id: '1001', time: 1733639707,
  }, '9999', false);
  assert.equal(dmSelfPokeEcho?.kind, 'notice');
  assert.equal(dmSelfPokeEcho.scope, 'private');
  assert.equal(dmSelfPokeEcho.chatId, '1001');
  assert.equal(dmSelfPokeEcho.userId, '9999');
  assert.equal(dmSelfPokeEcho.targetId, '1001');
  assert.equal(dmSelfPokeEcho.isSelf, true);
  assert.equal(renderNotice(dmSelfPokeEcho, lookup, { selfId: '9999', selfName: 'Isla' }), 'Isla(9999) 戳了戳 运维-老张(1001)');

  // Unsupported notice ignored
  const upload = normalizeEvent({
    self_id: '9999', post_type: 'notice', notice_type: 'group_upload',
    group_id: '88888', user_id: '1001', time: 1733639708,
  }, '9999', false);
  assert.equal(upload, undefined);
});

test('renderCompactJsonl formats time, omits defaults, and prevents recalled reply text leaks', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    // Out-of-batch normal message (980) and recalled message (981)
    db.prepare(`
      INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled)
      VALUES
        ('980', 'group', '88888', '1003', '小王', '昨天压测的时候内存飙到 3.8G', 0, 1796600000000, 0),
        ('981', 'group', '88888', '1003', '小王', '这条已经被撤回的敏感密码是 SECRET123', 0, 1796600100000, 1)
    `).run();

    const tsBase = Date.parse('2026-12-08T14:20:05+08:00');
    const jsonl = renderCompactJsonl([
      {
        rowid: 10, messageId: '1020', scope: 'group', chatId: '88888', userId: '1002',
        displayName: '后端-小李', content: '测试环境Redis连不上了', isSelf: false,
        timestamp: tsBase, senderRole: 'member', isContext: true,
      },
      {
        rowid: 11, messageId: '1028', scope: 'group', chatId: '88888', userId: '1001',
        displayName: '运维-老张', content: '[reply:1020 @后端-小李] 刚重启了容器', isSelf: false,
        timestamp: tsBase + 60_000, senderRole: 'admin', replyToId: '1020',
      },
      {
        rowid: 12, messageId: '1029', scope: 'group', chatId: '88888', userId: '9999',
        displayName: 'Isla', content: '收到 [image]', isSelf: true,
        timestamp: tsBase + 120_000,
      },
      {
        rowid: 13, messageId: '1035', scope: 'group', chatId: '88888', userId: '1001',
        displayName: '运维-老张', content: '[reply:980] 看来配额小了', isSelf: false,
        timestamp: tsBase + 180_000, senderRole: 'admin', replyToId: '980',
      },
      {
        rowid: 14, messageId: '1036', scope: 'group', chatId: '88888', userId: '1001',
        displayName: '运维-老张', content: '[reply:981] 看到了', isSelf: false,
        timestamp: tsBase + 190_000, replyToId: '981',
      },
      {
        rowid: 15, messageId: 'n_1733639700', scope: 'group', chatId: '88888', userId: '1003',
        displayName: '小王', content: '运维-老张(1001) 将 小王(1003) 禁言 10 分钟', isSelf: false,
        timestamp: tsBase + 200_000, eventType: 'notice', noticeEvent: 'group_ban',
      },
    ], {
      timeZone: 'Asia/Shanghai',
      imageCounts: new Map([[12, 1]]),
      lookupReply: createReplyLookup(db),
    });

    const records = jsonl.split('\n').map((line) => JSON.parse(line));
    assert.equal(records.length, 6);

    // 1. Context row: time uses formatInstant, role='member' omitted, ctx=true
    assert.equal(records[0].time, '2026-12-08T14:20:05+08:00 Tuesday');
    assert.equal(records[0].ctx, true);
    assert.equal('role' in records[0], false);
    assert.equal('self' in records[0], false);

    // 2. In-batch reply: omits reply.text, strips leading [reply:...] from text, includes role='admin'
    assert.equal(records[1].role, 'admin');
    assert.deepEqual(records[1].reply, { id: '1020', uid: '1002' });
    assert.equal(records[1].text, '刚重启了容器');

    // 3. Self message with image count
    assert.equal(records[2].self, true);
    assert.equal(records[2].imgs, 1);

    // 4. Cross-batch live reply: includes reply.text
    assert.deepEqual(records[3].reply, {
      id: '980',
      uid: '1003',
      text: '昨天压测的时候内存飙到 3.8G',
    });
    assert.equal(records[3].text, '看来配额小了');

    // 5. Cross-batch RECALLED reply: MUST NOT leak recalled content
    assert.deepEqual(records[4].reply, { id: '981' });
    assert.equal(jsonl.includes('SECRET123'), false);

    // 6. Notice record
    assert.equal(records[5].type, 'notice');
    assert.equal(records[5].event, 'group_ban');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
