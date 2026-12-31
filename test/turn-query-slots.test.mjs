import test from 'node:test';
import assert from 'node:assert/strict';
import { createTurnContext } from '../dist/recall/turn-context.js';

const T = 1_700_000_000_000;
const DAY = 86_400_000;

const row = ({ messageId, userId, content, rowid, timestamp, isSelf = false }) => ({
  messageId,
  userId,
  content,
  rowid,
  timestamp,
  isSelf,
  scope: 'group',
  chatId: 'g1',
  displayName: userId,
});

async function captureSlots({ rows, recent, turn }) {
  const byId = new Map(rows.map((entry) => [entry.messageId, entry]));
  let sweepCount = 0;
  let captured;
  const { prepareTurnContext } = createTurnContext({
    access: {
      bot: { platform: 'onebot', accountId: '999' },
      authorize: () => {},
    },
    rawEpisodes: {
      sweep: () => { sweepCount++; },
      byIds: (_ctx, ids) => ids.flatMap((id) => (byId.has(id) ? [byId.get(id)] : [])),
      recent: () => recent,
    },
    profileRecall: {
      readUserProfiles: () => ({ entries: [] }),
      resolveParticipantProfiles: () => ({ profiles: [], truncated: false }),
    },
    searchRanked: async (_ctx, options, controls) => {
      captured = { options, controls };
      return { items: [], sources: [] };
    },
  });

  await prepareTurnContext({
    messageType: 'group',
    chatId: 'g1',
    requesterId: '111',
  }, {
    mode: 'auto_recall',
    budgetMs: 2_500,
    turn,
  });

  assert.equal(sweepCount, 1, 'prepareTurnContext should sweep retention exactly once per turn');
  return captured;
}

test('auto_recall slots follow the S/A/B/C/D ladder, quotes stay unbounded, @ drops one tier', async () => {
  const trigger = row({
    messageId: 'm100',
    userId: '111',
    content: '那本书你后来买了吗',
    rowid: 100,
    timestamp: T,
  });
  const quotedByTrigger = row({
    messageId: 'm90',
    userId: '222',
    content: '推荐《置身事内》',
    rowid: 90,
    timestamp: T - 8 * DAY,
  });
  const recent = [
    row({ messageId: 'm99', userId: '222', content: '我昨天也看了那本', rowid: 99, timestamp: T - 1_000 }),
    // Quotes u5 and also @s u5: the @ must be dropped, so u5's oldest line lands by its own position.
    row({
      messageId: 'm98',
      userId: '444',
      content: '[reply:m92 @某五] @某五(555) 我也想问这句',
      rowid: 98,
      timestamp: T - 2_000,
    }),
    row({ messageId: 'm97', userId: '555', content: '@某六(666) 你先说', rowid: 97, timestamp: T - 3_000 }),
    row({ messageId: 'm96', userId: '666', content: '第二章讲的是分税制', rowid: 96, timestamp: T - 4_000 }),
    row({ messageId: 'm95', userId: '333', content: '我买了但还没看', rowid: 95, timestamp: T - 5_000 }),
    row({ messageId: 'm94', userId: '333', content: '啊'.repeat(150), rowid: 94, timestamp: T - 6_000 }),
    row({ messageId: 'm93', userId: '777', content: '哈哈哈', rowid: 93, timestamp: T - 7_000 }),
    row({ messageId: 'm92', userId: '555', content: '这句我也想不通', rowid: 92, timestamp: T - 8_000 }),
    row({ messageId: 'm91', userId: '555', content: '我上周也问过这个', rowid: 91, timestamp: T - 9_000 }),
  ];

  const captured = await captureSlots({
    rows: [trigger, quotedByTrigger, ...recent],
    recent,
    turn: {
      messageId: 'm100',
      message: [
        { type: 'text', data: { text: '那本书你后来买了吗' } },
        { type: 'at', data: { qq: '333' } },
        { type: 'reply', data: { id: 'm90' } },
      ],
    },
  });

  assert.deepEqual(captured.options.keywords, [
    '那本书你后来买了吗',
    '推荐《置身事内》',
    '我买了但还没看',
    '我昨天也看了那本',
    '我也想问这句',
    '这句我也想不通',
    '你先说',
    '第二章讲的是分税制',
    '啊'.repeat(100),
    '我上周也问过这个',
  ]);
  assert.deepEqual(captured.controls.weights, [1.3, 1.3, 1.2, 1.2, 1.2, 1.2, 1.1, 1.0, 1.0, 1.0]);
  assert.deepEqual(captured.controls.anchors, [0, 1, 2]);
});

test('an @ skips the target\'s greeting-only lines and takes its newest usable message', async () => {
  const trigger = row({ messageId: 'm200', userId: '111', content: '你怎么看', rowid: 200, timestamp: T });
  const recent = [
    row({ messageId: 'm199', userId: '777', content: '哈哈哈', rowid: 199, timestamp: T - 1_000 }),
    row({ messageId: 'm198', userId: '777', content: '[image]', rowid: 198, timestamp: T - 2_000 }),
    row({ messageId: 'm197', userId: '777', content: '我觉得分税制那章最难', rowid: 197, timestamp: T - 3_000 }),
  ];

  const captured = await captureSlots({
    rows: [trigger, ...recent],
    recent,
    turn: {
      messageId: 'm200',
      message: [
        { type: 'text', data: { text: '你怎么看' } },
        { type: 'at', data: { qq: '777' } },
      ],
    },
  });

  assert.deepEqual(captured.options.keywords, ['你怎么看', '我觉得分税制那章最难']);
  assert.deepEqual(captured.controls.weights, [1.3, 1.2]);
  assert.deepEqual(captured.controls.anchors, [0, 1]);
});

test('an invalid quote falls back to the quoted person\'s newest usable earlier message', async () => {
  const trigger = row({ messageId: 'm300', userId: '111', content: '你笑啥', rowid: 300, timestamp: T });
  const quoted = row({ messageId: 'm299', userId: '888', content: '哈哈哈', rowid: 299, timestamp: T - 1_000 });
  const recent = [
    quoted,
    row({ messageId: 'm298', userId: '888', content: '我周末去爬山了，累得不行', rowid: 298, timestamp: T - 2_000 }),
  ];

  const captured = await captureSlots({
    rows: [trigger, ...recent],
    recent,
    turn: {
      messageId: 'm300',
      message: [
        { type: 'text', data: { text: '你笑啥' } },
        { type: 'reply', data: { id: 'm299' } },
      ],
    },
  });

  assert.deepEqual(captured.options.keywords, ['你笑啥', '我周末去爬山了，累得不行']);
  assert.deepEqual(captured.controls.weights, [1.3, 1.2]);
  assert.deepEqual(captured.controls.anchors, [0, 1]);
});

test('an invalid quote older than the scan takes no fallback', async () => {
  const trigger = row({ messageId: 'm301', userId: '111', content: '你笑啥', rowid: 301, timestamp: T });
  const staleQuote = row({ messageId: 'm1', userId: '888', content: '[image]', rowid: 1, timestamp: T - 30 * DAY });
  const recent = [
    row({ messageId: 'm200', userId: '888', content: '我最近在准备考试', rowid: 200, timestamp: T - 1_000 }),
  ];

  const captured = await captureSlots({
    rows: [trigger, staleQuote, ...recent],
    recent,
    turn: {
      messageId: 'm301',
      message: [
        { type: 'text', data: { text: '你笑啥' } },
        { type: 'reply', data: { id: 'm1' } },
      ],
    },
  });

  assert.deepEqual(captured.options.keywords, ['你笑啥', '我最近在准备考试']);
  assert.deepEqual(captured.controls.weights, [1.3, 1.2]);
  assert.deepEqual(captured.controls.anchors, [0]);
});

test('recallLimit defaults to 5, scales candidateLimit and char budget, and validates 1..15', async () => {
  const trigger = row({
    messageId: 'm400',
    userId: '111',
    content: '帮我查一下最近的记忆',
    rowid: 400,
    timestamp: T,
  });
  const candidates = Array.from({ length: 12 }, (_, idx) => ({
    id: `s${idx}`,
    type: 'semantic',
    category: 'domain_fact',
    updated: '2026-12-01',
    source: 'group:g1',
    content: `记忆条目 ${idx} ${'x'.repeat(220)}`,
    score: 0.05 - idx * 0.001,
  }));
  const seenSearchLimits = [];
  const { prepareTurnContext } = createTurnContext({
    access: {
      bot: { platform: 'onebot', accountId: '999' },
      authorize: () => {},
    },
    rawEpisodes: {
      sweep: () => {},
      byIds: (_ctx, ids) => ids.includes('m400') ? [trigger] : [],
      recent: () => [],
    },
    profileRecall: {
      readUserProfiles: () => ({ entries: [] }),
      resolveParticipantProfiles: () => ({ profiles: [], truncated: false }),
    },
    searchRanked: async (_ctx, options) => {
      seenSearchLimits.push(options.limit);
      return { items: candidates, sources: [] };
    },
  });

  const ctx = { messageType: 'group', chatId: 'g1', requesterId: '111' };
  const turn = { messageId: 'm400', message: [{ type: 'text', data: { text: '帮我查一下最近的记忆' } }] };

  // Default recallLimit = 5 -> candidateLimit = 10, returns 5 items
  const defRes = await prepareTurnContext(ctx, { mode: 'auto_recall', budgetMs: 2_500, turn });
  assert.equal(defRes.memoryCandidates.length, 5);
  assert.equal(seenSearchLimits.at(-1), 10);

  // recallLimit = 10 -> candidateLimit = 20, char budget = 3600 (fits all 10 ~228-char items)
  const tenRes = await prepareTurnContext(ctx, { mode: 'auto_recall', budgetMs: 2_500, recallLimit: 10, turn });
  assert.equal(tenRes.memoryCandidates.length, 10);
  assert.equal(seenSearchLimits.at(-1), 20);

  // Out-of-range recallLimit throws TypeError
  await assert.rejects(
    () => prepareTurnContext(ctx, { mode: 'auto_recall', budgetMs: 2_500, recallLimit: 0, turn }),
    TypeError,
  );
  await assert.rejects(
    () => prepareTurnContext(ctx, { mode: 'auto_recall', budgetMs: 2_500, recallLimit: 16, turn }),
    TypeError,
  );
  await assert.rejects(
    () => prepareTurnContext(ctx, { mode: 'auto_recall', budgetMs: 2_500, recallLimit: 2.5, turn }),
    TypeError,
  );
});
