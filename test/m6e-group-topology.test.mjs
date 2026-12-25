import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { AccessDeniedError } from '../dist/common/access.js';
import { BotRegistry } from '../dist/engine/registry.js';
import { ensureRobot, openTestEngine } from './support/robots.mjs';

const BOT_ID = 'onebot_42';
const bot = { platform: 'onebot', accountId: '42' };
const group = '10';
const otherGroup = '11';
const privateGroupDeny = '12';
const at = qq => ({ type: 'at', data: { qq } });
const textSeg = text => ({ type: 'text', data: { text } });

const sender = {
  A: ['1', '星河'],
  B: ['2', '白塔'],
  C: ['3', '长桥'],
  D: ['4', '风铃'],
  E: ['5', '云杉'],
  F: ['6', '青屿'],
  G: ['7', '晨露'],
};

async function open(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-topo-'));
  const registry = new BotRegistry();
  t.after(async () => {
    await registry.shutdownAll();
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-topo-[a-z0-9]{6}$/i);
    rmSync(resolved, { recursive: true });
  });
  await registry.init(root, {});
  const engine = await openTestEngine(registry, bot);
  const context = (who = 'A', chatId = group, messageType = 'group', role = 'group_admin',
    capabilities = ['read_memory', 'read_raw_episode', 'write_governance']) =>
    registry.createAccessContext(bot, {
      requesterId: sender[who][0],
      chatId,
      messageType,
      role,
      capabilities,
    });
  const sendMessage = (message_id, who, message, timeMs, group_id = group) => {
    const [user_id, card] = sender[who];
    return engine.handleOneBotEvent({
      post_type: 'message',
      platform: bot.platform,
      self_id: bot.accountId,
      group_id,
      message_type: 'group',
      user_id,
      sender: { card },
      message_id,
      time: timeMs,
      message,
    });
  };
  const sendAt = (message_id, fromWho, toWhos, timeMs, group_id = group) => {
    const msg = Array.isArray(toWhos) ? toWhos.map(w => at(sender[w][0])) : [at(sender[toWhos][0])];
    return sendMessage(message_id, fromWho, msg, timeMs, group_id);
  };
  const sendText = (message_id, who, text, timeMs, group_id = group) =>
    sendMessage(message_id, who, text, timeMs, group_id);
  const introduceAll = async (whos, baseTimeMs, group_id = group) => {
    let idx = 0;
    for (const who of whos) {
      idx++;
      await sendText(`intro-${group_id}-${who}-${idx}`, who, '签到', baseTimeMs + idx * 100, group_id);
    }
  };
  const recall = (message_id, group_id = group) => engine.handleOneBotEvent({
    post_type: 'notice',
    notice_type: 'group_recall',
    platform: bot.platform,
    self_id: bot.accountId,
    group_id,
    message_id,
  });
  const confirm = (tracker, messageId, chatId = group) => tracker.confirm({
    messageId,
    messageType: 'group',
    chatId,
    timestamp: Date.now(),
    content: 'Topology-derived group insight reply',
  });
  return { root, registry, engine, context, sendMessage, sendAt, sendText, introduceAll, recall, confirm };
}

test('weighted PageRank ranks hub highest and Louvain separates weakly bridged cliques deterministically', async t => {
  const { engine, context, sendAt, introduceAll } = await open(t);
  const base = Date.now() - 60 * 60_000;
  await introduceAll(['A', 'B', 'C', 'D', 'E', 'F', 'G'], base - 60_000);

  let seq = 0;
  const emitMany = async (from, to, count) => {
    for (let i = 0; i < count; i++) {
      seq++;
      await sendAt(`m-${seq}`, from, to, base + seq * 1000);
    }
  };

  // Cluster 1: {A(1), B(2), C(3), G(7)} with A as central heavy hub.
  await emitMany('A', 'B', 5);
  await emitMany('A', 'C', 5);
  await emitMany('A', 'G', 5);
  await emitMany('B', 'C', 3);
  await emitMany('B', 'G', 3);
  await emitMany('C', 'G', 3);

  // Cluster 2: {D(4), E(5), F(6)} tight clique.
  await emitMany('D', 'E', 5);
  await emitMany('E', 'F', 5);
  await emitMany('F', 'D', 5);

  // Single weak bridge between C and D.
  await emitMany('C', 'D', 1);

  const ctx = context('A');
  const first = await engine.getGroupTopology(ctx);
  const second = await engine.getGroupTopology(ctx);

  // Structural determinism across consecutive calls.
  assert.deepEqual(first.members.map(m => [m.userId, m.communityId, m.degree]),
    second.members.map(m => [m.userId, m.communityId, m.degree]));
  assert.deepEqual(first.communities.map(c => [c.id, c.memberIds]),
    second.communities.map(c => [c.id, c.memberIds]));
  assert.deepEqual(first.edges.map(e => [e.sourceUserId, e.targetUserId, e.signals]),
    second.edges.map(e => [e.sourceUserId, e.targetUserId, e.signals]));
  assert.deepEqual(first.sources, second.sources);
  for (let i = 0; i < first.members.length; i++) {
    assert.ok(Math.abs(first.members[i].pageRank - second.members[i].pageRank) < 1e-6);
  }
  assert.ok(Math.abs(first.modularity - second.modularity) < 1e-6);

  assert.equal(first.members.length, 7);
  assert.equal(first.truncated, false);
  const rankSum = first.members.reduce((sum, m) => sum + m.pageRank, 0);
  assert.ok(Math.abs(rankSum - 1) < 1e-6, `Expected PageRank sum ~1, got ${rankSum}`);
  assert.equal(first.members[0].userId, sender.A[0]);

  assert.equal(first.communities.length, 2);
  assert.ok(first.modularity > 0.25, `Expected modularity > 0.25, got ${first.modularity}`);

  const communitySets = first.communities.map(c => [...c.memberIds].sort());
  const c1Expected = [sender.A[0], sender.B[0], sender.C[0], sender.G[0]].sort();
  const c2Expected = [sender.D[0], sender.E[0], sender.F[0]].sort();
  assert.deepEqual(new Set(communitySets.map(s => JSON.stringify(s))), new Set([JSON.stringify(c1Expected), JSON.stringify(c2Expected)]));
  for (const comm of first.communities) {
    assert.ok(comm.cohesion > 0.8 && comm.cohesion <= 1);
    assert.ok(comm.internalWeight > 0 && comm.totalWeight >= comm.internalWeight);
  }
  assert.ok(first.sources.length === 40);

  // Truncation: maxMembers = 3 must leave zero dangling IDs in edges or communities.
  const truncated = await engine.getGroupTopology(ctx, { maxMembers: 3 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.members.length, 3);
  const kept = new Set(truncated.members.map(m => m.userId));
  for (const c of truncated.communities) {
    assert.ok(c.memberIds.length > 0);
    for (const id of c.memberIds) assert.ok(kept.has(id));
  }
  for (const e of truncated.edges) {
    assert.ok(kept.has(e.sourceUserId) && kept.has(e.targetUserId));
    assert.ok(e.sourceUserId < e.targetUserId);
  }
  assert.equal(truncated.sources.length, first.sources.length);
});

test('enforces access grants, governance gates, age isolation, decay and L2 rolling cap', async t => {
  const { root, registry, engine, context, sendAt, sendText, introduceAll } = await open(t);
  const now = Date.now();
  const ctxA = context('A');

  // Invalid context / forged context / missing read_memory / cross-bot / invalid options.
  await assert.rejects(engine.getGroupTopology({ ...ctxA }), AccessDeniedError);
  const noReadCtx = context('A', group, 'group', 'user', ['write_governance']);
  await assert.rejects(engine.getGroupTopology(noReadCtx), AccessDeniedError);
  await ensureRobot(registry, { platform: 'onebot', accountId: '999' });
  const otherBotCtx = registry.createAccessContext({ platform: 'onebot', accountId: '999' }, {
    requesterId: sender.A[0], chatId: group, messageType: 'group', role: 'user', capabilities: ['read_memory'],
  });
  await assert.rejects(engine.getGroupTopology(otherBotCtx), AccessDeniedError);
  await assert.rejects(engine.getGroupTopology(ctxA, null), TypeError);
  await assert.rejects(engine.getGroupTopology(ctxA, { maxMembers: 0 }), RangeError);
  await assert.rejects(engine.getGroupTopology(ctxA, { maxMembers: 129 }), RangeError);
  await assert.rejects(engine.getGroupTopology(ctxA, { maxEvidence: 0 }), RangeError);
  await assert.rejects(engine.getGroupTopology(ctxA, { maxEvidence: 1025 }), RangeError);

  await introduceAll(['A', 'B', 'C', 'D'], now - 70 * 86_400_000, group);
  await introduceAll(['B', 'C'], now - 60_000, otherGroup);

  // Build interactions in group 10 and group 11, including bot mentions that must be excluded.
  await sendAt('recent-ab', 'A', 'B', now - 60_000, group);
  await sendAt('old-ac', 'A', 'C', now - 60 * 86_400_000, group);
  await sendAt('other-group-bc', 'B', 'C', now - 30_000, otherGroup);
  // Bot-sent message targeting A must never become a member or edge.
  await engine.handleOneBotEvent({
    post_type: 'message', platform: bot.platform, self_id: bot.accountId, group_id: group, message_type: 'group',
    user_id: bot.accountId, sender: { card: 'Isla' }, message_id: 'bot-msg', time: now - 20_000,
    message: [at(sender.A[0])],
  });

  // L2 rolling 10-minute cap: B greets D 5 times via natural_address within 10 minutes -> capped at 0.50 (3 hits).
  for (let i = 1; i <= 5; i++) {
    await sendText(`l2-${i}`, 'B', '风铃，确认一下', now - (200 - i) * 1000, group);
  }

  // Directly inject a >90d expired edge in SQLite to verify strict age filtering.
  const db = new Database(join(root, 'bots', BOT_ID, 'memory.db'));
  try {
    const nodeA = JSON.stringify(['group', group, sender.A[0]]);
    const nodeB = JSON.stringify(['group', group, sender.B[0]]);
    db.prepare(`INSERT INTO graph_edges(scope, chat_id, source_id, relation, target_id,
      weight, valid_from, updated_at, anchor_message_id)
      VALUES('group', ?, ?, 'at', ?, 0.3, ?, ?, 'expired-anchor')`).run(
      group, nodeA, nodeB, now - 95 * 86_400_000, now - 95 * 86_400_000,
    );
  } finally {
    db.close();
  }

  // Scope / allowlist gates.
  assert.deepEqual((await engine.getGroupTopology(context('A', sender.A[0], 'private', 'user'))).members, []);
  assert.deepEqual((await engine.getGroupTopology(context('A', privateGroupDeny))).members, []);

  const topo = await engine.getGroupTopology(ctxA);
  const memberIds = new Set(topo.members.map(m => m.userId));
  assert.ok(!memberIds.has(bot.accountId));
  // Verify time decay: recent A-B (~0.30) > 60-day-old A-C (~0.30 * exp(-0.9) ≈ 0.122).
  const abEdge = topo.edges.find(e => e.sourceUserId === sender.A[0] && e.targetUserId === sender.B[0]);
  const acEdge = topo.edges.find(e => e.sourceUserId === sender.A[0] && e.targetUserId === sender.C[0]);
  assert.ok(abEdge && acEdge);
  assert.ok(abEdge.weight > 0.29 && abEdge.weight < 0.31, `Expected A-B weight ~0.30, got ${abEdge.weight}`);
  assert.ok(acEdge.weight > 0.11 && acEdge.weight < 0.13, `Expected A-C decayed weight ~0.122, got ${acEdge.weight}`);
  // Verify B-C edge from group 11 did not leak into group 10.
  assert.equal(topo.edges.find(e => e.sourceUserId === sender.B[0] && e.targetUserId === sender.C[0]), undefined);
  // Verify L2 cap: natural_address count is 3 and weight <= 0.50.
  const bdEdge = topo.edges.find(e => e.sourceUserId === sender.B[0] && e.targetUserId === sender.D[0]);
  assert.ok(bdEdge);
  assert.equal(bdEdge.signals.natural_address, 3);
  assert.ok(bdEdge.weight > 0.49 && bdEdge.weight <= 0.50);

  // User B opts out: B disappears immediately while A-C remains.
  await engine.admin.setUserOptOut(context('B', sender.B[0], 'private', 'user'), true);
  const withoutB = await engine.getGroupTopology(ctxA);
  assert.ok(!withoutB.members.some(m => m.userId === sender.B[0]));
  assert.ok(withoutB.edges.some(e => e.sourceUserId === sender.A[0] && e.targetUserId === sender.C[0]));

  // Group collect disabled -> empty; re-enabling + B unpausing restores topology.
  await engine.admin.setGroupPolicy(ctxA, { collectEnabled: false });
  assert.deepEqual((await engine.getGroupTopology(ctxA)).members, []);
  await engine.admin.setGroupPolicy(ctxA, { collectEnabled: true });
  await engine.admin.setUserOptOut(context('B', sender.B[0], 'private', 'user'), false);
  const restored = await engine.getGroupTopology(ctxA);
  assert.ok(restored.members.some(m => m.userId === sender.B[0]));
});

test('tracks non-incident group topology sources through beginTrackedReply and survives recall, invalidating on forget and late Ping-Pong', async t => {
  const { engine, context, sendMessage, sendAt, sendText, introduceAll, recall, confirm } = await open(t);
  const base = Date.now() - 10 * 60_000;
  const ctxA = context('A');
  await introduceAll(['A', 'B', 'C', 'D'], base - 60_000, group);

  // Trigger message for A, plus non-incident B <-> C edge and a Ping-Pong B -> C -> B.
  await sendText('trigger-a', 'A', '大家好', base);
  await sendText('bc-1', 'B', '讨论一下安排', base + 10_000);
  await sendText('bc-2', 'C', '周三可以', base + 25_000);
  await sendText('bc-3', 'B', '那就定周三', base + 40_000);
  await sendAt('bc-at', 'B', 'C', base + 120_000);

  // Requester A inspects topology (contains B<->C edges not incident to A).
  const topo = await engine.getGroupTopology(ctxA);
  assert.ok(topo.edges.some(e => e.sourceUserId === sender.B[0] && e.targetUserId === sender.C[0]));
  assert.ok(topo.sources.length >= 2);

  // Attach topology.sources to two tracked replies: one confirmed now, one in-flight.
  const confirmed = engine.beginTrackedReply(ctxA, 'trigger-a');
  const inFlight = engine.beginTrackedReply(ctxA, 'trigger-a');
  confirmed.addSources(topo.sources);
  inFlight.addSources(topo.sources);
  assert.deepEqual(await confirm(confirmed, 'reply-confirmed'), { persisted: true });

  // Case 1: Late-turn interleaving breaks the Ping-Pong witness -> invalidates topology-backed replies!
  assert.deepEqual(
    await sendText('interleave', 'D', '插播另一件事', base + 30_000),
    { persisted: true, invalidatesTurns: true },
  );
  assert.deepEqual(await confirm(inFlight, 'reply-inflight-1'), { persisted: false });
  assert.ok(!(await engine.fetchRecentEpisodes(ctxA)).some(r => r.messageId === 'reply-confirmed'));

  // Case 2: Recall redacts the raw @ message, but the interaction edge it produced survives, so
  // topology-backed replies are no longer cancelled by a recall.
  const topo2 = await engine.getGroupTopology(ctxA);
  assert.equal(topo2.edges.length, 1);
  assert.equal(topo2.sources.length, 1);
  const confirmed2 = engine.beginTrackedReply(ctxA, 'trigger-a');
  const inFlight2 = engine.beginTrackedReply(ctxA, 'trigger-a');
  confirmed2.addSources(topo2.sources);
  inFlight2.addSources(topo2.sources);
  assert.deepEqual(await confirm(confirmed2, 'reply-confirmed-2'), { persisted: true });

  await recall('bc-at');
  assert.equal((await engine.getGroupTopology(ctxA)).edges.length, 1);
  // The in-flight reply still fails on the live-source check (its raw anchor was redacted), but a
  // reply already committed is not retracted by a later recall.
  assert.deepEqual(await confirm(inFlight2, 'reply-inflight-2'), { persisted: false });
  assert.ok((await engine.fetchRecentEpisodes(ctxA)).some(r => r.messageId === 'reply-confirmed-2'));

  // Case 3: New edges backed by keyword for forgetMemoriesByKeyword invalidation.
  await sendMessage('c-at-b', 'C', [at(sender.B[0]), textSeg('秘密关键词')], base + 160_000);
  await sendText('ping-1', 'B', '关于秘密关键词', base + 200_000);
  await sendText('ping-2', 'C', '收到', base + 210_000);
  await sendText('ping-3', 'B', '好的', base + 220_000);
  const topo3 = await engine.getGroupTopology(ctxA);
  assert.equal(topo3.edges.length, 1);
  assert.equal(topo3.sources.length, 4);
  const tracked3 = engine.beginTrackedReply(ctxA, 'trigger-a');
  tracked3.addSources(topo3.sources);
  const forgetReport = await engine.admin.forgetMemoriesByKeyword(ctxA, { keyword: '秘密关键词' });
  assert.equal(forgetReport.invalidatedEdgesCount, 3);
  // Forget drops the keyword-backed edges; the edge produced by the recalled message survives,
  // because recalling a message no longer rewrites what the bot already observed.
  const afterForget = await engine.getGroupTopology(ctxA);
  assert.deepEqual(afterForget.members.map(m => m.userId).sort(), [sender.B[0], sender.C[0]].sort());
  assert.deepEqual(afterForget.edges.map(e => e.signals.at), [1]);
  assert.deepEqual(await confirm(tracked3, 'reply-inflight-3'), { persisted: false });
});
