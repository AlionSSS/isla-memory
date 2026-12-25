import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccessAuthority } from '../dist/common/access.js';
import { stripNameFacetPrefix } from '../dist/common/text.js';
import { mergeConfig } from '../dist/config/config.js';
import { createEngine } from '../dist/engine/engine.js';
import { SEMANTIC_FACETS } from '../dist/common/facet-meta.js';
import { createReflectionProcessor } from '../dist/extraction/global-reflection.js';
import { parseSemanticCoreFields } from '../dist/extraction/model-parse.js';
import { globalReflectionSchema } from '../dist/extraction/reflection-model.js';
import { createSemanticProcessor } from '../dist/extraction/semantic-extraction.js';
import { parseSemanticExtract, semanticExtractSchema } from '../dist/extraction/semantic-model.js';
import { createMemoryStore } from '../dist/storage/memory-store.js';
import { openMemoryDb } from '../dist/storage/db.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-v28-facet-'));
}

test('semantic-store persists and reads facet across ADD, UPDATE (supersede), and MERGE', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const store = createMemoryStore(db);
    const now = 1_796_600_000_000;

    // Seed two episodes so semantic_sources foreign keys work cleanly.
    const insertEp = db.prepare(`
      INSERT INTO episodes(
        id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
        topic, summary, summary_segmented, outcome, salience_score, created_at
      ) VALUES (?, 'dm', 'u1', ?, ?, ?, ?, 'chat', 'summary', 'summary', 'casual', 3, ?)
    `);
    insertEp.run('ep_1', '2026-12-08', '2026-12-08', now, now, now);
    insertEp.run('ep_2', '2026-12-09', '2026-12-09', now + 86_400_000, now + 86_400_000, now + 86_400_000);

    // 1. ADD with facet and without facet
    const legacyLoc = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      content: '常住北京',
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_1', evidenceDay: '2026-12-08', endTs: now }],
      now,
    });
    assert.equal(legacyLoc.applied, true);
    assert.equal(store.getSemantic(legacyLoc.id)?.facet, null);

    const withFacet = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'occupation',
      content: '后端开发工程师',
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_1', evidenceDay: '2026-12-08', endTs: now }],
      now,
    });
    assert.equal(withFacet.applied, true);
    assert.equal(store.getSemantic(withFacet.id)?.facet, 'occupation');

    // 2. UPDATE (supersede): legacy facet=null row superseded by new row carrying facet='location'
    const updated = store.supersedeSemantic(legacyLoc.id, {
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      facet: 'location',
      content: '已搬到上海常住',
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_2', evidenceDay: '2026-12-09', endTs: now + 86_400_000 }],
      now: now + 86_400_000,
    });
    assert.equal(updated.applied, true);
    assert.equal(store.getSemantic(legacyLoc.id)?.status, 'superseded');
    assert.equal(store.getSemantic(updated.newId)?.facet, 'location');

    // 3. MERGE: two confirmed rows merged into one carrying facet
    const extraLoc = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      facet: 'location',
      content: '住在上海浦东',
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_2', evidenceDay: '2026-12-09', endTs: now + 86_400_000 }],
      now: now + 86_400_000,
    });
    assert.equal(extraLoc.applied, true);

    const merged = store.mergeSemantics([updated.newId, extraLoc.id], {
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      facet: 'location',
      content: '常住上海浦东',
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [],
      now: now + 100_000_000,
    });
    assert.equal(merged.applied, true);
    assert.equal(store.getSemantic(merged.newId)?.facet, 'location');
    assert.equal(store.getSemantic(updated.newId)?.status, 'superseded');
    assert.equal(store.getSemantic(extraLoc.id)?.status, 'superseded');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSemanticCoreFields enforces auto-correction, unknown/scope downgrade, and transient guardrails', () => {
  const tz = 'Asia/Shanghai';

  // Guardrail 1: auto-correct mismatched subCategory using FACET_META
  const corrected = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'location',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'group' },
  );
  assert.ok(corrected);
  assert.equal(corrected.category, 'user_profile');
  assert.equal(corrected.subCategory, 'personal_fact');
  assert.equal(corrected.facet, 'location');

  // Guardrail 1b: auto-correct missing subCategory when valid user_profile facet is present
  const filledSub = parseSemanticCoreFields(
    {
      category: 'user_profile',
      facet: 'occupation',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'dm' },
  );
  assert.ok(filledSub);
  assert.equal(filledSub.subCategory, 'identity');
  assert.equal(filledSub.facet, 'occupation');

  // Guardrail 2a: unknown facet degrades silently to null without dropping the item
  const unknownFacet = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'preference',
      facet: 'hobby',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'group' },
  );
  assert.ok(unknownFacet);
  assert.equal(unknownFacet.category, 'user_profile');
  assert.equal(unknownFacet.subCategory, 'preference');
  assert.equal(unknownFacet.facet, null);

  // Guardrail 2b: group_role in dm degrades silently to null; in group it is kept
  const dmGroupRole = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'group_role',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'dm' },
  );
  assert.ok(dmGroupRole);
  assert.equal(dmGroupRole.category, 'user_profile');
  assert.equal(dmGroupRole.subCategory, 'identity');
  assert.equal(dmGroupRole.facet, null);

  const grpGroupRole = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'group_role',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'group' },
  );
  assert.ok(grpGroupRole);
  assert.equal(grpGroupRole.facet, 'group_role');

  // Guardrail 2c: domain_fact with facet degrades facet to null without altering category
  const domainFacet = parseSemanticCoreFields(
    {
      category: 'domain_fact',
      facet: 'location',
      certainty: 'explicit',
      temporalType: 'permanent',
    },
    tz,
    { scopeType: 'group' },
  );
  assert.ok(domainFacet);
  assert.equal(domainFacet.category, 'domain_fact');
  assert.equal(domainFacet.subCategory, null);
  assert.equal(domainFacet.facet, null);

  // Guardrail 3: transient + non-transient facet (location) forced to null, while routine is kept
  const transientLocation = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'identity',
      facet: 'location',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'transient',
      validUntil: '2026-12-25',
    },
    tz,
    { scopeType: 'dm' },
  );
  assert.ok(transientLocation);
  assert.equal(transientLocation.subCategory, 'personal_fact');
  assert.equal(transientLocation.temporalType, 'transient');
  assert.equal(transientLocation.facet, null);

  const transientRoutine = parseSemanticCoreFields(
    {
      category: 'user_profile',
      subCategory: 'preference',
      facet: 'routine',
      subjectId: 'u1',
      certainty: 'explicit',
      temporalType: 'transient',
      validUntil: '2026-12-25',
    },
    tz,
    { scopeType: 'dm' },
  );
  assert.ok(transientRoutine);
  assert.equal(transientRoutine.temporalType, 'transient');
  assert.equal(transientRoutine.facet, 'routine');
});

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

function seedEpisode(db, { id, scopeType = 'dm', chatId = 'u1', day = '2026-12-10', ts, participants = ['u1'] }) {
  db.prepare(`
    INSERT INTO episodes(
      id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
      topic, summary, summary_segmented, outcome, salience_score, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, '日常', '测试摘要', '测试 摘要', 'casual', 4, ?)
  `).run(id, scopeType, chatId, day, day, ts, ts, ts);
  const rawScope = scopeType === 'dm' ? 'private' : 'group';
  for (const uid of participants) {
    db.prepare('INSERT OR IGNORE INTO episode_participants(episode_id, user_id) VALUES (?, ?)').run(id, uid);
    db.prepare(
      'INSERT OR IGNORE INTO chat_members(scope, chat_id, user_id, display_name, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(rawScope, chatId, uid, `用户_${uid}`, ts);
  }
}

function parseUserPrompt(reqBody) {
  const userMsg = reqBody.messages.find((m) => m.role === 'user');
  return JSON.parse(userMsg.content);
}

test('Task 3: semanticExtractSchema exposes 14 facets + null and parseSemanticExtract enforces dm scope guardrail', () => {
  const facetSchema = semanticExtractSchema.properties.semantics.items.properties.facet;
  assert.deepEqual(facetSchema.enum, [...SEMANTIC_FACETS, null]);

  const parsed = parseSemanticExtract(
    JSON.stringify({
      semantics: [
        {
          category: 'user_profile',
          subCategory: 'identity',
          facet: 'group_role',
          subjectId: 'u1',
          statement: '在本群担任管理员',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
        },
      ],
      graphEdges: [],
    }),
    'Asia/Shanghai',
    { scopeType: 'dm' },
  );
  assert.equal(parsed.semantics.length, 1);
  assert.equal(parsed.semantics[0].facet, null);
});

test('Task 3: single-value facet bypasses lexical/vector threshold, stays ahead of MATCH_TOP_K, and allows confirmed + tentative coexistence', async (t) => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = createMemoryStore(db);
  const processor = createSemanticProcessor(db);
  const baseTs = 1_796_700_000_000;

  seedEpisode(db, { id: 'ep_seed', scopeType: 'dm', chatId: 'u1', day: '2026-12-08', ts: baseTs });
  seedEpisode(db, { id: 'ep_move', scopeType: 'dm', chatId: 'u1', day: '2026-12-09', ts: baseTs + 86_400_000 });
  seedEpisode(db, { id: 'ep_tent', scopeType: 'dm', chatId: 'u1', day: '2026-12-10', ts: baseTs + 2 * 86_400_000 });

  // Seed 1 single-value location row with ZERO lexical overlap against the upcoming candidate ("搬去上海浦东了").
  const oldLoc = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'personal_fact',
    facet: 'location',
    content: '定居北京朝阳',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_seed', evidenceDay: '2026-12-08', endTs: baseTs }],
    now: baseTs,
  });
  assert.equal(oldLoc.applied, true);

  // Seed 6 high-lexical-overlap rows (facet=null) that would otherwise fill MATCH_TOP_K=5 and evict oldLoc.
  for (let i = 1; i <= 6; i += 1) {
    const r = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      facet: null,
      content: `搬去上海浦东了相关记录${i}`,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_seed', evidenceDay: '2026-12-08', endTs: baseTs + i * 1000 }],
      now: baseTs + i * 1000,
    });
    assert.equal(r.applied, true);
  }

  let resolvePayload1 = null;
  let resolvePayload2 = null;
  const mock = await startMockLlm(t, (body, callNo) => {
    if (callNo === 1) {
      return {
        semantics: [
          {
            category: 'user_profile',
            subCategory: 'personal_fact',
            facet: 'location',
            subjectId: 'u1',
            statement: '搬去上海浦东了',
            certainty: 'explicit',
            temporalType: 'permanent',
            validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    if (callNo === 2) {
      resolvePayload1 = parseUserPrompt(body);
      return {
        semanticDecisions: [{ index: 0, action: 'UPDATE', targetId: oldLoc.id, content: '现常住上海浦东' }],
        graphDecisions: [],
      };
    }
    if (callNo === 3) {
      return {
        semantics: [
          {
            category: 'user_profile',
            subCategory: 'personal_fact',
            facet: 'location',
            subjectId: 'u1',
            statement: '可能打算去深圳发展',
            certainty: 'inferred',
            temporalType: 'permanent',
            validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    resolvePayload2 = parseUserPrompt(body);
    return {
      semanticDecisions: [{ index: 0, action: 'ADD', targetId: null, content: null }],
      graphDecisions: [],
    };
  });

  const model = { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'test-model' };

  // 1. Explicit location change: must reach Resolve without vectorMatcher, with oldLoc at index 0.
  const stats1 = await processor.processEpisode('ep_move', {
    model,
    timeZone: 'Asia/Shanghai',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(stats1.processed, true);
  assert.equal(stats1.llmCalls, 2);
  assert.equal(stats1.updated, 1);
  assert.ok(resolvePayload1);
  assert.equal(resolvePayload1.semanticCandidates[0].candidate.facet, 'location');
  assert.equal(resolvePayload1.semanticCandidates[0].existing[0].id, oldLoc.id);
  assert.equal(resolvePayload1.semanticCandidates[0].existing[0].facet, 'location');
  assert.equal(resolvePayload1.semanticCandidates[0].existing.length, 5);
  assert.equal(store.getSemantic(oldLoc.id)?.status, 'superseded');

  // 2. Tentative location added alongside existing confirmed location: must not violate any DB constraint.
  const stats2 = await processor.processEpisode('ep_tent', {
    model,
    timeZone: 'Asia/Shanghai',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(stats2.processed, true);
  assert.equal(stats2.llmCalls, 2);
  assert.equal(stats2.resolvedAdded, 1);
  assert.ok(resolvePayload2);
  assert.equal(resolvePayload2.semanticCandidates[0].existing[0].facet, 'location');

  const activeLocations = db.prepare(`
    SELECT status, content, facet FROM semantic_memories
    WHERE deleted = 0 AND subject_id = 'u1' AND facet = 'location' AND status IN ('confirmed', 'tentative')
    ORDER BY status ASC
  `).all();
  assert.equal(activeLocations.length, 2);
  assert.deepEqual(activeLocations.map((r) => r.status), ['confirmed', 'tentative']);
});

test('Task 3: multi-value anchor facets (alias, external_account) pass up to 5 most recent same-facet rows to Resolve', async (t) => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = createMemoryStore(db);
  const processor = createSemanticProcessor(db);
  const baseTs = 1_796_800_000_000;

  seedEpisode(db, { id: 'ep_seed', scopeType: 'dm', chatId: 'u1', day: '2026-12-08', ts: baseTs });
  seedEpisode(db, { id: 'ep_new', scopeType: 'dm', chatId: 'u1', day: '2026-12-09', ts: baseTs + 86_400_000 });

  // Seed 6 external_account rows with zero lexical overlap against candidate "Steam: alpha_zero".
  const accountIds = [];
  for (let i = 1; i <= 6; i += 1) {
    const ts = baseTs + i * 10_000;
    const res = store.insertSemantic({
      scopeType: 'dm',
      chatId: 'u1',
      subjectId: 'u1',
      category: 'user_profile',
      subCategory: 'personal_fact',
      facet: 'external_account',
      content: `账号序号${i}`,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_seed', evidenceDay: '2026-12-08', endTs: ts }],
      now: ts,
    });
    assert.equal(res.applied, true);
    accountIds.push(res.id);
  }

  // Seed 1 alias row with zero lexical overlap against candidate "称呼：阿强".
  const aliasRes = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'identity',
    facet: 'alias',
    content: '称呼：老王',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_seed', evidenceDay: '2026-12-08', endTs: baseTs }],
    now: baseTs,
  });
  assert.equal(aliasRes.applied, true);

  let resolvePayload = null;
  const mock = await startMockLlm(t, (body, callNo) => {
    if (callNo === 1) {
      return {
        semantics: [
          {
            category: 'user_profile',
            subCategory: 'personal_fact',
            facet: 'external_account',
            subjectId: 'u1',
            statement: 'Steam: alpha_zero',
            certainty: 'explicit',
            temporalType: 'permanent',
            validUntil: null,
          },
          {
            category: 'user_profile',
            subCategory: 'identity',
            facet: 'alias',
            subjectId: 'u1',
            statement: '称呼：阿强',
            certainty: 'explicit',
            temporalType: 'permanent',
            validUntil: null,
          },
        ],
        graphEdges: [],
      };
    }
    resolvePayload = parseUserPrompt(body);
    return {
      semanticDecisions: [
        { index: 0, action: 'ADD', targetId: null, content: null },
        { index: 1, action: 'ADD', targetId: null, content: null },
      ],
      graphDecisions: [],
    };
  });

  const stats = await processor.processEpisode('ep_new', {
    model: { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'test-model' },
    timeZone: 'Asia/Shanghai',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(stats.processed, true);
  assert.equal(stats.llmCalls, 2);
  assert.equal(stats.resolvedAdded, 2);
  assert.ok(resolvePayload);

  const extCandidate = resolvePayload.semanticCandidates.find((c) => c.index === 0);
  const aliasCandidate = resolvePayload.semanticCandidates.find((c) => c.index === 1);
  assert.ok(extCandidate);
  assert.ok(aliasCandidate);

  // Only the 5 most recent external_account rows should enter similar (oldest accountIds[0] excluded).
  assert.equal(extCandidate.existing.length, 5);
  assert.equal(extCandidate.existing.some((e) => e.id === accountIds[0]), false);
  for (const id of accountIds.slice(1)) {
    assert.equal(extCandidate.existing.some((e) => e.id === id), true);
  }

  // Alias row should also enter similar despite zero lexical overlap.
  assert.equal(aliasCandidate.existing.length, 1);
  assert.equal(aliasCandidate.existing[0].id, aliasRes.id);
  assert.equal(aliasCandidate.existing[0].facet, 'alias');
});

test('Task 4: global reflection exposes facet in ReflectionSemanticView and persists guarded facets for newSemantics and merges', async (t) => {
  // Schema exposes all 14 facets + null on both newSemantics and merges.
  assert.deepEqual(
    globalReflectionSchema.properties.newSemantics.items.properties.facet.enum,
    [...SEMANTIC_FACETS, null],
  );
  assert.deepEqual(
    globalReflectionSchema.properties.merges.items.properties.facet.enum,
    [...SEMANTIC_FACETS, null],
  );

  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = createMemoryStore(db);
  const reflection = createReflectionProcessor(db);
  const baseTs = 1_796_900_000_000;

  seedEpisode(db, { id: 'ep_r1', scopeType: 'dm', chatId: 'u1', day: '2026-12-08', ts: baseTs });
  seedEpisode(db, { id: 'ep_r2', scopeType: 'dm', chatId: 'u1', day: '2026-12-09', ts: baseTs + 86_400_000 });

  // Two unlocked confirmed single-value `location` records + one tentative `occupation` record.
  const loc1 = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'personal_fact',
    facet: 'location',
    content: '常住上海',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-08', endTs: baseTs }],
    now: baseTs,
  });
  const loc2 = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'personal_fact',
    facet: 'location',
    content: '住在上海徐汇区',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_r2', evidenceDay: '2026-12-09', endTs: baseTs + 86_400_000 }],
    now: baseTs + 86_400_000,
  });
  const tentOcc = store.insertSemantic({
    scopeType: 'dm',
    chatId: 'u1',
    subjectId: 'u1',
    category: 'user_profile',
    subCategory: 'identity',
    facet: 'occupation',
    content: '可能是前端工程师',
    certainty: 'inferred',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_r1', evidenceDay: '2026-12-08', endTs: baseTs }],
    now: baseTs,
  });
  assert.equal(loc1.applied && loc2.applied && tentOcc.applied, true);

  let reflectionPayload = null;
  const mock = await startMockLlm(t, (body) => {
    reflectionPayload = parseUserPrompt(body);
    return {
      newSemantics: [
        {
          // Deliberately mismatched subCategory='identity' with facet='routine' -> guardrail auto-corrects to preference.
          category: 'user_profile',
          subCategory: 'identity',
          facet: 'routine',
          subjectId: 'u1',
          statement: '经常在深夜 11 点后聊天',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
          sourceEpisodeIds: ['ep_r1', 'ep_r2'],
        },
        {
          // DM scene with group_role -> guardrail degrades facet to null without dropping the item.
          category: 'user_profile',
          subCategory: 'identity',
          facet: 'group_role',
          subjectId: 'u1',
          statement: '自称团队负责人',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
          sourceEpisodeIds: ['ep_r2'],
        },
      ],
      tentativeDecisions: [],
      merges: [
        {
          supersededIds: [loc1.id, loc2.id],
          mergedContent: '现常住上海徐汇区',
          category: 'user_profile',
          subCategory: 'identity', // guardrail auto-corrects to personal_fact via facet='location'
          facet: 'location',
          subjectId: 'u1',
          temporalType: 'permanent',
          validUntil: null,
        },
      ],
      expireTransientIds: [],
    };
  });

  const episodeRows = db.prepare(`
    SELECT rowid, id, scope_type AS scopeType, chat_id AS chatId,
      event_date_start AS eventDateStart, event_date_end AS eventDateEnd,
      start_ts AS startTs, end_ts AS endTs, topic, summary, outcome, salience_score AS salienceScore
    FROM episodes WHERE id IN ('ep_r1', 'ep_r2') ORDER BY rowid ASC
  `).all();

  const stats = await reflection.reflectChunk('dm', 'u1', episodeRows, {
    model: { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'test-model' },
    timeZone: 'Asia/Shanghai',
    referenceNow: baseTs + 2 * 86_400_000,
    signal: AbortSignal.timeout(5000),
  });

  assert.equal(stats.reflected, true);
  assert.equal(stats.newSemanticsCount, 2);
  assert.equal(stats.mergedCount, 1);
  assert.ok(reflectionPayload);

  // 1. ReflectionSemanticView exposes facet on both tentativeSemantics and activeSemantics.
  const tentView = reflectionPayload.tentativeSemantics.find((s) => s.id === tentOcc.id);
  assert.equal(tentView?.facet, 'occupation');
  const locView = reflectionPayload.activeSemantics.find((s) => s.id === loc1.id);
  assert.equal(locView?.facet, 'location');

  // 2. newSemantics persisted after parseSemanticCoreFields guardrails.
  const routineRow = db.prepare(`
    SELECT sub_category AS subCategory, facet FROM semantic_memories
    WHERE deleted = 0 AND content = '经常在深夜 11 点后聊天'
  `).get();
  assert.deepEqual(routineRow, { subCategory: 'preference', facet: 'routine' });

  const degradedRow = db.prepare(`
    SELECT sub_category AS subCategory, facet FROM semantic_memories
    WHERE deleted = 0 AND content = '自称团队负责人'
  `).get();
  assert.deepEqual(degradedRow, { subCategory: 'identity', facet: null });

  // 3. merges consolidated duplicate single-value location rows and persisted guarded subCategory + facet.
  assert.equal(store.getSemantic(loc1.id)?.status, 'superseded');
  assert.equal(store.getSemantic(loc2.id)?.status, 'superseded');
  const mergedRow = db.prepare(`
    SELECT sub_category AS subCategory, facet, status FROM semantic_memories
    WHERE deleted = 0 AND content = '现常住上海徐汇区'
  `).get();
  assert.deepEqual(mergedRow, { subCategory: 'personal_fact', facet: 'location', status: 'confirmed' });
});

test('Task 5: stripNameFacetPrefix and resolveParticipantProfiles match alias/real_name facets and legacy short identity', async (t) => {
  assert.equal(stripNameFacetPrefix('称呼：老王'), '老王');
  assert.equal(stripNameFacetPrefix('本名: 王明'), '王明');
  assert.equal(stripNameFacetPrefix('  外号：大飞鱼  '), '大飞鱼');
  assert.equal(stripNameFacetPrefix('昵称：小七'), '小七');
  assert.equal(stripNameFacetPrefix('姓名：张三'), '张三');
  assert.equal(stripNameFacetPrefix('阿飞'), '阿飞');

  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  const bot = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };
  const authority = new AccessAuthority();
  let config = mergeConfig({}, {});
  const { engine, stopWorker } = createEngine({
    bot,
    db,
    botDir: dir,
    authority,
    getConfig: () => config,
    saveConfig: (next) => { config = next; },
    touch: () => {},
    shutdown: async () => { await stopWorker(); },
  });
  t.after(async () => {
    await stopWorker();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = createMemoryStore(db);
  const now = 1_797_000_000_000;
  db.prepare(`
    INSERT INTO chat_governance(scope, chat_id, collect_enabled, governance_epoch, updated_at)
    VALUES ('group', 'g1', 1, 0, ?)
  `).run(now);
  seedEpisode(db, { id: 'ep_g1', scopeType: 'group', chatId: 'g1', day: '2026-12-08', ts: now });

  // u_alias: compact `alias` facet with prefix
  store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u_alias',
    category: 'user_profile',
    subCategory: 'identity',
    facet: 'alias',
    content: '称呼：老王',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g1', evidenceDay: '2026-12-08', endTs: now }],
    now,
  });
  // u_real: compact `real_name` facet with prefix
  store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u_real',
    category: 'user_profile',
    subCategory: 'identity',
    facet: 'real_name',
    content: '本名：王明',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g1', evidenceDay: '2026-12-08', endTs: now }],
    now,
  });
  // u_legacy: legacy untagged short identity (<= 16 chars)
  store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u_legacy',
    category: 'user_profile',
    subCategory: 'identity',
    facet: null,
    content: '阿飞',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g1', evidenceDay: '2026-12-08', endTs: now }],
    now,
  });
  // u_long_legacy: untagged identity > 16 chars should NOT be matched as a name
  store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u_long_legacy',
    category: 'user_profile',
    subCategory: 'identity',
    facet: null,
    content: '群里大家平时都喜欢叫他超级长名字哈哈',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g1', evidenceDay: '2026-12-08', endTs: now }],
    now,
  });

  const insertRaw = db.prepare(`
    INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled)
    VALUES (?, 'group', 'g1', 'u_asker', '提问者', ?, 0, ?, 0)
  `);
  insertRaw.run('m1', '老王在吗', now + 1000);
  insertRaw.run('m2', '王明和阿飞今晚一起开黑吗？顺便问下群里大家平时都喜欢叫他超级长名字哈哈', now + 3 * 3_600_000);

  const ctx = authority.issue(bot, {
    requesterId: 'u_asker',
    role: 'user',
    capabilities: ['read_memory', 'read_raw_episode'],
    messageType: 'group',
    chatId: 'g1',
  });

  const turnAlias = await engine.prepareTurnContext(ctx, {
    mode: 'turn_profile',
    turn: { messageId: 'm1', message: [{ type: 'text', data: { text: '老王在吗' } }] },
  });
  assert.deepEqual(
    turnAlias.profiles.map((p) => p.userId),
    ['u_alias'],
  );
  assert.equal(turnAlias.profiles[0].identity[0].facet, 'alias');

  const turnRealAndLegacy = await engine.prepareTurnContext(ctx, {
    mode: 'turn_profile',
    turn: {
      messageId: 'm2',
      message: [{ type: 'text', data: { text: '王明和阿飞今晚一起开黑吗？顺便问下群里大家平时都喜欢叫他超级长名字哈哈' } }],
    },
  });
  const matchedIds = turnRealAndLegacy.profiles.map((p) => p.userId).sort();
  assert.deepEqual(matchedIds, ['u_legacy', 'u_real']);
  const legacyProfile = turnRealAndLegacy.profiles.find((p) => p.userId === 'u_legacy');
  assert.equal('facet' in legacyProfile.identity[0], false);
});

test('Task 5: readUserProfiles and getSessionContext prioritize key facets under 600-char card and 30-item group budgets', async (t) => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  const bot = { platform: 'onebot', botId: 'onebot_9999', accountId: '9999' };
  const authority = new AccessAuthority();
  let config = mergeConfig({}, {});
  const { engine, stopWorker } = createEngine({
    bot,
    db,
    botDir: dir,
    authority,
    getConfig: () => config,
    saveConfig: (next) => { config = next; },
    touch: () => {},
    shutdown: async () => { await stopWorker(); },
  });
  t.after(async () => {
    await stopWorker();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = createMemoryStore(db);
  const baseTs = 1_797_100_000_000;
  db.prepare(`
    INSERT INTO chat_governance(scope, chat_id, collect_enabled, governance_epoch, updated_at)
    VALUES ('group', 'g1', 1, 0, ?)
  `).run(baseTs);
  seedEpisode(db, { id: 'ep_g2', scopeType: 'group', chatId: 'g1', day: '2026-12-08', ts: baseTs });

  // 1. User profile budget test: older P0 facets vs newer untagged filler items (> 600 chars total).
  const p0Items = [
    { subCategory: 'identity', facet: 'real_name', content: '本名：林深' },
    { subCategory: 'identity', facet: 'alias', content: '称呼：小林' },
    { subCategory: 'identity', facet: 'group_role', content: '本群技术负责人' },
    { subCategory: 'preference', facet: 'comm_style', content: '讨厌被叫老板，回复尽量简洁直接' },
  ];
  for (const item of p0Items) {
    store.insertSemantic({
      scopeType: 'group_member',
      chatId: 'g1',
      subjectId: 'u_target',
      category: 'user_profile',
      subCategory: item.subCategory,
      facet: item.facet,
      content: item.content,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_g2', evidenceDay: '2026-12-08', endTs: baseTs }],
      now: baseTs,
    });
  }
  // Newer P1 identity + many newer untagged preferences exceeding the 600-char persona card budget.
  store.insertSemantic({
    scopeType: 'group_member',
    chatId: 'g1',
    subjectId: 'u_target',
    category: 'user_profile',
    subCategory: 'identity',
    facet: 'occupation',
    content: '后端研发工程师',
    certainty: 'explicit',
    temporalType: 'permanent',
    validUntil: null,
    episodeIds: [{ id: 'ep_g2', evidenceDay: '2026-12-08', endTs: baseTs + 10_000 }],
    now: baseTs + 10_000,
  });
  for (let i = 1; i <= 20; i += 1) {
    const ts = baseTs + 20_000 + i * 1_000;
    store.insertSemantic({
      scopeType: 'group_member',
      chatId: 'g1',
      subjectId: 'u_target',
      category: 'user_profile',
      subCategory: 'preference',
      facet: null,
      content: `第${String(i).padStart(2, '0')}条近期琐碎偏好记录：平时喜欢喝不同口味的冰美式和拿铁咖啡用来提神醒脑`,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_g2', evidenceDay: '2026-12-08', endTs: ts }],
      now: ts,
    });
  }

  db.prepare(`
    INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled)
    VALUES ('m_budget', 'group', 'g1', 'u_asker', '提问者', '小林帮我看下这个问题', 0, ?, 0)
  `).run(baseTs + 100_000);

  const ctx = authority.issue(bot, {
    requesterId: 'u_asker',
    role: 'user',
    capabilities: ['read_memory', 'read_raw_episode'],
    messageType: 'group',
    chatId: 'g1',
  });

  const turn = await engine.prepareTurnContext(ctx, {
    mode: 'turn_profile',
    turn: { messageId: 'm_budget', message: [{ type: 'text', data: { text: '小林帮我看下这个问题' } }] },
  });
  assert.equal(turn.profiles.length, 1);
  const card = turn.profiles[0];
  assert.equal(card.userId, 'u_target');

  // All P0 facets must survive the 600-char persona card truncation ahead of newer untagged preferences.
  const identityFacets = card.identity.map((item) => item.facet);
  assert.equal(identityFacets.includes('real_name'), true);
  assert.equal(identityFacets.includes('alias'), true);
  assert.equal(identityFacets.includes('group_role'), true);
  assert.equal(identityFacets.indexOf('occupation') > identityFacets.indexOf('group_role'), true);
  assert.equal(card.preferences[0].facet, 'comm_style');
  assert.equal(card.preferences.length < 21, true);
  assert.equal(turn.participantProfilesTruncated, true);

  // 2. Group context 30-item window: older purpose/rule/vibe must beat 35 newer untagged memes.
  const pinnedGroup = [
    { facet: 'group_vibe', content: '群内氛围轻松技术向，偶尔互相吐槽', ts: baseTs + 100 },
    { facet: 'group_rule', content: '禁止在群里发广告和无授权的推广链接', ts: baseTs + 200 },
    { facet: 'group_purpose', content: '本群是 isla-memory 开发与灰度联调核心群', ts: baseTs + 300 },
  ];
  for (const item of pinnedGroup) {
    store.insertSemantic({
      scopeType: 'group',
      chatId: 'g1',
      subjectId: null,
      category: 'group_context',
      subCategory: null,
      facet: item.facet,
      content: item.content,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_g2', evidenceDay: '2026-12-08', endTs: item.ts }],
      now: item.ts,
    });
  }
  for (let i = 1; i <= 35; i += 1) {
    const ts = baseTs + 50_000 + i * 1_000;
    store.insertSemantic({
      scopeType: 'group',
      chatId: 'g1',
      subjectId: null,
      category: 'group_context',
      subCategory: null,
      facet: null,
      content: `群梗刷屏第${i}条`,
      certainty: 'explicit',
      temporalType: 'permanent',
      validUntil: null,
      episodeIds: [{ id: 'ep_g2', evidenceDay: '2026-12-08', endTs: ts }],
      now: ts,
    });
  }

  const session = await engine.getSessionContext(ctx);
  assert.equal(session.scene, 'group');
  assert.equal(session.groupContext.length, 30);
  assert.equal(session.groupContext[0].facet, 'group_purpose');
  assert.equal(session.groupContext[1].facet, 'group_rule');
  assert.equal(session.groupContext[2].facet, 'group_vibe');
  // Untagged items should omit the optional `facet` property.
  assert.equal('facet' in session.groupContext[3], false);
  assert.equal(session.groupContext[3].content, '群梗刷屏第35条');
});
