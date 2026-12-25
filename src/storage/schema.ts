// Local copies of inbound images kept for extraction, one row per image of a raw episode.
// The foreign key cascades with the raw episode, so retention, recall and forget cannot leave
// image bytes behind.
export const rawImagesDdl = `
CREATE TABLE IF NOT EXISTS raw_images (
  raw_rowid INTEGER NOT NULL REFERENCES raw_episodes(rowid) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (raw_rowid, ordinal)
);
`;

/**
 * Tables that survive a destructive rebuild: raw text, images, retention bookkeeping and the
 * governance/privacy policy state a host and user rely on (recall, forget, opt-out, group policy,
 * member names, group titles, Group->DM sync switches and cross-scene scope grants).
 */
const baseSchema = `
CREATE TABLE system_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE chat_governance (
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  collect_enabled INTEGER NOT NULL DEFAULT 0,
  governance_epoch INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, chat_id)
);

CREATE TABLE user_opt_out (
  user_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE member_dm_sync (
  user_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, group_id)
) WITHOUT ROWID;

CREATE TABLE scope_grants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  source_scope_type TEXT NOT NULL CHECK (source_scope_type IN ('dm', 'group_member')),
  source_group_id TEXT CHECK (
    (source_scope_type = 'dm' AND source_group_id IS NULL)
    OR (source_scope_type = 'group_member' AND source_group_id IS NOT NULL AND source_group_id <> '')
  ),
  sub_category TEXT NOT NULL CHECK (sub_category IN ('*', 'identity', 'personal_fact', 'preference')),
  target_group_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_scope_grants_unique
  ON scope_grants(owner_user_id, source_scope_type, coalesce(source_group_id, ''), sub_category, target_group_id);
CREATE INDEX idx_scope_grants_target ON scope_grants(target_group_id, owner_user_id);

CREATE TABLE forget_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  target_user_id TEXT,
  keyword TEXT,
  created_at INTEGER NOT NULL,
  through_rowid INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_tombstones_chat_time ON forget_tombstones(scope, chat_id, created_at DESC);

CREATE TABLE chat_members (
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, chat_id, user_id)
);

-- Group display names, captured opportunistically from inbound events. Kept out of chat_governance
-- on purpose: that table's collect_enabled default and pause triggers must never be touched just to
-- remember a title.
CREATE TABLE chat_titles (
  group_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE raw_episodes (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  content TEXT NOT NULL,
  is_self INTEGER NOT NULL DEFAULT 0,
  timestamp INTEGER NOT NULL,
  recalled INTEGER NOT NULL DEFAULT 0,
  sender_role TEXT DEFAULT NULL CHECK (sender_role IS NULL OR sender_role IN ('owner', 'admin', 'member')),
  reply_to_id TEXT DEFAULT NULL,
  event_type TEXT NOT NULL DEFAULT 'msg' CHECK (event_type IN ('msg', 'notice')),
  notice_event TEXT DEFAULT NULL CHECK (notice_event IS NULL OR notice_event IN (
    'group_ban', 'group_increase', 'group_decrease', 'group_admin', 'essence', 'poke'
  )),
  UNIQUE(scope, chat_id, message_id)
);
CREATE INDEX idx_raw_ep_chat_time
  ON raw_episodes(scope, chat_id, timestamp DESC) WHERE recalled = 0;
CREATE INDEX idx_raw_ep_chat_user_time
  ON raw_episodes(scope, chat_id, user_id, timestamp DESC) WHERE recalled = 0;
CREATE INDEX idx_raw_ep_cursor
  ON raw_episodes(scope, chat_id, rowid) WHERE recalled = 0;

CREATE INDEX idx_raw_ep_retention ON raw_episodes(timestamp);

${rawImagesDdl}

CREATE TABLE raw_retention_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  expired_through INTEGER NOT NULL DEFAULT -1
);
INSERT INTO raw_retention_state(singleton, row_count) VALUES (1, 0);

CREATE TRIGGER raw_retention_count_insert AFTER INSERT ON raw_episodes BEGIN
  UPDATE raw_retention_state SET row_count = row_count + 1 WHERE singleton = 1;
END;
CREATE TRIGGER raw_retention_count_delete AFTER DELETE ON raw_episodes BEGIN
  UPDATE raw_retention_state SET row_count = row_count - 1 WHERE singleton = 1;
END;

CREATE TABLE raw_retention_receipts (
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  PRIMARY KEY (scope, chat_id, message_id)
);
CREATE INDEX idx_raw_retention_receipt_time ON raw_retention_receipts(timestamp);

CREATE TABLE recalled_messages (
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (scope, chat_id, message_id)
);

CREATE TABLE extraction_cursors (
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  last_extracted_rowid INTEGER NOT NULL DEFAULT 0,
  last_extract_at INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, chat_id)
);
`;

/**
 * 规则互动社交图谱（reply / mention / poke / ping_pong），由消息采集阶段的规则信号实时维护，
 * 不依赖 LLM 离线重放，因此归属基表并在破坏性重建派生表时保留。
 */
export const socialGraphBaseDdl = `
CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  name TEXT NOT NULL,
  platform_user_id TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_chat_name ON graph_nodes(scope, chat_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_uid
  ON graph_nodes(scope, chat_id, platform_user_id) WHERE platform_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS graph_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  target_id TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  valid_from INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  invalid_at INTEGER DEFAULT NULL,
  anchor_message_id TEXT,
  FOREIGN KEY(source_id) REFERENCES graph_nodes(id),
  FOREIGN KEY(target_id) REFERENCES graph_nodes(id)
);
CREATE INDEX IF NOT EXISTS idx_edges_active ON graph_edges(scope, chat_id, invalid_at, source_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON graph_edges(scope, chat_id, invalid_at, target_id);
CREATE INDEX IF NOT EXISTS idx_graph_ping_anchor ON graph_edges(scope, chat_id, anchor_message_id)
  WHERE relation = 'ping_pong' AND invalid_at IS NULL;

CREATE TABLE IF NOT EXISTS edge_sources (
  edge_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (edge_id, scope, chat_id, message_id),
  FOREIGN KEY(edge_id) REFERENCES graph_edges(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_edge_src_msg ON edge_sources(scope, chat_id, message_id);

CREATE TABLE IF NOT EXISTS graph_turn_signals (
  raw_rowid INTEGER PRIMARY KEY REFERENCES raw_episodes(rowid) ON DELETE CASCADE,
  targets TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_turn_order ON raw_episodes(scope, chat_id, timestamp, rowid) WHERE is_self = 0;
`;

/**
 * Every table derived from raw episodes. A rebuild drops these and recreates them from this DDL,
 * so the initial build, destructive schema upgrades and offline backfills cannot drift apart.
 * The seed rows are written with OR REPLACE: re-running the block after a rebuild resets the vector
 * watermarks to a consistent zero instead of colliding with the surviving `system_meta`.
 */
export const derivedSchema = `
CREATE TABLE episodes (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group')),
  chat_id TEXT NOT NULL,
  event_date_start TEXT NOT NULL,
  event_date_end TEXT NOT NULL,
  start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL,
  topic TEXT NOT NULL,
  summary TEXT NOT NULL,
  summary_segmented TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('resolved', 'ongoing', 'open_question', 'casual')),
  salience_score INTEGER NOT NULL CHECK (salience_score BETWEEN 1 AND 5),
  semantic_processed INTEGER NOT NULL DEFAULT 0 CHECK (semantic_processed IN (0, 1)),
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  edited_at INTEGER DEFAULT NULL
);
CREATE INDEX idx_ep_chat_time ON episodes(scope_type, chat_id, end_ts DESC) WHERE deleted = 0;
CREATE INDEX idx_ep_date ON episodes(scope_type, chat_id, event_date_start, event_date_end) WHERE deleted = 0;
CREATE INDEX idx_ep_pending_sem ON episodes(semantic_processed, salience_score, end_ts) WHERE deleted = 0;

CREATE TABLE episode_sources (
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('private', 'group')),
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (episode_id, scope, chat_id, message_id)
) WITHOUT ROWID;
CREATE INDEX idx_ep_src_msg ON episode_sources(scope, chat_id, message_id);

CREATE TABLE episode_participants (
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  PRIMARY KEY (episode_id, user_id)
) WITHOUT ROWID;
CREATE INDEX idx_ep_part_user ON episode_participants(user_id, episode_id);

CREATE VIEW episodes_fts_content AS
  SELECT rowid, summary_segmented FROM episodes WHERE deleted = 0;

CREATE VIRTUAL TABLE episodes_fts USING fts5(
  summary_segmented,
  content='episodes_fts_content',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER trg_ep_ai AFTER INSERT ON episodes
WHEN new.deleted = 0
BEGIN
  INSERT INTO episodes_fts(rowid, summary_segmented) VALUES (new.rowid, new.summary_segmented);
END;

CREATE TRIGGER trg_ep_au_del BEFORE UPDATE OF summary_segmented, deleted ON episodes
WHEN old.deleted = 0
BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, summary_segmented)
    VALUES('delete', old.rowid, old.summary_segmented);
END;

CREATE TRIGGER trg_ep_au_ins AFTER UPDATE OF summary_segmented, deleted ON episodes
WHEN new.deleted = 0
BEGIN
  INSERT INTO episodes_fts(rowid, summary_segmented)
    VALUES (new.rowid, new.summary_segmented);
END;

CREATE TRIGGER trg_ep_ad AFTER DELETE ON episodes
WHEN old.deleted = 0
BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, summary_segmented)
    VALUES('delete', old.rowid, old.summary_segmented);
END;

CREATE TABLE semantic_memories (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group_member', 'group')),
  chat_id TEXT NOT NULL,
  subject_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('user_profile', 'group_context', 'domain_fact')),
  sub_category TEXT CHECK (
    (category = 'user_profile' AND sub_category IN ('identity', 'personal_fact', 'preference'))
    OR (category <> 'user_profile' AND sub_category IS NULL)
  ),
  facet TEXT DEFAULT NULL CHECK (
    facet IS NULL OR facet IN (
      'real_name', 'alias', 'group_role', 'gender', 'occupation',
      'location', 'timezone', 'birthday', 'external_account', 'comm_style', 'routine',
      'group_purpose', 'group_rule', 'group_vibe'
    )
  ),
  content TEXT NOT NULL,
  content_segmented TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'tentative', 'superseded', 'expired')),
  origin TEXT NOT NULL DEFAULT 'auto' CHECK (origin IN ('auto', 'manual')),
  temporal_type TEXT NOT NULL DEFAULT 'permanent' CHECK (temporal_type IN ('permanent', 'transient')),
  valid_until INTEGER DEFAULT NULL,
  evidence_count INTEGER NOT NULL DEFAULT 1,
  last_evidence_day TEXT,
  tentative_expires_at INTEGER DEFAULT NULL,
  predecessor_id TEXT REFERENCES semantic_memories(id) ON DELETE SET NULL,
  superseded_by TEXT REFERENCES semantic_memories(id) ON DELETE SET NULL,
  recall_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_supported_at INTEGER NOT NULL,
  edited_at INTEGER DEFAULT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  CHECK (scope_type <> 'group_member' OR (subject_id IS NOT NULL AND subject_id <> '')),
  CHECK (category <> 'user_profile' OR (subject_id IS NOT NULL AND subject_id <> '')),
  CHECK (category <> 'group_context' OR scope_type = 'group'),
  CHECK (category <> 'domain_fact' OR facet IS NULL),
  CHECK (facet IS NULL OR facet <> 'group_role' OR scope_type = 'group_member'),
  CHECK (facet IS NULL OR facet NOT IN ('group_purpose', 'group_rule', 'group_vibe') OR category = 'group_context'),
  CHECK (category <> 'group_context' OR facet IS NULL OR facet IN ('group_purpose', 'group_rule', 'group_vibe'))
);
CREATE INDEX idx_sem_scope_status ON semantic_memories(scope_type, chat_id, subject_id, status) WHERE deleted = 0;
CREATE INDEX idx_sem_subject_confirmed ON semantic_memories(subject_id, category, sub_category)
  WHERE deleted = 0 AND status = 'confirmed';
CREATE INDEX idx_sem_tentative ON semantic_memories(tentative_expires_at) WHERE deleted = 0 AND status = 'tentative';
CREATE INDEX idx_sem_facet_lookup
  ON semantic_memories(scope_type, chat_id, subject_id, facet)
  WHERE deleted = 0 AND facet IS NOT NULL AND status IN ('confirmed', 'tentative');

CREATE TABLE semantic_sources (
  semantic_id TEXT NOT NULL REFERENCES semantic_memories(id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  evidence_day TEXT NOT NULL,
  PRIMARY KEY (semantic_id, episode_id)
) WITHOUT ROWID;
CREATE INDEX idx_sem_src_ep ON semantic_sources(episode_id, semantic_id);

CREATE VIEW semantic_fts_content AS
  SELECT rowid, content_segmented FROM semantic_memories WHERE deleted = 0 AND status = 'confirmed';

CREATE VIRTUAL TABLE semantic_fts USING fts5(
  content_segmented,
  content='semantic_fts_content',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER trg_sem_ai AFTER INSERT ON semantic_memories
WHEN new.deleted = 0 AND new.status = 'confirmed'
BEGIN
  INSERT INTO semantic_fts(rowid, content_segmented) VALUES (new.rowid, new.content_segmented);
END;

CREATE TRIGGER trg_sem_au_del BEFORE UPDATE OF content_segmented, deleted, status ON semantic_memories
WHEN old.deleted = 0 AND old.status = 'confirmed'
BEGIN
  INSERT INTO semantic_fts(semantic_fts, rowid, content_segmented)
    VALUES('delete', old.rowid, old.content_segmented);
END;

CREATE TRIGGER trg_sem_au_ins AFTER UPDATE OF content_segmented, deleted, status ON semantic_memories
WHEN new.deleted = 0 AND new.status = 'confirmed'
BEGIN
  INSERT INTO semantic_fts(rowid, content_segmented)
    VALUES (new.rowid, new.content_segmented);
END;

CREATE TRIGGER trg_sem_ad AFTER DELETE ON semantic_memories
WHEN old.deleted = 0 AND old.status = 'confirmed'
BEGIN
  INSERT INTO semantic_fts(semantic_fts, rowid, content_segmented)
    VALUES('delete', old.rowid, old.content_segmented);
END;

CREATE TABLE semantic_graph_nodes (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group')),
  chat_id TEXT NOT NULL,
  node_type TEXT NOT NULL CHECK (node_type IN ('User', 'Group', 'Entity', 'Role')),
  canonical_key TEXT NOT NULL,
  name TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope_type, chat_id, node_type, canonical_key)
);

CREATE TABLE semantic_graph_edges (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group')),
  chat_id TEXT NOT NULL,
  source_node_id TEXT NOT NULL REFERENCES semantic_graph_nodes(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL CHECK (relation_type IN (
    'RELATED_TO', 'REPORTS_TO', 'COLLABORATES_WITH', 'HAS_ROLE',
    'OWNS', 'PARTICIPATES_IN', 'DEPENDS_ON', 'PART_OF'
  )),
  label TEXT NOT NULL,
  target_node_id TEXT NOT NULL REFERENCES semantic_graph_nodes(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'tentative', 'superseded', 'expired')),
  evidence_count INTEGER NOT NULL DEFAULT 1,
  last_evidence_day TEXT,
  tentative_expires_at INTEGER DEFAULT NULL,
  superseded_by TEXT REFERENCES semantic_graph_edges(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  last_supported_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))
);
CREATE INDEX idx_sg_edges_src ON semantic_graph_edges(scope_type, chat_id, source_node_id, status) WHERE deleted = 0;
CREATE INDEX idx_sg_edges_tgt ON semantic_graph_edges(scope_type, chat_id, target_node_id, status) WHERE deleted = 0;

CREATE TABLE semantic_graph_edge_sources (
  edge_id TEXT NOT NULL REFERENCES semantic_graph_edges(id) ON DELETE CASCADE,
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  PRIMARY KEY (edge_id, episode_id)
) WITHOUT ROWID;
CREATE INDEX idx_sg_edge_src_ep ON semantic_graph_edge_sources(episode_id, edge_id);

CREATE TABLE semantic_exclusions (
  semantic_id TEXT NOT NULL REFERENCES semantic_memories(id) ON DELETE CASCADE,
  target_group_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (semantic_id, target_group_id)
) WITHOUT ROWID;

CREATE TABLE reflection_cursors (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group')),
  chat_id TEXT NOT NULL,
  last_reflected_at INTEGER NOT NULL DEFAULT 0,
  last_reflected_episode_rowid INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_type, chat_id)
) WITHOUT ROWID;

CREATE TABLE vector_entries (
  vec_id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('episode', 'semantic')),
  target_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('dm', 'group_member', 'group')),
  chat_id TEXT NOT NULL,
  subject_id TEXT,
  valid_until INTEGER DEFAULT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE(target_type, target_id)
);
CREATE INDEX idx_vec_entries_filter ON vector_entries(active, target_type, scope_type, chat_id);

CREATE TABLE memory_vectors (
  vec_id INTEGER NOT NULL REFERENCES vector_entries(vec_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1,
  vec BLOB NOT NULL,
  PRIMARY KEY (vec_id, generation)
);
CREATE INDEX idx_mem_vec_gen ON memory_vectors(generation, vec_id);

CREATE TABLE vector_index_journal (
  seq INTEGER PRIMARY KEY,
  row_key INTEGER,
  previous_key INTEGER
);

CREATE TRIGGER trg_ep_vec_invalidate AFTER UPDATE OF topic, summary, deleted ON episodes
WHEN old.topic IS NOT new.topic OR old.summary IS NOT new.summary OR old.deleted IS NOT new.deleted
BEGIN
  DELETE FROM memory_vectors
    WHERE vec_id IN (SELECT vec_id FROM vector_entries WHERE target_type = 'episode' AND target_id = new.id)
      AND (old.topic IS NOT new.topic OR old.summary IS NOT new.summary OR new.deleted = 1);
  UPDATE vector_entries
    SET active = CASE WHEN new.deleted = 0 THEN 1 ELSE 0 END
    WHERE target_type = 'episode' AND target_id = new.id AND old.deleted IS NOT new.deleted;
END;

CREATE TRIGGER trg_ep_vec_ad AFTER DELETE ON episodes
BEGIN
  DELETE FROM vector_entries WHERE target_type = 'episode' AND target_id = old.id;
END;

CREATE TRIGGER trg_sem_vec_invalidate AFTER UPDATE OF content, status, deleted, valid_until ON semantic_memories
WHEN old.content IS NOT new.content
  OR old.status IS NOT new.status
  OR old.deleted IS NOT new.deleted
  OR old.valid_until IS NOT new.valid_until
BEGIN
  DELETE FROM memory_vectors
    WHERE vec_id IN (SELECT vec_id FROM vector_entries WHERE target_type = 'semantic' AND target_id = new.id)
      AND (old.content IS NOT new.content OR new.deleted = 1);
  UPDATE vector_entries
    SET active = CASE WHEN new.deleted = 0 AND new.status = 'confirmed' THEN 1 ELSE 0 END,
        valid_until = new.valid_until
    WHERE target_type = 'semantic' AND target_id = new.id
      AND (old.status IS NOT new.status OR old.deleted IS NOT new.deleted OR old.valid_until IS NOT new.valid_until);
END;

CREATE TRIGGER trg_sem_vec_ad AFTER DELETE ON semantic_memories
BEGIN
  DELETE FROM vector_entries WHERE target_type = 'semantic' AND target_id = old.id;
END;

CREATE TRIGGER trg_vec_source_ai AFTER INSERT ON memory_vectors
WHEN new.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_journal_seq' AND CAST(value AS INTEGER) < 9007199254740991
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
  INSERT INTO vector_index_journal(seq, row_key, previous_key)
    SELECT CAST(value AS INTEGER), new.vec_id, NULL FROM system_meta
    WHERE key = 'vector_journal_seq'
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
END;

CREATE TRIGGER trg_vec_source_ad AFTER DELETE ON memory_vectors
WHEN old.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_journal_seq' AND CAST(value AS INTEGER) < 9007199254740991
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
  INSERT INTO vector_index_journal(seq, row_key, previous_key)
    SELECT CAST(value AS INTEGER), old.vec_id, NULL FROM system_meta
    WHERE key = 'vector_journal_seq'
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
END;

CREATE TRIGGER trg_vec_source_au AFTER UPDATE ON memory_vectors
WHEN (new.vec_id IS NOT old.vec_id OR new.generation IS NOT old.generation OR new.vec IS NOT old.vec)
  AND (new.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
    OR old.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER))
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_journal_seq' AND CAST(value AS INTEGER) < 9007199254740991
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
  INSERT INTO vector_index_journal(seq, row_key, previous_key)
    SELECT CAST(value AS INTEGER), new.vec_id, CASE WHEN new.vec_id IS NOT old.vec_id THEN old.vec_id END FROM system_meta
    WHERE key = 'vector_journal_seq'
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
END;

CREATE TRIGGER trg_vec_entry_visibility_au AFTER UPDATE OF scope_type, chat_id, subject_id, valid_until, active ON vector_entries
WHEN (new.scope_type IS NOT old.scope_type OR new.chat_id IS NOT old.chat_id OR new.subject_id IS NOT old.subject_id
  OR new.valid_until IS NOT old.valid_until OR new.active IS NOT old.active)
  AND EXISTS (SELECT 1 FROM memory_vectors WHERE vec_id = new.vec_id
    AND generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER))
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_journal_seq' AND CAST(value AS INTEGER) < 9007199254740991
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
  INSERT INTO vector_index_journal(seq, row_key, previous_key)
    SELECT CAST(value AS INTEGER), new.vec_id, NULL FROM system_meta
    WHERE key = 'vector_journal_seq'
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
END;

CREATE TABLE reply_sources (
  reply_scope TEXT NOT NULL,
  reply_chat_id TEXT NOT NULL,
  reply_message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('raw', 'episode', 'semantic', 'semantic_edge', 'graph')),
  scope TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (reply_scope, reply_chat_id, reply_message_id, kind, scope, chat_id, id)
) WITHOUT ROWID;
CREATE INDEX idx_reply_sources_input ON reply_sources(kind, scope, chat_id, id);

INSERT OR REPLACE INTO system_meta(key, value) VALUES
  ('active_vector_generation', '0'),
  ('reply_governance_epoch', '0'),
  ('vector_source_seq', '0'),
  ('vector_journal_seq', '0'),
  ('vector_index_journal_active', '0');
`;

// Tables a destructive rebuild drops before it replays `derivedSchema`.
export const derivedTables = [
  'reply_sources',
  'vector_index_journal', 'memory_vectors', 'vector_entries',
  'reflection_cursors', 'semantic_exclusions',
  'semantic_graph_edge_sources', 'semantic_graph_edges', 'semantic_graph_nodes',
  'semantic_fts', 'semantic_sources', 'semantic_memories',
  'episodes_fts', 'episode_participants', 'episode_sources', 'episodes',
];

// Triggers, views and derived indexes cleaned up during a destructive rebuild.
export const derivedSchemaObjects = [
  'VIEW episodes_fts_content',
  'VIEW semantic_fts_content',
  'TRIGGER trg_ep_ai', 'TRIGGER trg_ep_au_del', 'TRIGGER trg_ep_au_ins', 'TRIGGER trg_ep_ad',
  'TRIGGER trg_sem_ai', 'TRIGGER trg_sem_au_del', 'TRIGGER trg_sem_au_ins', 'TRIGGER trg_sem_ad',
  'TRIGGER trg_ep_vec_invalidate', 'TRIGGER trg_ep_vec_ad',
  'TRIGGER trg_sem_vec_invalidate', 'TRIGGER trg_sem_vec_ad',
  'TRIGGER trg_vec_source_ai', 'TRIGGER trg_vec_source_ad', 'TRIGGER trg_vec_source_au',
  'TRIGGER trg_vec_entry_visibility_au',
];

export const governanceTriggersDdl = `
CREATE TRIGGER IF NOT EXISTS trg_chat_gov_pause_ai AFTER INSERT ON chat_governance
WHEN new.collect_enabled = 0
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_gov_pause_au AFTER UPDATE OF collect_enabled ON chat_governance
WHEN (new.collect_enabled = 0) IS NOT (old.collect_enabled = 0)
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_chat_gov_pause_ad AFTER DELETE ON chat_governance
WHEN old.collect_enabled = 0
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_vec_generation_au AFTER UPDATE OF value ON system_meta
WHEN new.key = 'active_vector_generation' AND new.value IS NOT old.value
BEGIN
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_source_seq' AND CAST(value AS INTEGER) < 9007199254740991;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'Vector source watermark unavailable') END;
  UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
    WHERE key = 'vector_journal_seq' AND CAST(value AS INTEGER) < 9007199254740991
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
  INSERT INTO vector_index_journal(seq, row_key, previous_key)
    SELECT CAST(value AS INTEGER), NULL, NULL FROM system_meta
    WHERE key = 'vector_journal_seq'
      AND (SELECT value FROM system_meta WHERE key = 'vector_index_journal_active') = '1';
END;
`;

export const initialSchema = `
${baseSchema}
${socialGraphBaseDdl}
${derivedSchema}
${governanceTriggersDdl}
`;
