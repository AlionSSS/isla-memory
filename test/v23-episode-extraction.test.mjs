import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatLocalDate, parseCalendarDate } from '../dist/common/time-format.js';
import { mergeConfig, resolveEpisodeModel } from '../dist/config/config.js';
import {
  createEpisodeProcessor, resolveWindowPolicy, sliceHistoricalRows,
} from '../dist/extraction/episode-extraction.js';
import { createExtractionPipeline } from '../dist/extraction/pipeline.js';
import { createVectorIndex } from '../dist/vectors/vector-index.js';
import { openMemoryDb } from '../dist/storage/db.js';

function withTempDb(fn) {
  return async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'isla-v23-ep-'));
    const db = openMemoryDb(dir, 'NORMAL');
    try {
      await fn(t, db, dir);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function seedRaw(db, {
  scope = 'group',
  chatId = 'g1',
  messageId,
  userId = 'u1',
  displayName = '成员A',
  content = 'hello',
  isSelf = 0,
  timestamp,
  recalled = 0,
  senderRole = null,
  replyToId = null,
  eventType = 'msg',
  noticeEvent = null,
}) {
  const res = db.prepare(`
    INSERT INTO raw_episodes(
      scope, chat_id, message_id, user_id, display_name, content, is_self, timestamp,
      recalled, sender_role, reply_to_id, event_type, notice_event
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    scope, chatId, messageId, userId, displayName, content, isSelf, timestamp,
    recalled, senderRole, replyToId, eventType, noticeEvent,
  );
  db.prepare(`
    INSERT INTO extraction_cursors(scope, chat_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(scope, chat_id) DO NOTHING
  `).run(scope, chatId, timestamp);
  return Number(res.lastInsertRowid);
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

test('differentiated DM vs Group windowing, grace period, cooldown and historical slicer', withTempDb(async (t, db) => {
  const dmPolicy = resolveWindowPolicy('private');
  const grpPolicy = resolveWindowPolicy('group');

  assert.equal(dmPolicy.msgThreshold, 20);
  assert.equal(dmPolicy.idleTimeoutMs, 900_000);
  assert.equal(dmPolicy.maxBatchMessages, 40);
  assert.equal(dmPolicy.overlapMessages, 5);
  assert.equal(dmPolicy.cooldownMs, 0);

  assert.equal(grpPolicy.msgThreshold, 50);
  assert.equal(grpPolicy.idleTimeoutMs, 720_000);
  assert.equal(grpPolicy.maxBatchMessages, 80);
  assert.equal(grpPolicy.overlapMessages, 5);
  assert.equal(grpPolicy.cooldownMs, 180_000);

  const llm = await startMockLlm(t, () => ({ episodes: [] }));
  const cfg = await mergeConfig({}, {
    episodeLlm: { mode: 'openai_compatible', baseUrl: llm.baseUrl, model: 'test-ep' },
  });
  const pipeline = createExtractionPipeline({ db, getConfig: () => cfg });
  const signal = new AbortController().signal;

  // Seed 25 DM messages at t0..t0+25s
  const t0 = Date.parse('2026-12-08T10:00:00+08:00');
  for (let i = 1; i <= 25; i++) {
    seedRaw(db, { scope: 'private', chatId: 'u1', messageId: `dm_${i}`, userId: 'u1', content: `m${i}`, timestamp: t0 + i * 1_000 });
  }

  // Within 3-minute recall grace period: 0 eligible rows
  assert.equal(await pipeline.runStage('episode', signal, t0 + 60_000), undefined);
  assert.equal(llm.requests.length, 0);

  // Just past grace period for first 20 messages (t0 + 20s + 180s = t0 + 200s): triggers on 20-msg threshold
  const dmStats = await pipeline.runStage('episode', signal, t0 + 200_000);
  assert.ok(dmStats?.committed);
  assert.equal(llm.requests.length, 1);
  const dmLines = llm.requests[0].messages[1].content.split('\n').filter((line) => line.startsWith('{'));
  assert.equal(dmLines.length, 20);
  assert.equal(dmLines.some((line) => line.includes('"ctx":true')), false);

  // Group chat: 10 messages do not trigger until 12 min idle; cooldown blocks within 3 min
  for (let i = 1; i <= 10; i++) {
    seedRaw(db, { scope: 'group', chatId: 'g1', messageId: `g_${i}`, userId: 'u1', content: `gm${i}`, timestamp: t0 + i * 1_000 });
  }
  assert.equal(await pipeline.runStage('episode', signal, t0 + 600_000), undefined); // 10m < 12m (DM also < 15m idle)
  const grpStats = await pipeline.runStage('episode', signal, t0 + 10_000 + 720_000);
  assert.ok(grpStats?.committed);
  assert.equal(llm.requests.length, 2);
  const grpLines = llm.requests[1].messages[1].content.split('\n').filter((line) => line.startsWith('{'));
  assert.equal(grpLines.length, 10);

  // Cooldown active: seed another batch of group messages, set last_extract_at 60s ago (< 180s cooldown)
  const tCool = t0 + 10_000 + 720_000;
  seedRaw(db, { scope: 'group', chatId: 'g1', messageId: 'g_11', userId: 'u1', content: 'gm11', timestamp: tCool - 720_000 });
  db.prepare('UPDATE extraction_cursors SET last_extract_at = ? WHERE scope = ? AND chat_id = ?')
    .run(tCool - 60_000, 'group', 'g1');
  assert.equal(await pipeline.runStage('episode', signal, tCool), undefined);

  // Historical slicer splits strictly by timestamp gap & carries 5-row overlap
  const histRows = [];
  for (let i = 0; i < 8; i++) {
    histRows.push({
      rowid: i + 1, messageId: `h_${i + 1}`, scope: 'group', chatId: 'g2', userId: 'u1',
      displayName: 'A', content: `c${i}`, isSelf: 0,
      timestamp: i < 6 ? t0 + i * 10_000 : t0 + 60_000 + 800_000 + (i - 6) * 10_000,
      senderRole: null, replyToId: null, eventType: 'msg', noticeEvent: null,
    });
  }
  const slices = sliceHistoricalRows(histRows, grpPolicy);
  assert.equal(slices.length, 2);
  assert.equal(slices[0].newRows.length, 6);
  assert.equal(slices[0].overlap.length, 0);
  assert.equal(slices[1].newRows.length, 2);
  assert.equal(slices[1].overlap.length, 5);
  assert.equal(slices[1].overlap[0].messageId, 'h_2');
}));

test('3-tier noise gate, cross-midnight calendar dates, FTS5, vector_entries and vector indexing', withTempDb(async (t, db) => {

  const t1 = Date.parse('2026-12-08T23:50:00+08:00');
  const t2 = Date.parse('2026-12-09T00:15:00+08:00');
  const t3 = Date.parse('2026-12-09T00:18:00+08:00');

  // Seed prior batch messages (one recalled, one active) to verify cross-batch reply safety & ctx overlap
  seedRaw(db, { scope: 'group', chatId: 'g1', messageId: 'm_old_rec', userId: 'u9', displayName: '撤回人', content: '绝密撤回正文', timestamp: t1 - 600_000, recalled: 1 });
  const rOld = seedRaw(db, { scope: 'group', chatId: 'g1', messageId: 'm_old_ok', userId: 'u2', displayName: '老李', content: '昨天压测内存飙到 3.8G', timestamp: t1 - 300_000 });
  db.prepare('UPDATE extraction_cursors SET last_extracted_rowid = ? WHERE scope = ? AND chat_id = ?').run(rOld, 'group', 'g1');

  // Seed new batch across midnight with image + cross-batch replies
  const r1 = seedRaw(db, {
    scope: 'group', chatId: 'g1', messageId: 'm1', userId: 'u1', displayName: '运维老张',
    senderRole: 'admin', replyToId: 'm_old_rec', content: '[reply:m_old_rec] 收到', timestamp: t1,
  });
  const r2 = seedRaw(db, {
    scope: 'group', chatId: 'g1', messageId: 'm2', userId: 'u1', displayName: '运维老张',
    senderRole: 'admin', replyToId: 'm_old_ok', content: '[reply:m_old_ok] 刚把 Redis 配额调到 4G [image]', timestamp: t2,
  });
  seedRaw(db, {
    scope: 'group', chatId: 'g1', messageId: 'm3', userId: 'u3', displayName: '小王',
    content: '666 表情刷屏', timestamp: t3,
  });
  // Attach 1 local image to m2
  db.prepare('INSERT INTO raw_images(raw_rowid, ordinal, media_type, bytes, sha256, data) VALUES (?, 0, ?, ?, ?, ?)')
    .run(r2, 'image/png', 8, 'deadbeef', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));

  const mock = await startMockLlm(t, () => ({
    episodes: [
      {
        topic: '纯刷屏噪音',
        summary: '小王发了 666',
        outcome: 'casual',
        salienceScore: 0,
        eventDateStart: '2026-12-09',
        eventDateEnd: '2026-12-09',
        participantIds: ['u3'],
        sourceMessageIds: ['m3'],
      },
      {
        topic: '跨午夜简短寒暄',
        summary: '2026-12-08 晚间运维老张回应了一条历史消息。',
        outcome: 'casual',
        salienceScore: 2,
        eventDateStart: '2026-02-30', // invalid date -> must fall back to local date of m1/m2
        eventDateEnd: null,
        participantIds: ['u1', 'u_fake_999'],
        sourceMessageIds: ['m1', 'm2'],
      },
      {
        topic: 'Redis 内存配额扩容',
        summary: '2026-12-09 凌晨运维老张将测试环境 Redis 容器内存配额调大至 4G。',
        outcome: 'resolved',
        salienceScore: 4,
        eventDateStart: '2026-12-09',
        eventDateEnd: '2026-12-09',
        participantIds: ['u1', 'u2'],
        sourceMessageIds: ['m_old_ok', 'm2'], // includes ctx row m_old_ok -> filtered out, m2 kept
      },
    ],
  }));

  const config = mergeConfig({}, {
    retrieval: { annIndex: 'disabled' },
    episodeLlm: { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'ep-fast', useStrictJsonSchema: true },
    extractorLlm: { mode: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'fallback-should-not-run' },
    extractionImages: { enabled: true, maxPerBatch: 4 },
    triggers: { groupMsgThreshold: 3, recallGracePeriodMs: 0, minGroupExtractCooldownMs: 0 },
    embedding: {
      mode: 'custom_provider',
      fingerprint: 'ep-vec-test',
      dimensions: 256,
      destination: 'local',
      async embedBatch(texts) {
        return texts.map(() => new Array(256).fill(0.5));
      },
    },
  });

  assert.equal(resolveEpisodeModel(config)?.model, 'ep-fast');

  const pipeline = createExtractionPipeline({ db, getConfig: () => config });
  const stats = await pipeline.runStage('episode', new AbortController().signal, t3 + 1_000);
  assert.ok(stats);
  assert.equal(stats.committed, true);
  assert.equal(stats.persistedIds.length, 2);
  assert.equal(stats.lowSalienceCount, 1);
  assert.equal(stats.highSalienceCount, 1);
  assert.equal(stats.droppedCount, 1);

  // Verify LLM request payload: Compact JSONL + image + NO recalled text leak
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].model, 'ep-fast');
  const userContent = mock.requests[0].messages[1].content;
  assert.ok(Array.isArray(userContent), 'Expected multimodal content parts');
  const promptText = userContent[0].text;
  assert.ok(promptText.includes('"time":"2026-12-08T23:50:00+08:00 Tuesday"'));
  assert.ok(promptText.includes('"imgs":1'));
  assert.ok(promptText.includes('"ctx":true'));
  assert.ok(promptText.includes('昨天压测内存飙到 3.8G'), 'Non-recalled cross-batch reply should include text');
  assert.ok(!promptText.includes('绝密撤回正文'), 'Recalled message text must NEVER leak');

  // Verify persisted episodes
  const rows = db.prepare('SELECT * FROM episodes ORDER BY salience_score ASC').all();
  assert.equal(rows.length, 2);

  // Low salience (score 2): cross-midnight fallback dates & semantic_processed = 1
  const low = rows[0];
  assert.equal(low.salience_score, 2);
  assert.equal(low.semantic_processed, 1);
  assert.equal(low.event_date_start, '2026-12-08');
  assert.equal(low.event_date_end, '2026-12-09');
  const lowParts = db.prepare('SELECT user_id FROM episode_participants WHERE episode_id = ?').pluck().all(low.id);
  assert.deepEqual(lowParts, ['u1']); // u_fake_999 dropped!

  // High salience (score 4): semantic_processed = 0, ctx row excluded from episode_sources, u2 grounded via reply target
  const high = rows[1];
  assert.equal(high.salience_score, 4);
  assert.equal(high.semantic_processed, 0);
  const highSources = db.prepare('SELECT message_id FROM episode_sources WHERE episode_id = ?').pluck().all(high.id);
  assert.deepEqual(highSources, ['m2']);
  const highParts = db.prepare('SELECT user_id FROM episode_participants WHERE episode_id = ? ORDER BY user_id').pluck().all(high.id);
  assert.deepEqual(highParts, ['u1', 'u2']);

  // Verify FTS5 search hits newly persisted episode
  const ftsHits = db.prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'redis'").all();
  assert.equal(ftsHits.length, 1);

  // Verify vector_entries created and vector-index worker embeds them
  const vecEntries = db.prepare("SELECT * FROM vector_entries WHERE target_type = 'episode' AND active = 1").all();
  assert.equal(vecEntries.length, 2);

  const vecIndex = createVectorIndex(db, () => config);
  vecIndex.reconfigure();
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const count = db.prepare('SELECT count(*) FROM memory_vectors').pluck().get();
    if (count === 2) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  vecIndex.stop();
  assert.equal(db.prepare('SELECT count(*) FROM memory_vectors').pluck().get(), 2);

  // Cursor advanced & skipped_count recorded
  const cursor = db.prepare('SELECT last_extracted_rowid, skipped_count FROM extraction_cursors WHERE scope = ? AND chat_id = ?')
    .get('group', 'g1');
  assert.ok(cursor.last_extracted_rowid > r1);
  assert.equal(cursor.skipped_count, 1);
}));

test('hallucinated sourceMessageIds abort batch without advancing cursor; ctx-only, bot-only and forgotten episodes are dropped', withTempDb(async (t, db) => {

  const t0 = Date.parse('2026-12-08T12:00:00+08:00');
  const rOld = seedRaw(db, { scope: 'private', chatId: 'u1', messageId: 'm0', userId: 'u1', content: '旧上下文', timestamp: t0 - 60_000 });
  db.prepare('UPDATE extraction_cursors SET last_extracted_rowid = ? WHERE scope = ? AND chat_id = ?').run(rOld, 'private', 'u1');

  const r1 = seedRaw(db, { scope: 'private', chatId: 'u1', messageId: 'm1', userId: 'bot', displayName: 'Isla', content: '机器人发言', isSelf: 1, timestamp: t0 });
  const r2 = seedRaw(db, { scope: 'private', chatId: 'u1', messageId: 'm2', userId: 'u1', displayName: '小明', content: '我住在秘密地址', timestamp: t0 + 1_000 });

  // Add a forget tombstone covering m2
  db.prepare(`
    INSERT INTO forget_tombstones(scope, chat_id, target_user_id, keyword, created_at, through_rowid)
    VALUES ('private', 'u1', 'u1', '秘密地址', ?, ?)
  `).run(t0 + 2_000, r2);

  const loadRows = (whereSql, ...params) => db.prepare(`
    SELECT rowid, message_id AS messageId, scope, chat_id AS chatId, user_id AS userId,
      display_name AS displayName, content, is_self AS isSelf, timestamp, recalled,
      sender_role AS senderRole, reply_to_id AS replyToId, event_type AS eventType, notice_event AS noticeEvent
    FROM raw_episodes WHERE ${whereSql} ORDER BY rowid ASC
  `).all(...params);
  const batch = {
    cursor: { scope: 'private', chatId: 'u1', lastRowid: rOld, lastExtractAt: 0, epoch: 0 },
    overlap: loadRows('rowid = ?', rOld),
    newRows: loadRows('rowid > ?', rOld),
  };
  const processor = createEpisodeProcessor(db);

  // 1a. extractBatch rejects hallucinated messageId before commit so callers can retry
  const badLlm = await startMockLlm(t, () => ({
    episodes: [{
      topic: '编造',
      summary: '编造的事件',
      outcome: 'casual',
      salienceScore: 4,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: ['u1'],
      sourceMessageIds: ['nonexistent_msg_id'],
    }],
  }));
  await assert.rejects(
    () => processor.extractBatch(batch, {
      model: { mode: 'openai_compatible', baseUrl: badLlm.baseUrl, model: 'test-ep' },
      signal: new AbortController().signal,
    }),
    /unknown messageId/i,
  );

  // 1b. Fabricated messageId in commitBatch must also throw and keep cursor at rOld
  assert.throws(() => processor.commitBatch(batch, [{
    topic: '编造',
    summary: '编造的事件',
    outcome: 'casual',
    salienceScore: 4,
    eventDateStart: '2026-12-08',
    eventDateEnd: '2026-12-08',
    participantIds: ['u1'],
    sourceMessageIds: ['nonexistent_msg_id'],
  }]), /unknown messageId/i);
  assert.equal(
    db.prepare('SELECT last_extracted_rowid FROM extraction_cursors WHERE scope = ? AND chat_id = ?').pluck().get('private', 'u1'),
    rOld,
  );

  // 2. ctx-only, bot-only, and forget-tombstoned episodes are all safely dropped, advancing cursor
  const stats = processor.commitBatch(batch, [
    {
      topic: '只引用ctx',
      summary: '不该落盘',
      outcome: 'casual',
      salienceScore: 4,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: ['u1'],
      sourceMessageIds: ['m0'],
    },
    {
      topic: '纯Bot自言自语',
      summary: '不该落盘',
      outcome: 'casual',
      salienceScore: 4,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: [],
      sourceMessageIds: ['m1'],
    },
    {
      topic: '已遗忘话题',
      summary: '小明说自己住在秘密地址',
      outcome: 'casual',
      salienceScore: 5,
      eventDateStart: '2026-12-08',
      eventDateEnd: '2026-12-08',
      participantIds: ['u1'],
      sourceMessageIds: ['m2'],
    },
  ]);
  assert.equal(stats.committed, true);
  assert.equal(stats.persistedIds.length, 0);
  assert.equal(stats.droppedCount, 3);
  assert.equal(db.prepare('SELECT count(*) FROM episodes').pluck().get(), 0);
  assert.equal(
    db.prepare('SELECT last_extracted_rowid FROM extraction_cursors WHERE scope = ? AND chat_id = ?').pluck().get('private', 'u1'),
    r2,
  );
  assert.ok(r1 < r2);
}));

test('formatLocalDate and parseCalendarDate handle time zones and leap years accurately', () => {
  assert.equal(formatLocalDate(Date.parse('2026-12-08T16:30:00Z'), 'Asia/Shanghai'), '2026-12-09');
  assert.equal(formatLocalDate(Date.parse('2026-12-08T15:59:59Z'), 'Asia/Shanghai'), '2026-12-08');
  assert.equal(parseCalendarDate('2024-02-29'), '2024-02-29');
  assert.equal(parseCalendarDate('2026-02-29'), null);
  assert.equal(parseCalendarDate('not-a-date'), null);
});
