import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from '../test/support/robots.mjs';

const [a, b, c] = ['101', '102', '103'];
const at = qq => ({ type: 'at', data: { qq } });
const reply = id => ({ type: 'reply', data: { id } });
const text = value => ({ type: 'text', data: { text: value } });
const cases = [
  { name: '三个连续回合', linked: true, turns: [[a, 0, '下周发布？'], [b, 17, '周四。'], [a, 35, '好，我发通知。']] },
  { name: 'B 明确回复 A', linked: true, turns: [[a, 0, '接口定了？'], [b, 12, [reply('1'), text('定了')]], [a, 20, '我来接入。']] },
  { name: 'A 与 B 互相提及', linked: true, turns: [[a, 0, [at(b)]], [b, 15, [at(a)]], [a, 32, '收到。']] },
  { name: '同一秒到达的回合', linked: true, turns: [[a, 0, '图表我做？'], [b, 0, '你做。'], [a, 0, '行。']] },
  { name: '中间明确提及 C', linked: false, turns: [[a, 0, '问一下发布'], [b, 10, [at(c), text('吃饭了吗')]], [a, 20, '周四可用。']] },
  { name: '中间引用 C 的另一话题', linked: false, turns: [[a, 0, '发布会开始'], [b, 10, [reply('seed-c'), text('我看到你的菜单了')]], [a, 20, '稍等。']] },
  { name: '中间广播', linked: false, turns: [[a, 0, '开始提议'], [b, 10, [at('all'), text('签到')]], [a, 20, '继续。']] },
  { name: '目标引用未知', linked: false, turns: [[a, 0, '第一个话题'], [b, 10, [reply('not-in-group'), text('另一个话题')]], [a, 20, '保持原安排。']] },
  { name: '第三人插话', linked: false, turns: [[a, 0, '开始'], [b, 10, '食堂开门了'], [c, 12, '换个话题'], [a, 20, '继续。']] },
  { name: '相邻间隔超时', linked: false, turns: [[a, 0, '早。'], [b, 61, '吃饭。'], [a, 76, '开始吧。']] },
  { name: '没有显式锚点的交叉话题', linked: false, turns: [[a, 0, '发布排周四？'], [b, 9, '今天食堂只剩面了'], [a, 17, '我去更新发布单。']] },
];

const metrics = rows => {
  const tp = rows.filter(row => row.linked && row.predicted).length;
  const fp = rows.filter(row => !row.linked && row.predicted).length;
  const fn = rows.filter(row => row.linked && !row.predicted).length;
  return { tp, fp, fn, precision: (tp / (tp + fp)).toFixed(3), recall: (tp / (tp + fn)).toFixed(3) };
};
const timeOnly = ({ turns }) => {
  const [[first, start], [middle, between], [last, end]] = turns.slice(-3);
  return first === last && middle !== first && end - start <= 180 && between - start <= 60 && end - between <= 60;
};
const parent = await realpath(tmpdir());
const directory = await mkdtemp(join(parent, 'isla-social-eval-'));
const registry = new BotRegistry();
const bot = { platform: 'qq', accountId: '400' };
const date = Date.now() - 600_000;
try {
  const groupIds = cases.map((_, index) => String(500 + index));
  await registry.init(directory, {});
  const engine = await openTestEngine(registry, bot);
  const rows = [];
  for (const [index, scenario] of cases.entries()) {
    const chatId = groupIds[index];
    const send = async (messageId, userId, seconds, message) => {
      const result = await engine.handleOneBotEvent({ platform: bot.platform, post_type: 'message', message_type: 'group', self_id: bot.accountId,
        group_id: chatId, user_id: userId, time: date + seconds * 1000, message_id: messageId, message });
      assert.equal(result.persisted, true);
    };
    await send('seed-c', c, -400, '当天菜单');
    for (const [i, [userId, seconds, message]] of scenario.turns.entries()) await send(String(i + 1), userId, seconds, message);
    const context = registry.createAccessContext(bot, { requesterId: a, chatId, messageType: 'group', role: 'user', capabilities: ['read_memory'] });
    const { interactions } = await engine.getGroupInteractions(context);
    const predicted = interactions.some(item => item.userId === b && item.signals.ping_pong > 0);
    rows.push({ name: scenario.name, linked: scenario.linked, predicted, timeOnly: timeOnly(scenario) });
  }
  console.table(rows);
  console.table({ timeOnly: metrics(rows.map(row => ({ ...row, predicted: row.timeOnly }))), graph: metrics(rows) });
} finally {
  await registry.shutdownAll();
  const resolved = await realpath(directory);
  assert.equal(dirname(resolved), parent);
  assert.match(basename(resolved), /^isla-social-eval-[a-z0-9]{6}$/i);
  await rm(resolved, { recursive: true });
}
