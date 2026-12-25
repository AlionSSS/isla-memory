import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { openMemoryDb, SCHEMA_VERSION } from '../dist/storage/db.js';
import { derivedSchema, derivedSchemaObjects, derivedTables } from '../dist/storage/schema.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'isla-v23-schema-'));
}

test('v28 schema initializes cleanly and rejects mismatched user_version', () => {
  const dir = tempDir();
  try {
    assert.equal(SCHEMA_VERSION, 28);
    const db = openMemoryDb(dir, 'NORMAL');
    assert.equal(db.pragma('user_version', { simple: true }), 28);

    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all(),
    );
    // New v23 tables exist
    for (const name of [
      'raw_episodes', 'member_dm_sync', 'scope_grants', 'chat_titles',
      'episodes', 'episode_sources', 'episode_participants', 'episodes_fts',
      'semantic_memories', 'semantic_sources', 'semantic_fts',
      'semantic_graph_nodes', 'semantic_graph_edges', 'semantic_graph_edge_sources',
      'semantic_exclusions', 'reflection_cursors',
      'vector_entries', 'memory_vectors', 'vector_index_journal',
      'graph_nodes', 'graph_edges', 'edge_sources', 'graph_turn_signals', 'reply_sources',
    ]) {
      assert.ok(tables.has(name), `expected table ${name}`);
    }
    // Legacy v22 tables are gone
    for (const legacy of ['memories', 'profile_items', 'profile_item_grants', 'graph_relations', 'semantic_relations']) {
      assert.ok(!tables.has(legacy), `legacy table ${legacy} should be removed`);
    }

    // raw_episodes has the 4 new columns and accepts poke notice_event
    const cols = new Set(db.pragma('table_info(raw_episodes)').map((c) => c.name));
    for (const col of ['sender_role', 'reply_to_id', 'event_type', 'notice_event']) {
      assert.ok(cols.has(col), `expected raw_episodes.${col}`);
    }
    db.prepare(`
      INSERT INTO raw_episodes(message_id, scope, chat_id, user_id, display_name, content, is_self, timestamp, event_type, notice_event)
      VALUES ('n_poke_1', 'group', 'g1', 'u1', 'u1', 'u1 戳了戳 u2', 0, 1796600000000, 'notice', 'poke')
    `).run();
    db.close();

    // Fail-closed on mismatched version
    const raw = new Database(join(dir, 'memory.db'));
    raw.pragma('user_version = 23');
    raw.close();
    assert.throws(() => openMemoryDb(dir, 'NORMAL'), /数据库 schema 版本不匹配：当前库为 v23，本程序需要 v28/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('episodes_fts and semantic_fts triggers sync confirmed rows and isolate tentative rows', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const now = Date.now();
    db.prepare(`
      INSERT INTO episodes(id, scope_type, chat_id, event_date_start, event_date_end, start_ts, end_ts,
        topic, summary, summary_segmented, outcome, salience_score, created_at)
      VALUES ('ep_1', 'group', 'g1', '2026-12-08', '2026-12-08', ?, ?, 'Redis OOM', 'Redis 内存溢出重启', 'redis 内存 溢出 重启', 'resolved', 4, ?)
    `).run(now, now, now);

    const epHits = db.prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'redis'").all();
    assert.equal(epHits.length, 1);

    // Soft-delete removes from episodes_fts
    db.prepare("UPDATE episodes SET deleted = 1 WHERE id = 'ep_1'").run();
    assert.equal(db.prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'redis'").all().length, 0);

    // Semantic: tentative must NOT enter semantic_fts
    db.prepare(`
      INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
        content, content_segmented, status, created_at, last_supported_at, updated_at)
      VALUES ('sm_1', 'dm', 'u1', 'u1', 'user_profile', 'preference',
        '喜欢写 Rust 代码', '喜欢 写 rust 代码', 'tentative', ?, ?, ?)
    `).run(now, now, now);
    assert.equal(db.prepare("SELECT rowid FROM semantic_fts WHERE semantic_fts MATCH 'rust'").all().length, 0);

    // Promoting tentative -> confirmed adds to semantic_fts
    db.prepare("UPDATE semantic_memories SET status = 'confirmed' WHERE id = 'sm_1'").run();
    assert.equal(db.prepare("SELECT rowid FROM semantic_fts WHERE semantic_fts MATCH 'rust'").all().length, 1);

    // Superseding removes from semantic_fts
    db.prepare("UPDATE semantic_memories SET status = 'superseded' WHERE id = 'sm_1'").run();
    assert.equal(db.prepare("SELECT rowid FROM semantic_fts WHERE semantic_fts MATCH 'rust'").all().length, 0);

    // Destructive rebuild of derivedSchema preserves baseSchema tables
    db.prepare("INSERT INTO member_dm_sync(user_id, group_id, enabled, updated_at) VALUES ('u1', 'g1', 0, ?)").run(now);
    db.pragma('foreign_keys = OFF');
    for (const obj of derivedSchemaObjects) db.exec(`DROP ${obj.split(' ')[0]} IF EXISTS ${obj.split(' ')[1]}`);
    for (const table of derivedTables) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.pragma('foreign_keys = ON');
    db.exec(derivedSchema);
    const syncRow = db.prepare("SELECT enabled FROM member_dm_sync WHERE user_id = 'u1' AND group_id = 'g1'").pluck().get();
    assert.equal(syncRow, 0, 'baseSchema policy state survives derived rebuild');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vector_entries and memory_vectors triggers maintain journal and invalidate on content/status change', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const now = Date.now();
    db.prepare("UPDATE system_meta SET value = '1' WHERE key = 'active_vector_generation'").run();
    db.prepare("UPDATE system_meta SET value = '1' WHERE key = 'vector_index_journal_active'").run();

    db.prepare(`
      INSERT INTO semantic_memories(id, scope_type, chat_id, subject_id, category, sub_category,
        content, content_segmented, status, created_at, last_supported_at, updated_at)
      VALUES ('sm_vec', 'dm', 'u1', 'u1', 'user_profile', 'identity',
        '后端工程师', '后端 工程师', 'confirmed', ?, ?, ?)
    `).run(now, now, now);

    const vecId = db.prepare(`
      INSERT INTO vector_entries(target_type, target_id, scope_type, chat_id, subject_id, active)
      VALUES ('semantic', 'sm_vec', 'dm', 'u1', 'u1', 1) RETURNING vec_id
    `).pluck().get();

    db.prepare('INSERT INTO memory_vectors(vec_id, generation, vec) VALUES (?, 1, ?)').run(vecId, Buffer.from([1, 2, 3, 4]));
    const journal1 = db.prepare('SELECT seq, row_key FROM vector_index_journal ORDER BY seq').all();
    assert.equal(journal1.length, 1);
    assert.equal(journal1[0].row_key, vecId);

    // Status change to superseded deactivates vector_entries and logs journal visibility change
    db.prepare("UPDATE semantic_memories SET status = 'superseded' WHERE id = 'sm_vec'").run();
    assert.equal(db.prepare('SELECT active FROM vector_entries WHERE vec_id = ?').pluck().get(vecId), 0);
    const journal2 = db.prepare('SELECT seq, row_key FROM vector_index_journal ORDER BY seq').all();
    assert.equal(journal2.length, 2);

    // Content change invalidates cached vector
    db.prepare("UPDATE semantic_memories SET status = 'confirmed', content = 'Rust 架构师', content_segmented = 'rust 架构师' WHERE id = 'sm_vec'").run();
    assert.equal(db.prepare('SELECT count(*) FROM memory_vectors WHERE vec_id = ?').pluck().get(vecId), 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v28 semantic_memories enforces facet CHECK constraints without UNIQUE lock-in', () => {
  const dir = tempDir();
  const db = openMemoryDb(dir, 'NORMAL');
  try {
    const now = Date.now();
    assert.ok(db.pragma('table_info(semantic_memories)').some((c) => c.name === 'facet'));
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'idx_sem_facet_lookup'").get());

    const insertSem = db.prepare(`
      INSERT INTO semantic_memories(
        id, scope_type, chat_id, subject_id, category, sub_category, facet,
        content, content_segmented, status, created_at, last_supported_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Invalid facet rejected
    assert.throws(
      () => insertSem.run('sm_bad_1', 'dm', 'u1', 'u1', 'user_profile', 'personal_fact', 'hobby', '喜欢摄影', '喜欢 摄影', 'confirmed', now, now, now),
      /CHECK constraint failed/,
    );
    // domain_fact with non-null facet rejected
    assert.throws(
      () => insertSem.run('sm_bad_2', 'group', 'g1', null, 'domain_fact', null, 'location', '服务器在上海', '服务器 在 上海', 'confirmed', now, now, now),
      /CHECK constraint failed/,
    );
    // dm with group_role rejected
    assert.throws(
      () => insertSem.run('sm_bad_3', 'dm', 'u1', 'u1', 'user_profile', 'identity', 'group_role', '本群群主', '本群 群主', 'confirmed', now, now, now),
      /CHECK constraint failed/,
    );
    // user_profile with group facet rejected
    assert.throws(
      () => insertSem.run('sm_bad_4', 'group_member', 'g1', 'u1', 'user_profile', 'identity', 'group_purpose', '交流技术', '交流 技术', 'confirmed', now, now, now),
      /CHECK constraint failed/,
    );
    // group_context with user_profile facet rejected
    assert.throws(
      () => insertSem.run('sm_bad_5', 'group', 'g1', null, 'group_context', null, 'location', '群友大多在上海', '群友 大多 在 上海', 'confirmed', now, now, now),
      /CHECK constraint failed/,
    );

    // Valid rows succeed, including confirmed + tentative coexisting for a single-value facet (no UNIQUE)
    insertSem.run('sm_ok_1', 'dm', 'u1', 'u1', 'user_profile', 'personal_fact', 'location', '常住北京', '常住 北京', 'confirmed', now, now, now);
    insertSem.run('sm_ok_2', 'dm', 'u1', 'u1', 'user_profile', 'personal_fact', 'location', '可能搬到上海', '可能 搬到 上海', 'tentative', now, now, now);
    insertSem.run('sm_ok_3', 'group_member', 'g1', 'u1', 'user_profile', 'identity', 'group_role', '群管理员', '群 管理员', 'confirmed', now, now, now);
    insertSem.run('sm_ok_4', 'group', 'g1', null, 'group_context', null, 'group_purpose', '技术交流群', '技术 交流 群', 'confirmed', now, now, now);
    insertSem.run('sm_ok_5', 'group', 'g1', null, 'domain_fact', null, null, '部署在阿里云', '部署 在 阿里云', 'confirmed', now, now, now);

    assert.equal(db.prepare('SELECT count(*) FROM semantic_memories').pluck().get(), 5);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
