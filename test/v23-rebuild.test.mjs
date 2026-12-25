import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { runRebuild } from '../scripts/rebuild-memory.mjs';

async function startMockLlm(handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const sys = body.messages?.[0]?.content ?? '';
    const user = body.messages?.[1]?.content ?? '';
    calls.push({ sys, user });
    const content = await handler({ sys, user, index: calls.length - 1 });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  server.listen(0, '127.0.0.1');
  server.unref();
  await once(server, 'listening');
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    calls,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

function seedLegacyV22Db(dbPath) {
  const db = new Database(dbPath);
  db.pragma('user_version = 22');
  db.exec(`
    CREATE TABLE system_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chat_governance (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, collect_enabled INTEGER NOT NULL DEFAULT 1,
      governance_epoch INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, chat_id)
    );
    CREATE TABLE user_opt_out (user_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
    CREATE TABLE forget_tombstones (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, chat_id TEXT NOT NULL,
      target_user_id TEXT, keyword TEXT, created_at INTEGER NOT NULL, through_rowid INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE chat_members (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (scope, chat_id, user_id)
    );
    CREATE TABLE raw_episodes (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, scope TEXT NOT NULL,
      chat_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL, content TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0, timestamp INTEGER NOT NULL, recalled INTEGER NOT NULL DEFAULT 0,
      UNIQUE(scope, chat_id, message_id)
    );
    CREATE TABLE extraction_cursors (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, last_extracted_rowid INTEGER NOT NULL DEFAULT 0,
      last_extract_at INTEGER NOT NULL DEFAULT 0, skipped_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, PRIMARY KEY (scope, chat_id)
    );
    CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT, deleted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE memory_sources (
      memory_id TEXT NOT NULL, scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY (memory_id, scope, chat_id, message_id),
      FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
    );
    CREATE TABLE memory_speakers (
      memory_id TEXT NOT NULL, user_id TEXT NOT NULL,
      PRIMARY KEY (memory_id, user_id),
      FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
    );
    CREATE TABLE memory_subjects (
      memory_id TEXT NOT NULL, user_id TEXT NOT NULL,
      PRIMARY KEY (memory_id, user_id),
      FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
    );
    CREATE TABLE profile_items (id TEXT PRIMARY KEY, content TEXT);
    CREATE TABLE profile_item_grants (
      item_id TEXT NOT NULL, target_group_id TEXT NOT NULL,
      PRIMARY KEY (item_id, target_group_id),
      FOREIGN KEY(item_id) REFERENCES profile_items(id) ON DELETE CASCADE
    );
    CREATE TABLE profile_item_sources (
      item_id TEXT NOT NULL, scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY (item_id, scope, chat_id, message_id),
      FOREIGN KEY(item_id) REFERENCES profile_items(id) ON DELETE CASCADE
    );
    CREATE TABLE graph_relations (id TEXT PRIMARY KEY, relation TEXT);
    CREATE TABLE relation_sources (
      relation_id TEXT NOT NULL, scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY (relation_id, scope, chat_id, message_id),
      FOREIGN KEY(relation_id) REFERENCES graph_relations(id) ON DELETE CASCADE
    );
    CREATE TABLE memory_vectors (memory_id TEXT NOT NULL, generation INTEGER NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (memory_id, generation));
    CREATE TRIGGER memory_vectors_invalidate AFTER UPDATE OF content ON memories BEGIN
      DELETE FROM memory_vectors WHERE memory_id = new.id;
    END;
    CREATE TRIGGER trg_vec_visibility_au AFTER UPDATE OF deleted ON memories BEGIN
      DELETE FROM memory_vectors WHERE memory_id = new.id AND new.deleted = 1;
    END;
    CREATE TABLE graph_nodes (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, chat_id TEXT NOT NULL, entity_type TEXT NOT NULL,
      name TEXT NOT NULL, platform_user_id TEXT, aliases TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL
    );
    CREATE TABLE graph_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, chat_id TEXT NOT NULL,
      source_id TEXT NOT NULL, relation TEXT NOT NULL, target_id TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0, valid_from INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      invalid_at INTEGER DEFAULT NULL, anchor_message_id TEXT,
      FOREIGN KEY(source_id) REFERENCES graph_nodes(id),
      FOREIGN KEY(target_id) REFERENCES graph_nodes(id)
    );
    CREATE TABLE edge_sources (
      edge_id INTEGER NOT NULL, scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
      PRIMARY KEY (edge_id, scope, chat_id, message_id),
      FOREIGN KEY(edge_id) REFERENCES graph_edges(id) ON DELETE CASCADE
    );
    CREATE TABLE graph_turn_signals (
      raw_rowid INTEGER PRIMARY KEY REFERENCES raw_episodes(rowid) ON DELETE CASCADE,
      targets TEXT NOT NULL
    );
  `);
  const day1 = Date.parse('2026-10-01T10:00:00+08:00');
  const day2 = Date.parse('2026-10-02T10:00:00+08:00');
  const day10 = Date.parse('2026-10-10T10:00:00+08:00');
  const ins = db.prepare(`
    INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Day 1: two messages in DM (high salience)
  ins.run('m1', 'private', 'u1', 'u1', 'Alice', '我平时写后端主要用 Rust，很喜欢它的类型系统', 0, day1, 0);
  ins.run('m2', 'private', 'u1', '9999', 'Isla', '收到，Rust 很稳', 1, day1 + 60_000, 0);
  // Day 2 (> 15 min idle -> second historical slice, triggers cross-day promotion)
  ins.run('m3', 'private', 'u1', 'u1', 'Alice', '今天又用 Rust 写了个小工具', 0, day2, 0);
  // Day 10 (> 7 days later -> second reflection window, low salience casual)
  ins.run('m4', 'private', 'u1', 'u1', 'Alice', '早上好呀，刚泡了咖啡', 0, day10, 0);
  // Recalled message should be ignored
  ins.run('m5', 'private', 'u1', 'u1', 'Alice', '已撤回的秘密', 0, day10 + 10_000, 1);

  db.prepare(`INSERT INTO chat_members VALUES ('private', 'u1', 'u1', 'Alice', ?)`).run(day10);
  db.prepare(`INSERT INTO extraction_cursors VALUES ('private', 'u1', 5, ?, 0, ?)`).run(day10, day10);
  db.prepare(`INSERT INTO memories(id, content) VALUES ('old1', 'legacy')`).run();
  db.prepare(`INSERT INTO memory_sources VALUES ('old1', 'private', 'u1', 'm1')`).run();
  db.prepare(`INSERT INTO memory_speakers VALUES ('old1', 'u1')`).run();
  db.prepare(`INSERT INTO memory_subjects VALUES ('old1', 'u1')`).run();
  db.prepare(`INSERT INTO profile_items VALUES ('pi1', 'old profile')`).run();
  db.prepare(`INSERT INTO profile_item_grants VALUES ('pi1', 'g1')`).run();
  db.prepare(`INSERT INTO profile_item_sources VALUES ('pi1', 'private', 'u1', 'm1')`).run();
  db.prepare(`INSERT INTO graph_relations VALUES ('gr1', 'knows')`).run();
  db.prepare(`INSERT INTO relation_sources VALUES ('gr1', 'private', 'u1', 'm1')`).run();
  db.prepare(`INSERT INTO graph_nodes VALUES ('n1', 'private', 'u1', 'person', 'Alice', 'u1', '[]', ?)`).run(day1);
  db.prepare(`INSERT INTO graph_nodes VALUES ('n2', 'private', 'u1', 'person', 'Isla', '9999', '[]', ?)`).run(day1);
  const edgeId = db.prepare(`INSERT INTO graph_edges(scope, chat_id, source_id, relation, target_id, weight, valid_from, updated_at) VALUES ('private', 'u1', 'n1', 'reply', 'n2', 2.0, ?, ?)`).run(day1, day1).lastInsertRowid;
  db.prepare(`INSERT INTO edge_sources VALUES (?, 'private', 'u1', 'm1')`).run(edgeId);
  db.prepare(`INSERT INTO graph_turn_signals VALUES (1, '["u1"]')`).run();
  db.close();
}

test('rebuild-memory upgrades v22 db, drives Stage 1/2/Reflection by historical timestamps, and supports --resume', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'isla-rebuild-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'memory.db');
  seedLegacyV22Db(dbPath);

  const mock = await startMockLlm(({ sys, user }) => {
    if (sys.includes('情景记忆切分器')) {
      if (user.includes('"id":"m4"')) {
        return {
          episodes: [{
            topic: '早安问候',
            summary: '2026-10-10，Alice 早起泡咖啡打招呼。',
            outcome: 'casual',
            salienceScore: 1,
            eventDateStart: '2026-10-10',
            eventDateEnd: '2026-10-10',
            participantIds: ['u1'],
            sourceMessageIds: ['m4'],
          }],
        };
      }
      if (user.includes('"id":"m3"')) {
        return {
          episodes: [{
            topic: '用 Rust 写工具',
            summary: '2026-10-02，Alice 又用 Rust 写了一个小工具。',
            outcome: 'resolved',
            salienceScore: 4,
            eventDateStart: '2026-10-02',
            eventDateEnd: '2026-10-02',
            participantIds: ['u1'],
            sourceMessageIds: ['m3'],
          }],
        };
      }
      return {
        episodes: [{
          topic: '后端技术栈偏好',
          summary: '2026-10-01，Alice 表示自己写后端主要用 Rust。',
          outcome: 'casual',
          salienceScore: 4,
          eventDateStart: '2026-10-01',
          eventDateEnd: '2026-10-01',
          participantIds: ['u1'],
          sourceMessageIds: ['m1'],
        }],
      };
    }
    if (sys.includes('全局反思') || sys.includes('tentativeDecisions')) {
      return {
        newSemantics: [],
        tentativeDecisions: [],
        merges: [],
        expireTransientIds: [],
      };
    }
    if (sys.includes('semanticDecisions')) {
      const idMatch = /"id":\s*"([^"]+)"/.exec(user);
      return {
        semanticDecisions: [{
          index: 0,
          action: 'REINFORCE',
          targetId: idMatch ? idMatch[1] : null,
          content: null,
        }],
        graphDecisions: [],
      };
    }
    return {
      semantics: [{
        category: 'user_profile',
        subCategory: 'preference',
        subjectId: 'u1',
        statement: '写后端偏爱使用 Rust',
        certainty: 'inferred',
        temporalType: 'permanent',
        validUntil: null,
      }],
      graphEdges: [],
    };
  });
  t.after(() => mock.close());

  const config = {
    collection: { allowExternalCloudModels: false },
    extractorLlm: { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'test-model' },
    reflection: { enabled: true, intervalDays: 7, maxEpisodesPerChunk: 120 },
  };

  // 1. Dry run
  const preview = await runRebuild({ dbPath, config, apply: false, botSelfId: '9999' });
  assert.equal(preview.mode, 'dry-run');
  assert.equal(preview.schemaVersionBefore, 22);
  assert.equal(preview.totalRawRows, 4);
  assert.equal(preview.totalEstimatedSlices, 3);
  assert.equal(mock.calls.length, 0);

  // 2. Apply full historical replay
  const applied = await runRebuild({ dbPath, config, apply: true, botSelfId: '9999', skipVectors: true });
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.schemaVersion, 28);
  assert.equal(applied.stats.slicesProcessed, 3);
  assert.equal(applied.stats.episodesPersisted, 3);
  assert.equal(applied.stats.episodesLowSalience, 1);
  assert.equal(applied.stats.episodesHighSalience, 2);
  assert.equal(applied.stats.semanticProcessed, 2);
  assert.equal(applied.stats.reflectionChunks, 2); // 2 historical 7-day windows

  const db = new Database(dbPath, { readonly: true });
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 28);
    // Legacy v22 tables and triggers removed
    assert.equal(
      db.prepare(`SELECT count(*) FROM sqlite_master WHERE name IN (
        'memories', 'memory_sources', 'memory_speakers', 'memory_subjects',
        'profile_items', 'profile_item_grants', 'profile_item_sources',
        'graph_relations', 'relation_sources',
        'memory_vectors_invalidate', 'trg_vec_visibility_au'
      )`).pluck().get(),
      0,
    );
    // Rule-based social graph tables preserved across v22 -> v23 rebuild
    assert.equal(db.prepare(`SELECT count(*) FROM graph_nodes`).pluck().get(), 2);
    assert.equal(db.prepare(`SELECT count(*) FROM graph_edges`).pluck().get(), 1);
    assert.equal(db.prepare(`SELECT count(*) FROM edge_sources`).pluck().get(), 1);
    assert.equal(db.prepare(`SELECT count(*) FROM graph_turn_signals`).pluck().get(), 1);
    // Inferred preference promoted across Day 1 -> Day 2 historical timestamps!
    const sem = db.prepare(`SELECT status, evidence_count AS evidenceCount, last_evidence_day AS lastDay FROM semantic_memories WHERE deleted = 0`).all();
    assert.equal(sem.length, 1);
    assert.equal(sem[0].status, 'confirmed');
    assert.equal(sem[0].evidenceCount, 2);
    assert.equal(sem[0].lastDay, '2026-10-02');
  } finally {
    db.close();
  }

  // 3. Resume is idempotent (0 additional LLM calls)
  const beforeResumeCalls = mock.calls.length;
  const resumed = await runRebuild({ dbPath, config, apply: true, resume: true, botSelfId: '9999', skipVectors: true });
  assert.equal(resumed.mode, 'resume');
  assert.equal(resumed.stats.slicesProcessed, 0);
  assert.equal(resumed.stats.semanticProcessed, 0);
  assert.equal(resumed.stats.reflectionChunks, 0);
  assert.equal(mock.calls.length, beforeResumeCalls);
});

test('rebuild-memory interleaves Stage 2 and Stage 3 chronologically per window without future leakage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'isla-rebuild-chrono-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'memory.db');

  const db = new Database(dbPath);
  db.pragma('user_version = 22');
  db.exec(`
    CREATE TABLE system_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chat_governance (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, collect_enabled INTEGER NOT NULL DEFAULT 1,
      governance_epoch INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope, chat_id)
    );
    CREATE TABLE user_opt_out (user_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
    CREATE TABLE forget_tombstones (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, chat_id TEXT NOT NULL,
      target_user_id TEXT, keyword TEXT, created_at INTEGER NOT NULL, through_rowid INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE chat_members (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (scope, chat_id, user_id)
    );
    CREATE TABLE raw_episodes (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, scope TEXT NOT NULL,
      chat_id TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL, content TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0, timestamp INTEGER NOT NULL, recalled INTEGER NOT NULL DEFAULT 0,
      UNIQUE(scope, chat_id, message_id)
    );
    CREATE TABLE extraction_cursors (
      scope TEXT NOT NULL, chat_id TEXT NOT NULL, last_extracted_rowid INTEGER NOT NULL DEFAULT 0,
      last_extract_at INTEGER NOT NULL DEFAULT 0, skipped_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL, PRIMARY KEY (scope, chat_id)
    );
  `);
  const day1 = Date.parse('2026-10-01T10:00:00+08:00');
  const day20 = Date.parse('2026-10-20T10:00:00+08:00');
  const ins = db.prepare(`
    INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, recalled)
    VALUES (?, 'private', 'u1', 'u1', 'Alice', ?, 0, ?, 0)
  `);
  ins.run('w1_m1', '最近在考虑学 Go 语言', day1);
  ins.run('w2_m1', '我已经买了一台新 MacBook', day20);
  db.prepare(`INSERT INTO chat_members VALUES ('private', 'u1', 'u1', 'Alice', ?)`).run(day20);
  db.close();

  const timeline = [];
  const reflectionInputs = [];
  const mock = await startMockLlm(({ sys, user }) => {
    if (sys.includes('情景记忆切分器')) {
      if (user.includes('"id":"w2_m1"')) {
        return {
          episodes: [{
            topic: '买了新电脑',
            summary: '2026-10-20，Alice 买了新 MacBook。',
            outcome: 'resolved',
            salienceScore: 4,
            eventDateStart: '2026-10-20',
            eventDateEnd: '2026-10-20',
            participantIds: ['u1'],
            sourceMessageIds: ['w2_m1'],
          }],
        };
      }
      return {
        episodes: [{
          topic: '考虑学 Go',
          summary: '2026-10-01，Alice 提到在考虑学 Go 语言。',
          outcome: 'open',
          salienceScore: 4,
          eventDateStart: '2026-10-01',
          eventDateEnd: '2026-10-01',
          participantIds: ['u1'],
          sourceMessageIds: ['w1_m1'],
        }],
      };
    }
    if (sys.includes('全局反思') || sys.includes('tentativeDecisions')) {
      timeline.push(user.includes('买了新电脑') ? 'reflect:w2' : 'reflect:w1');
      reflectionInputs.push(user);
      return { newSemantics: [], tentativeDecisions: [], merges: [], expireTransientIds: [] };
    }
    if (user.includes('买了新电脑')) {
      timeline.push('stage2:w2');
      return {
        semantics: [{
          category: 'user_profile',
          subCategory: 'personal_fact',
          subjectId: 'u1',
          statement: '拥有一台新 MacBook',
          certainty: 'explicit',
          temporalType: 'permanent',
          validUntil: null,
        }],
        graphEdges: [],
      };
    }
    timeline.push('stage2:w1');
    return {
      semantics: [{
        category: 'user_profile',
        subCategory: 'preference',
        subjectId: 'u1',
        statement: '打算学习 Go 语言',
        certainty: 'inferred',
        temporalType: 'permanent',
        validUntil: null,
      }],
      graphEdges: [],
    };
  });
  t.after(() => mock.close());

  const config = {
    collection: { allowExternalCloudModels: false },
    extractorLlm: { mode: 'openai_compatible', baseUrl: mock.baseUrl, model: 'test-model' },
    reflection: { enabled: true, intervalDays: 7, maxEpisodesPerChunk: 120 },
  };

  await runRebuild({ dbPath, config, apply: true, botSelfId: '9999', skipVectors: true });

  // Strict chronological interleaving: Window 1 Stage 2 -> Window 1 Reflection -> Window 2 Stage 2 -> Window 2 Reflection
  assert.deepEqual(timeline, ['stage2:w1', 'reflect:w1', 'stage2:w2', 'reflect:w2']);
  // Window 1 reflection sees Day 1 tentative (not prematurely expired by Day 20) and does NOT see Day 20 MacBook fact
  assert.ok(reflectionInputs[0].includes('打算学习 Go 语言'), 'window 1 reflection should see Day 1 tentative');
  assert.ok(!reflectionInputs[0].includes('MacBook'), 'window 1 reflection must not see Day 20 future semantic');
  // Window 2 reflection sees Day 20 MacBook fact
  assert.ok(reflectionInputs[1].includes('MacBook'), 'window 2 reflection should see Day 20 semantic');
});
