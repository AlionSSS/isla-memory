import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { AccessDeniedError } from '../dist/common/access.js';
import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from './support/robots.mjs';

const bot = { platform: 'onebot', accountId: '42' };
const now = Date.now() - 20 * 60_000;
const sender = { A: ['1', '星河'], B: ['2', '白塔'], C: ['3', '长桥'], D: ['4', '白塔'] };
const group = '10';
const at = qq => ({ type: 'at', data: { qq } });
const quote = id => ({ type: 'reply', data: { id } });
const text = text => ({ type: 'text', data: { text } });

async function open(t) {
  const parent = realpathSync(tmpdir());
  const path = mkdtempSync(join(parent, 'isla-social-'));
  const registry = new BotRegistry();
  t.after(async () => {
    await registry.shutdownAll();
    const resolved = realpathSync(path);
    assert.equal(dirname(resolved), parent);
    assert.match(basename(resolved), /^isla-social-[a-z0-9]{6}$/i);
    rmSync(resolved, { recursive: true });
  });
  await registry.init(path, {});
  const engine = await openTestEngine(registry, bot);
  const context = (who = 'A', chatId = group, messageType = 'group') => registry.createAccessContext(bot, {
    requesterId: sender[who][0], chatId, messageType, role: 'user',
    capabilities: ['read_memory', 'read_raw_episode', 'write_governance'],
  });
  const send = (message_id, who, seconds, message, group_id = group) => {
    const [user_id, card] = sender[who];
    return engine.handleOneBotEvent({ post_type: 'message', platform: bot.platform, self_id: bot.accountId, group_id,
      message_type: 'group', user_id, sender: { card }, message_id, time: now + seconds * 1000, message });
  };
  const poke = (who, target, seconds, group_id = group) => {
    const user_id = who === 'BOT' ? bot.accountId : sender[who][0];
    const target_id = target === 'BOT' ? bot.accountId : sender[target][0];
    return engine.handleOneBotEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke',
      platform: bot.platform, self_id: bot.accountId, ...(group_id !== undefined && { group_id }),
      ...(group_id === undefined ? { user_id: who === 'BOT' ? target_id : user_id, sender_id: user_id } : { user_id }),
      target_id, time: Math.floor(now / 1000) + seconds });
  };
  const recall = message_id => engine.handleOneBotEvent({ post_type: 'notice', notice_type: 'group_recall',
    platform: bot.platform, self_id: bot.accountId, group_id: group, message_id });
  const confirm = (tracker, messageId) => tracker.confirm({ messageId, messageType: 'group', chatId: group,
    timestamp: Date.now(), content: 'Test reply derived from interaction signals' });
  return { engine, context, send, poke, recall, confirm };
}

const signals = ({ interactions }, id) => interactions.find(row => row.userId === id)?.signals;

test('group graph derives structured addresses and unique local names while keeping graph reads in scope', async t => {
  const { engine, context, send, recall } = await open(t);
  await send('b-name', 'B', 0, '在吗');
  await send('natural', 'A', 70, '辛苦了，白塔！');
  await send('quoted', 'A', 75, [quote('b-name'), at('2')]);
  await send('explicit', 'A', 77, [at('2'), at('2')]);
  await send('forged', 'A', 78, [text('[CQ:at,qq=3]')]);
  await send('other-group', 'C', 10, '别处', '11');
  await send('cross', 'A', 85, [quote('other-group'), at('3')]);
  await send('same-name', 'D', 89, '加入了');
  await send('ambiguous', 'A', 92, '白塔，收到吗？');
  const read = () => engine.getGroupInteractions(context());
  assert.deepEqual((await read()).interactions.map(({ userId, signals }) => [userId, signals]),
    [['2', { at: 1, reply: 1, natural_address: 1, ping_pong: 0, poke: 0 }]]);
  assert.deepEqual(await send('explicit', 'A', 77, [at('2')]), { persisted: false, duplicate: true });
  assert.deepEqual((await engine.getGroupInteractions(context('A', '11'))).interactions, []);
  assert.deepEqual((await engine.getGroupInteractions(context('A', '1', 'private'))).interactions, []);
  assert.deepEqual((await engine.getGroupInteractions(context('A', '12'))).interactions, []);
  await assert.rejects(engine.getGroupInteractions({ ...context() }), AccessDeniedError);
  await engine.admin.setUserOptOut(context('B', '2', 'private'), true);
  assert.deepEqual((await read()).interactions, []);
  await engine.admin.setUserOptOut(context('B', '2', 'private'), false);
  await recall('b-name');
  // Recall redacts the raw message; the interaction the bot already observed stays in the graph.
  assert.deepEqual(signals(await read(), '2'), { at: 1, reply: 1, natural_address: 1, ping_pong: 0, poke: 0 });
});

test('Ping-Pong checks adjacency, elapsed time and structured third-party addresses', async t => {
  const { engine, context, send } = await open(t);
  await send('c-observed', 'C', -20, '大家好');
  await send('a1', 'A', 0, '聊一下版本');
  await send('b1', 'B', 15, '可以');
  await send('a2', 'A', 35, '排到周四');
  await send('a3', 'A', 100, '换个话题');
  await send('b2', 'B', 115, [at('3'), text('你来')]);
  await send('a4', 'A', 127, '很好');
  await send('a5', 'A', 198, '继续');
  await send('b3', 'B', 208, [quote('c-observed'), text('知道了')]);
  await send('a6', 'A', 215, '再聊');
  await send('a7', 'A', 300, '新任务');
  await send('b4', 'B', 362, '确认');
  await send('a8', 'A', 372, '完成');
  assert.equal(signals(await engine.getGroupInteractions(context()), '2').ping_pong, 1);
});

test('late turn replaces a Ping-Pong witness and invalidates replies that depended on the graph', async t => {
  const { engine, context, send, confirm } = await open(t);
  const ctx = context();
  await send('a1', 'A', 0, '开始');
  await send('b1', 'B', 20, '跟上');
  await send('a2', 'A', 40, '结束');
  const graph = await engine.getGroupInteractions(ctx);
  assert.equal(signals(graph, '2').ping_pong, 1);
  const confirmed = engine.beginTrackedReply(ctx, 'a2');
  const inFlight = engine.beginTrackedReply(ctx, 'a2');
  confirmed.addSources(graph.sources);
  inFlight.addSources(graph.sources);
  assert.deepEqual(await confirm(confirmed, 'bot-replied'), { persisted: true });
  assert.deepEqual(await send('interleave', 'C', 30, '另一个话题'), { persisted: true, invalidatesTurns: true });
  assert.deepEqual((await engine.getGroupInteractions(ctx)).interactions, []);
  assert.deepEqual(await confirm(inFlight, 'in-flight'), { persisted: false });
  assert.ok(!(await engine.fetchRecentEpisodes(ctx)).some(row => row.messageId === 'bot-replied'));
});

test('rolling ten-minute limit bounds weak signals and forgetting an anchor removes its evidence', async t => {
  const { engine, context, send } = await open(t);
  const ctx = context();
  await send('name', 'B', 0, '已签到');
  for (let i = 1; i <= 5; i++) await send(`address-${i}`, 'A', 70 + i, '白塔，测试用语');
  const result = await engine.getGroupInteractions(ctx);
  assert.equal(result.interactions[0].signals.natural_address, 3);
  assert.ok(result.interactions[0].score > 0.49 && result.interactions[0].score <= 0.5);
  const report = await engine.admin.forgetMemoriesByKeyword(ctx, { keyword: '测试用语' });
  assert.equal(report.invalidatedEdgesCount, 5);
  assert.deepEqual((await engine.getGroupInteractions(ctx)).interactions, []);
});

test('group pokes emit poke edges, participate in Ping-Pong, respect bot exclusion and 10m cap', async t => {
  const { engine, context, send, poke } = await open(t);
  await send('a-hello', 'A', 0, '大家好');
  await send('b-hello', 'B', 5, '嗨');
  await send('c-hello', 'C', 10, '来了');

  // A pokes B -> B replies -> A replies: produces direct poke edge AND ping_pong!
  await poke('A', 'B', 20);
  await send('b-after-poke', 'B', 35, '戳我干嘛');
  await send('a-after-poke', 'A', 50, '试一下');

  // Unrelated group_ban notice between A and B does not break a Ping-Pong exchange
  await engine.handleOneBotEvent({
    post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban',
    platform: bot.platform, self_id: bot.accountId, group_id: group, user_id: '3', operator_id: '1', duration: 60,
    time: Math.floor(now / 1000) + 125,
  });
  await send('a-ban-1', 'A', 120, '继续');
  await send('b-ban-1', 'B', 130, '收到');
  await send('a-ban-2', 'A', 140, '好');

  // A pokes C -> B replies -> A replies: third-party poke breaks A-B Ping-Pong
  await poke('A', 'C', 200);
  await send('b-after-c', 'B', 210, '嗯？');
  await send('a-after-c', 'A', 220, '没事');

  // Bot poke and poking bot do not enter social graph edges
  await poke('A', 'BOT', 260);
  await poke('BOT', 'A', 261);

  // Private poke persists without polluting group graph
  const dmRes = await poke('A', 'BOT', 265, undefined);
  assert.deepEqual(dmRes, { persisted: true });

  const graphA = await engine.getGroupInteractions(context('A'));
  assert.deepEqual(signals(graphA, '2'), { at: 0, reply: 0, natural_address: 0, ping_pong: 2, poke: 1 });
  assert.deepEqual(signals(graphA, '3'), { at: 0, reply: 0, natural_address: 0, ping_pong: 0, poke: 1 });
  assert.equal(signals(graphA, bot.accountId), undefined);

  // Rolling 10-minute cap bounds repeated pokes (15 pts each, cap 50 -> 15+15+15+5 = 4 hits, weight <= 0.50)
  for (let i = 1; i <= 5; i++) await poke('C', 'B', 400 + i);
  const graphC = await engine.getGroupInteractions(context('C'));
  assert.equal(signals(graphC, '2').poke, 4);
  assert.ok(graphC.interactions.find(r => r.userId === '2').score <= 0.5);
});
