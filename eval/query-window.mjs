import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { BotRegistry } from '../dist/engine/registry.js';
import { openTestEngine } from '../test/support/robots.mjs';
import { startWindowEmbedding } from './window-embedding.mjs';
import { modelServer, prompts } from '../test/support/fake-model.mjs';

const extended = process.argv.includes('--extended');
if (process.argv.slice(2).some(arg => arg !== '--extended')) throw new Error('Only --extended is supported');
const hour = 3_600_000;
const lookupLimit = 48;
const platform = 'qq';
const bot = { platform, accountId: '42' };
const botId = `${platform}_${bot.accountId}`;

const chatter = Array.from({ length: 22 }, (_, i) => ({ text: `午休随聊第 ${i + 1} 条`, user: '103' }));
const cases = [
  { name: 'direct', want: ['檀塔的值班地点在西门。'], current: '檀塔在哪值班？' },
  { name: 'partial-term-distractors', want: ['白榆的审批负责人是周青。'],
    extra: ['白榆的停车位在东边。', '昨天的审批已经结束。', '白榆的编号是青二。'],
    current: '白榆的审批谁负责？' },
  { name: 'cross-speaker', want: ['冬桥发布安排在周六清晨。'],
    prior: [{ text: '冬桥还是照老安排发版。', user: '101' }], current: '那得什么时候到？' },
  { name: 'two-needs', want: ['松港审批由小云负责。', '竹台材料交到东门。'],
    extra: ['松港审批记录保存在北柜。', '松港审批的补充材料有两页。', '松港审批流程先走登记。'],
    prior: [{ text: '竹台材料也按旧地址交。' }, ...chatter.slice(0, 5), { text: '松港审批还是上次那套。' }],
    current: '找谁签字？东西又该送哪？' },
  { name: 'fourteen-back', want: ['风杉场次原定在南馆。'],
    prior: [{ text: '风杉这场照旧。' }, ...chatter.slice(0, 13)], current: '还是原来那个地方吗？' },
  { name: 'one-hour-continuation', want: ['远渡联调的固定时段是傍晚。'],
    prior: [{ text: '远渡联调按原约定。', user: '101', age: hour }], current: '要几点到？' },
  { name: 'three-hour-topic-switch', want: [], extra: ['白露演练安排在上午。'],
    prior: [{ text: '白露演练照旧。', age: 3 * hour }], current: '另说一下，晚上吃什么？' },
  { name: 'ambiguous', want: [], extra: ['北厅活动安排在下午。', '南廊活动安排在上午。'],
    prior: [{ text: '北厅活动也要准备。' }, { text: '南廊活动也要准备。', user: '101' }], current: '那几点开始？' },
  { name: 'reply-outside-window', want: ['岩湾集合点在钟楼。'], extra: ['拾光集合点在广场。'],
    prior: [{ text: '先说岩湾路线。', user: '101', age: 3 * hour, reply: true }, ...chatter, { text: '再说拾光路线。', user: '102' }],
    current: '还是老地方吗？' },
  { name: 'mention-outside-window', want: ['溪桥联排按惯例在三号厅。'],
    prior: [{ text: '溪桥联排接下来按老地方。', user: '101' }, ...chatter], mentions: ['101'], current: '你刚说的老地方是哪？' },
  { name: 'mention-only-greeting', want: [], extra: ['南山彩排在钟楼。'],
    prior: [{ text: '南山彩排照旧。', user: '101' }, ...chatter], mentions: ['101'], current: '晚上好。' },
  { name: 'ignore-bot-all-and-text', want: [], extra: ['晨沙集体备料统一放在木箱。'],
    prior: [{ text: '晨沙集体备料照旧。', user: '101' }, ...chatter], mentions: ['42', 'all'], current: '@101 晚上好。' },
  { name: 'ignore-recalled-reply', want: [], extra: ['崖门口令之前改成了蓝石。'],
    prior: [{ text: '崖门口令沿用。', user: '101', reply: true, recalled: true }], current: '是什么？' },
  { name: 'ignore-cross-chat-reply', want: [], hidden: ['南岭会议室是五号厅。'],
    prior: [{ text: '南岭会议室沿用。', user: '101', reply: true, chat: '11' }], current: '南岭会议室是哪间？' },
  { name: 'expired-fact', want: [], expired: ['晓岛旧测试窗口在凌晨。'], current: '晓岛的测试窗口？' },
];
const extendedCases = [
  { name: 'four-evidence', want: ['GL314 审批由小宁负责。', 'CX508 交付地址是东馆。',
    'VT729 测试时段是周末。', 'LK642 物料在蓝柜。'],
  prior: [{ text: 'LK642 物料还是旧地方。', user: '101' }, { text: 'VT729 测试照旧。', user: '102' },
    { text: 'CX508 交付按以前的地址。', user: '103' }, { text: 'GL314 审批按旧约定。', user: '104' }],
  current: '把刚才四项对应的负责人、地址、时间和物料位置都找出来。' },
  { name: 'five-evidence', want: ['NX592 物料在西柜。', 'JH623 通知渠道是公告栏。', 'FD403 测试安排在周日。',
    'RM704 接收地址是南厅。', 'WB376 审批由小岚负责。'],
  prior: [{ text: 'NX592 的物料沿用原位置。', user: '101', age: hour }, { text: 'JH623 通知还是老渠道。', user: '102' },
    { text: 'FD403 测试按原来的时段。', user: '103' }, { text: 'RM704 接收沿用旧地址。', user: '104' },
    { text: 'WB376 审批还是原来的人。', user: '105' }],
  current: '把刚说的那五项安排都列出来，别漏。' },
  { name: 'five-evidence-plus-distractors', want: ['KY511 交接地点是沙龙室。', 'BA263 负责人是小安。',
    'RF894 库存位在四号柜。', 'FV870 排期为周二。', 'SP301 注册在南门。'],
  extra: ['SP301 注册排期上周取消。', 'FV870 排期已同步到邮件。', 'KY511 交接地点的门禁今天维修。',
    'BA263 负责人需要补交登记表。', 'RF894 库存位的标签改为绿色。'],
  prior: [{ text: 'KY511 交接地点还是原处。' }, { text: 'BA263 负责人不变。', user: '101' },
    { text: 'RF894 库存位还是老地方。', user: '102' }, { text: 'FV870 排期照旧。', user: '103' },
    { text: 'SP301 注册还在原处。', user: '104' }],
  current: '把这五条旧安排核对一下。' },
  { name: 'alias-vector-only', want: ['停电改用备援供电装置。'], extra: ['备用电源清点记录。', '电源外壳换新。'],
    hidden: ['断电切换备用电源。'], current: '断电切换备用电源？' },
];

/**
 * Injection limits are the only knob the production path still exposes: `prepareTurnContext`
 * assembles the query slots itself (trigger S, positions 2-3 A, 4-6 B, 7-10 C, older D).
 */
const arms = [
  { name: 'auto-recall/5', injectionLimit: 5 },
  { name: 'auto-recall/3', injectionLimit: 3 },
];

async function waitForSeeded(dataDir, expectedSemantics, waitVectors) {
  const dbPath = join(dataDir, 'bots', botId, 'memory.db');
  const deadline = performance.now() + 10_000;
  for (;;) {
    const db = new Database(dbPath, { readonly: true });
    try {
      const semCount = db.prepare('SELECT count(*) FROM semantic_memories WHERE deleted = 0').pluck().get();
      const pendingVec = waitVectors
        ? db.prepare(`
            SELECT count(*) FROM vector_entries ve
            LEFT JOIN episodes e ON ve.target_type = 'episode' AND e.id = ve.target_id
            LEFT JOIN semantic_memories s ON ve.target_type = 'semantic' AND s.id = ve.target_id
            WHERE ve.active = 1
              AND ((ve.target_type = 'episode' AND e.deleted = 0)
                OR (ve.target_type = 'semantic' AND s.deleted = 0 AND s.status = 'confirmed'))
              AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.vec_id = ve.vec_id)
          `).pluck().get()
        : 0;
      if (semCount >= expectedSemantics && pendingVec === 0) return;
      assert.ok(performance.now() < deadline,
        `Index not ready: semantics=${semCount}/${expectedSemantics}, pendingVectors=${pendingVec}`);
    } finally { db.close(); }
    await wait(15);
  }
}

async function run(fixture, dataDir, embedding) {
  const registry = new BotRegistry();
  const factByTag = new Map();
  let tagSeq = 0;

  const fakeModel = await modelServer();
  const extractor = fakeModel.extract((body) => {
    const { systemPrompt: sys, userPrompt } = prompts(body);
    if (sys.includes('语义记忆与语义图谱提炼器')) {
      const parsed = JSON.parse(userPrompt);
      const match = /#tag(\d+)/.exec(parsed.targetEpisode?.summary ?? '');
      if (!match) return JSON.stringify({ semantics: [], graphEdges: [] });
      const entry = factByTag.get(match[1]);
      if (!entry) return JSON.stringify({ semantics: [], graphEdges: [] });
      return JSON.stringify({
        semantics: [{
          category: 'domain_fact',
          subCategory: null,
          subjectId: null,
          statement: entry.text,
          certainty: 'explicit',
          temporalType: entry.expired ? 'transient' : 'permanent',
          validUntil: entry.expired ? '2023-11-14' : null,
        }],
        graphEdges: [],
      });
    }
    if (sys.includes('语义去重') || sys.includes('裁决')) {
      const parsed = JSON.parse(userPrompt);
      return JSON.stringify({
        semanticDecisions: (parsed.semanticCandidates ?? []).map(item => ({
          index: item.index,
          action: 'ADD',
          targetId: null,
          content: null,
        })),
        graphDecisions: [],
      });
    }
    // Stage 1: parse compact JSONL lines for `fixture:<tag>` seed messages.
    const episodes = [];
    for (const line of userPrompt.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let row;
      try { row = JSON.parse(trimmed); } catch { continue; }
      const tagMatch = /^fixture:(\d+)$/.exec(row.text ?? '');
      if (!tagMatch) continue;
      episodes.push({
        topic: '归档',
        summary: `归档条目 #tag${tagMatch[1]}`,
        outcome: 'resolved',
        salienceScore: 4,
        eventDateStart: '2026-12-08',
        eventDateEnd: '2026-12-08',
        participantIds: [row.uid ?? '200'],
        sourceMessageIds: [row.id],
      });
    }
    return JSON.stringify({ episodes });
  }, 'test-extractor');

  await registry.init(dataDir, {
    collection: {},
    ...(embedding && { embedding: embedding.config }),
    triggers: {
      pollIntervalMs: 5,
      recallGracePeriodMs: 0,
      groupMsgThreshold: 1,
      minGroupExtractCooldownMs: 0,
      extractOverlapMessages: 0,
      groupMaxBatchMessages: 1,
    },
    reflection: { enabled: false },
    extractorLlm: {
      mode: extractor.mode,
      baseUrl: extractor.baseUrl,
      model: extractor.model,
    },
  });

  try {
    const engine = await openTestEngine(registry, bot);
    const ctx = chatId => registry.createAccessContext(bot, {
      chatId, requesterId: '100', messageType: 'group',
      role: 'user', capabilities: ['read_memory', 'read_raw_episode'],
    });
    const now = Date.now() - 10_000;
    let seq = 0;
    const event = (message, { user = '100', chat = '10', age = 0 } = {}) => ({
      platform, post_type: 'message', message_type: 'group',
      self_id: bot.accountId, group_id: chat, user_id: user, time: now - age + ++seq, message_id: String(seq), message,
    });
    const ingest = async row => assert.equal((await engine.handleOneBotEvent(row)).persisted, true);

    const localFacts = [
      ...fixture.want.map(text => ({ text, expired: false })),
      ...(fixture.extra ?? []).map(text => ({ text, expired: false })),
      ...(fixture.expired ?? []).map(text => ({ text, expired: true })),
    ];
    const hiddenFacts = (fixture.hidden ?? []).map(text => ({ text, expired: false }));
    for (const [chat, facts] of [['10', localFacts], ['11', hiddenFacts]]) {
      for (const entry of facts) {
        const tag = String(++tagSeq);
        factByTag.set(tag, entry);
        await ingest(event(`fixture:${tag}`, { user: '200', chat, age: 8 * hour }));
      }
    }
    await waitForSeeded(dataDir, localFacts.length + hiddenFacts.length, Boolean(embedding));

    let replyId;
    const factIds = new Set((await engine.fetchRecentEpisodes(ctx('10'), { limit: lookupLimit })).map(row => row.messageId));
    // Keep the raw evidence outside the source scan, so query construction cannot see the answers.
    for (let i = 0; i < lookupLimit; i++) await ingest(event('群友日常签到。', { user: '103', age: 4 * hour }));
    for (const item of fixture.prior ?? []) {
      const row = event(item.text, item);
      await ingest(row);
      if (item.reply) replyId = row.message_id;
      if (item.recalled) {
        await engine.handleOneBotEvent({
          platform, post_type: 'notice', notice_type: 'group_recall', self_id: bot.accountId,
          group_id: row.group_id, message_id: row.message_id,
        });
      }
    }
    const turn = event([
      ...(replyId ? [{ type: 'reply', data: { id: replyId } }] : []),
      ...(fixture.mentions ?? []).map(qq => ({ type: 'at', data: { qq } })),
      { type: 'text', data: { text: fixture.current } },
    ]);
    await ingest(turn);
    const prior = (await engine.fetchRecentEpisodes(ctx('10'), { limit: lookupLimit + 1 }))
      .filter(row => row.messageId !== turn.message_id);
    assert.ok(prior.every(row => row.chatId === '10' && row.timestamp <= turn.time && !factIds.has(row.messageId)));

    const rows = [];
    for (const arm of arms) {
      const prepared = await engine.prepareTurnContext(ctx('10'), {
        mode: 'auto_recall',
        turn: { messageId: turn.message_id, message: turn.message },
      });
      const candidates = prepared.memoryCandidates
        .slice(0, arm.injectionLimit)
        .map(hit => hit.content);
      assert.ok(!candidates.some(text => fixture.hidden?.includes(text)), 'Cross-chat candidate reached injection');
      assert.ok(!candidates.some(text => fixture.expired?.includes(text)), 'Expired candidate reached injection');
      const matched = fixture.want.filter(text => candidates.includes(text)).length;
      rows.push({
        arm: arm.name,
        candidates,
        matched,
        required: fixture.want.length,
        extra: candidates.filter(text => !fixture.want.includes(text)).length,
        ...(extended && { candidateChars: candidates.reduce((total, text) => total + text.length, 0) }),
      });
    }
    return { case: fixture.name, rows };
  } finally {
    await registry.shutdownAll();
    await fakeModel.close();
  }
}

const parent = realpathSync(tmpdir());
const root = mkdtempSync(join(parent, 'isla-window-eval-'));
let embedding;
try {
  if (extended) embedding = await startWindowEmbedding();
  const byCase = [];
  const fixtures = extended ? [...cases, ...extendedCases] : cases;
  for (const [i, fixture] of fixtures.entries()) byCase.push(await run(fixture, join(root, `${i}`), embedding));
  const summary = arms.map(arm => {
    const rows = byCase.map(result => result.rows.find(row => row.arm === arm.name));
    const positives = rows.filter(row => row.required > 0);
    const sum = key => rows.reduce((n, row) => n + row[key], 0);
    return {
      arm: arm.name,
      allEvidenceCases: positives.filter(row => row.matched === row.required).length,
      positiveCases: positives.length,
      matchedEvidence: sum('matched'),
      requiredEvidence: sum('required'),
      extraCandidates: sum('extra'),
      negativeCasesWithCandidates: rows.filter(row => !row.required && row.extra > 0).length,
      ...(extended && { totalCandidateChars: sum('candidateChars') }),
    };
  });
  console.log(JSON.stringify({
    mode: extended ? 'auto-recall-with-loopback-embedding-stub' : 'auto-recall-fts-only',
    summary, byCase,
  }, null, 2));
} finally {
  await embedding?.close();
  const resolved = realpathSync(root);
  assert.ok(dirname(resolved) === parent && /^isla-window-eval-[a-z0-9]+$/i.test(resolved.slice(parent.length + 1)));
  rmSync(resolved, { recursive: true });
}
