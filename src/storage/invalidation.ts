import type Database from 'better-sqlite3';
import type { EpisodeScopeType, Scope } from '../types.js';

function toEpisodeScope(scope: Scope): EpisodeScopeType {
  return scope === 'private' ? 'dm' : 'group';
}

export function createInvalidation(db: Database.Database, onInvalidated?: (reason: string) => void) {
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS affected (
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (kind, scope, chat_id, id)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS touched_semantics (
      id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS touched_semantic_edges (
      id TEXT PRIMARY KEY
    ) WITHOUT ROWID;
  `);

  const clearAffected = db.prepare('DELETE FROM affected');
  const clearTouchedSem = db.prepare('DELETE FROM touched_semantics');
  const clearTouchedEdges = db.prepare('DELETE FROM touched_semantic_edges');
  const seed = db.prepare('INSERT OR IGNORE INTO affected VALUES (?, ?, ?, ?)');

  const epoch = db.prepare<[], number>(
    `SELECT CAST(value AS INTEGER) FROM system_meta WHERE key = 'reply_governance_epoch'`,
  ).pluck();
  const advanceEpoch = db.prepare(
    `UPDATE system_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'reply_governance_epoch'`,
  );

  // Check whether a message ID is already tracked in any surviving table.
  const knownSource = db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM raw_episodes WHERE scope = @scope AND chat_id = @chatId AND message_id = @id) OR
    EXISTS (SELECT 1 FROM episode_sources WHERE scope = @scope AND chat_id = @chatId AND message_id = @id) OR
    EXISTS (SELECT 1 FROM edge_sources WHERE scope = @scope AND chat_id = @chatId AND message_id = @id) OR
    EXISTS (SELECT 1 FROM reply_sources WHERE kind = 'raw' AND scope = @scope AND chat_id = @chatId AND id = @id)`);

  const remember = db.prepare(`INSERT OR IGNORE INTO recalled_messages(scope, chat_id, message_id)
    SELECT scope, chat_id, id FROM affected WHERE kind = 'raw'`);
  const rememberRejected = db.prepare(
    `INSERT OR IGNORE INTO recalled_messages(scope, chat_id, message_id) VALUES (?, ?, ?)`,
  );

  const redactRaw = db.prepare(`UPDATE raw_episodes SET recalled = 1, content = '' WHERE recalled = 0
    AND (scope, chat_id, message_id) IN (SELECT scope, chat_id, id FROM affected WHERE kind = 'raw')`);
  const dropImages = db.prepare(`DELETE FROM raw_images WHERE raw_rowid IN (
    SELECT rowid FROM raw_episodes WHERE recalled = 1
      AND (scope, chat_id, message_id) IN (SELECT scope, chat_id, id FROM affected WHERE kind = 'raw'))`);

  // Direct keyword matches for explicit `/imem forget`.
  const matchRaw = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'raw', scope, chat_id, message_id FROM raw_episodes
    WHERE scope = @scope AND chat_id = @chatId AND recalled = 0
      AND (@target IS NULL OR user_id = @target)
      AND contains_keyword(content, @keyword)`);

  const matchEpisodes = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'episode', '', '', e.id FROM episodes e
    WHERE e.scope_type = @epScope AND e.chat_id = @chatId AND e.deleted = 0
      AND contains_keyword(e.topic || char(10) || e.summary, @keyword)
      AND (@target IS NULL OR EXISTS (
        SELECT 1 FROM episode_participants p WHERE p.episode_id = e.id AND p.user_id = @target
      ))`);

  const matchSemantics = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'semantic', '', '', sm.id FROM semantic_memories sm
    WHERE sm.deleted = 0 AND sm.chat_id = @chatId
      AND ((@epScope = 'dm' AND sm.scope_type = 'dm')
        OR (@epScope = 'group' AND sm.scope_type IN ('group', 'group_member')))
      AND (@epScope = 'dm' OR @target IS NULL OR sm.subject_id = @target)
      AND contains_keyword(sm.content, @keyword)`);

  const matchSemanticEdges = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'semantic_edge', '', '', e.id
    FROM semantic_graph_edges e
    JOIN semantic_graph_nodes sn ON sn.id = e.source_node_id
    JOIN semantic_graph_nodes tn ON tn.id = e.target_node_id
    WHERE e.deleted = 0 AND e.scope_type = @epScope AND e.chat_id = @chatId
      AND (contains_keyword(e.label, @keyword) OR contains_keyword(sn.name, @keyword) OR contains_keyword(tn.name, @keyword))
      AND (@epScope = 'dm' OR @target IS NULL
        OR (sn.node_type = 'User' AND sn.canonical_key = @target)
        OR (tn.node_type = 'User' AND tn.canonical_key = @target))`);

  const recordTombstone = db.prepare(`INSERT INTO forget_tombstones(scope, chat_id, target_user_id, keyword, created_at, through_rowid)
    VALUES (@scope, @chatId, @target, @keyword, @now,
      (SELECT coalesce(max(rowid), 0) FROM raw_episodes WHERE scope = @scope AND chat_id = @chatId))`);

  // Hop 1: raw -> episodes (via episode_sources) and raw -> rule-based graph_edges (via edge_sources).
  const expandRawToEpisodes = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'episode', '', '', es.episode_id
    FROM episode_sources es
    JOIN affected a ON a.kind = 'raw' AND a.scope = es.scope AND a.chat_id = es.chat_id AND a.id = es.message_id`);

  const expandRawToGraph = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'graph', s.scope, s.chat_id, CAST(s.edge_id AS TEXT)
    FROM edge_sources s
    JOIN affected a ON a.kind = 'raw' AND a.scope = s.scope AND a.chat_id = s.chat_id AND a.id = s.message_id`);

  // Hop 2: deleted episodes -> detach semantic_sources / semantic_graph_edge_sources,
  // and cascade-delete only those auto semantics / graph edges with 0 remaining live episodes.
  const collectTouchedSemantics = db.prepare(`INSERT OR IGNORE INTO touched_semantics
    SELECT ss.semantic_id FROM semantic_sources ss
    JOIN affected a ON a.kind = 'episode' AND a.id = ss.episode_id`);

  const detachSemanticSources = db.prepare(`DELETE FROM semantic_sources
    WHERE episode_id IN (SELECT id FROM affected WHERE kind = 'episode')`);

  const cascadeOrphanSemantics = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'semantic', '', '', sm.id
    FROM semantic_memories sm
    JOIN touched_semantics ts ON ts.id = sm.id
    WHERE sm.deleted = 0 AND sm.origin = 'auto'
      AND NOT EXISTS (
        SELECT 1 FROM semantic_sources ss
        JOIN episodes ep ON ep.id = ss.episode_id
        WHERE ss.semantic_id = sm.id AND ep.deleted = 0
      )`);

  const collectTouchedSemanticEdges = db.prepare(`INSERT OR IGNORE INTO touched_semantic_edges
    SELECT es.edge_id FROM semantic_graph_edge_sources es
    JOIN affected a ON a.kind = 'episode' AND a.id = es.episode_id`);

  const detachSemanticEdgeSources = db.prepare(`DELETE FROM semantic_graph_edge_sources
    WHERE episode_id IN (SELECT id FROM affected WHERE kind = 'episode')`);

  const cascadeOrphanSemanticEdges = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'semantic_edge', '', '', e.id
    FROM semantic_graph_edges e
    JOIN touched_semantic_edges te ON te.id = e.id
    WHERE e.deleted = 0
      AND NOT EXISTS (
        SELECT 1 FROM semantic_graph_edge_sources es
        JOIN episodes ep ON ep.id = es.episode_id
        WHERE es.edge_id = e.id AND ep.deleted = 0
      )`);

  // Propagate to bot replies that relied on any affected raw / episode / semantic / graph item.
  const expandReplies = db.prepare(`INSERT OR IGNORE INTO affected
    SELECT 'raw', rs.reply_scope, rs.reply_chat_id, rs.reply_message_id
    FROM reply_sources rs
    JOIN affected a
      ON rs.kind = a.kind AND rs.scope = a.scope AND rs.chat_id = a.chat_id AND rs.id = a.id`);

  const deleteEpisodes = db.prepare(`UPDATE episodes SET deleted = 1
    WHERE deleted = 0 AND id IS NOT @preserve AND id IN (SELECT id FROM affected WHERE kind = 'episode')`);
  const deleteSemantics = db.prepare(`UPDATE semantic_memories SET deleted = 1, updated_at = @now
    WHERE deleted = 0 AND id IS NOT @preserve AND id IN (SELECT id FROM affected WHERE kind = 'semantic')`);
  const dropSemanticExclusions = db.prepare(`DELETE FROM semantic_exclusions
    WHERE semantic_id IN (SELECT id FROM affected WHERE kind = 'semantic')`);
  const deleteSemanticEdges = db.prepare(`UPDATE semantic_graph_edges SET deleted = 1, updated_at = @now
    WHERE deleted = 0 AND id IN (SELECT id FROM affected WHERE kind = 'semantic_edge')`);
  const invalidateGraphEdges = db.prepare(`UPDATE graph_edges SET invalid_at = @now, updated_at = @now
    WHERE invalid_at IS NULL AND id IN (SELECT CAST(id AS INTEGER) FROM affected WHERE kind = 'graph')`);

  const bump = db.prepare(`INSERT INTO chat_governance(scope, chat_id, collect_enabled, governance_epoch, updated_at)
    SELECT scope, chat_id, 1, 1, @now FROM (
      SELECT scope, chat_id FROM affected WHERE kind = 'raw'
      UNION SELECT CASE e.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END, e.chat_id
        FROM episodes e JOIN affected a ON a.kind = 'episode' AND a.id = e.id
      UNION SELECT CASE sm.scope_type WHEN 'dm' THEN 'private' ELSE 'group' END, sm.chat_id
        FROM semantic_memories sm JOIN affected a ON a.kind = 'semantic' AND a.id = sm.id
      UNION SELECT @scope, @chatId WHERE @scope IS NOT NULL
    ) WHERE scope IN ('private', 'group') ON CONFLICT(scope, chat_id) DO UPDATE SET
    governance_epoch = governance_epoch + 1, updated_at = excluded.updated_at`);

  const localPeople = db.prepare<{ scope: Scope; epScope: EpisodeScopeType; chatId: string }, string>(`
    SELECT user_id FROM raw_episodes r JOIN affected a
      ON a.kind = 'raw' AND a.scope = r.scope AND a.chat_id = r.chat_id AND a.id = r.message_id
      WHERE r.scope = @scope AND r.chat_id = @chatId
    UNION SELECT p.user_id FROM episode_participants p JOIN episodes e ON e.id = p.episode_id
      JOIN affected a ON a.kind = 'episode' AND a.id = e.id
      WHERE e.scope_type = @epScope AND e.chat_id = @chatId
    UNION SELECT sm.subject_id FROM semantic_memories sm JOIN affected a ON a.kind = 'semantic' AND a.id = sm.id
      WHERE sm.chat_id = @chatId AND sm.subject_id IS NOT NULL
    UNION SELECT platform_user_id FROM graph_nodes WHERE scope = @scope AND chat_id = @chatId
      AND platform_user_id IS NOT NULL
    ORDER BY 1
  `).pluck();

  function clearTemp() {
    clearAffected.run();
    clearTouchedSem.run();
    clearTouchedEdges.run();
  }

  // ADR-0019: Platform recall only redacts raw text and deletes raw images; it never deletes
  // already-persisted episodes, semantic memories, semantic graph edges, or rule-based graph edges.
  const recall = db.transaction((scope: Scope, chatId: string, id: string, allowed: boolean) => {
    if (!allowed && !knownSource.get({ scope, chatId, id })) return { persisted: false };
    seed.run('raw', scope, chatId, id);
    const params = { scope, chatId, now: Date.now() };
    const tombstonesAdded = remember.run().changes;
    const redactedEpisodesCount = redactRaw.run().changes;
    if (redactedEpisodesCount) dropImages.run();
    const changed = Boolean(tombstonesAdded || redactedEpisodesCount);
    if (changed) {
      bump.run(params);
      advanceEpoch.run();
    }
    clearTemp();
    return changed ? { persisted: true } : { persisted: false, duplicate: true as const };
  });

  function runForgetCascade(scope: Scope, chatId: string, target: string | null, keyword: string) {
    const now = Date.now();
    const epScope = toEpisodeScope(scope);
    const params = { scope, epScope, chatId, target, keyword, now, preserve: null as string | null };

    matchRaw.run(params);
    matchEpisodes.run(params);
    matchSemantics.run(params);
    matchSemanticEdges.run(params);
    recordTombstone.run(params);

    // Hop 1
    expandRawToEpisodes.run();
    expandRawToGraph.run();

    // Mark episodes deleted first so Hop 2 NOT EXISTS check sees their deleted = 1 state.
    const deletedEpisodesCount = deleteEpisodes.run(params).changes;

    // Hop 2
    collectTouchedSemantics.run();
    detachSemanticSources.run();
    cascadeOrphanSemantics.run();

    collectTouchedSemanticEdges.run();
    detachSemanticEdgeSources.run();
    cascadeOrphanSemanticEdges.run();

    // Reply propagation (one pass covers replies citing affected raw/episode/semantic/graph).
    expandReplies.run();

    remember.run();
    const redactedEpisodesCount = redactRaw.run().changes;
    if (redactedEpisodesCount) dropImages.run();
    const deletedSemanticCount = deleteSemantics.run(params).changes;
    if (deletedSemanticCount) dropSemanticExclusions.run();
    const deletedSemanticEdgesCount = deleteSemanticEdges.run(params).changes;
    const invalidatedEdgesCount = invalidateGraphEdges.run(params).changes;

    const changed = Boolean(
      redactedEpisodesCount || deletedEpisodesCount || deletedSemanticCount ||
      deletedSemanticEdgesCount || invalidatedEdgesCount,
    );
    const clearedPersonaUserIds = changed ? localPeople.all({ scope, epScope, chatId }) : [];

    bump.run(params);
    advanceEpoch.run();
    clearTemp();

    return {
      redactedEpisodesCount,
      deletedMemoriesCount: deletedEpisodesCount + deletedSemanticCount,
      deletedEpisodesCount,
      deletedSemanticCount,
      deletedSemanticEdgesCount,
      invalidatedEdgesCount,
      clearedPersonaUserIds,
    };
  }

  const forget = db.transaction((scope: Scope, chatId: string, target: string | null, keyword: string) => (
    runForgetCascade(scope, chatId, target, keyword)
  ));

  const previewForget = db.transaction((scope: Scope, chatId: string, target: string | null, keyword: string) => {
    db.exec('SAVEPOINT preview_forget');
    try {
      return runForgetCascade(scope, chatId, target, keyword);
    } finally {
      db.exec('ROLLBACK TO SAVEPOINT preview_forget');
      db.exec('RELEASE SAVEPOINT preview_forget');
      clearTemp();
    }
  });

  const revokeSource = db.transaction((kind: 'episode' | 'semantic' | 'profile' | 'memory', id: string) => {
    const normalizedKind = kind === 'profile' || kind === 'memory' ? 'semantic' : kind;
    seed.run(normalizedKind, '', '', id);
    const params = { scope: null as Scope | null, chatId: '', now: Date.now(), preserve: id };
    expandReplies.run();
    remember.run();
    const redacted = redactRaw.run().changes;
    if (redacted) dropImages.run();
    bump.run(params);
    advanceEpoch.run();
    clearTemp();
  });

  const revokeGraph = db.transaction((chatId: string, ids: readonly number[], now: number) => {
    for (const id of ids) seed.run('graph', 'group', chatId, String(id));
    const params = { scope: 'group' as const, chatId, now };
    expandReplies.run();
    const redacted = redactRaw.run().changes;
    if (redacted) dropImages.run();
    const invalidated = invalidateGraphEdges.run(params).changes;
    const changed = Boolean(redacted || invalidated);
    if (changed) {
      bump.run(params);
      advanceEpoch.run();
    }
    clearTemp();
    return changed;
  });

  return {
    revokeGraph: (chatId: string, ids: readonly number[], now: number) => {
      const changed = revokeGraph(chatId, ids, now);
      if (changed) onInvalidated?.('revoke_graph');
    },
    recall: (scope: Scope, chatId: string, id: string, allowed: boolean) => {
      const result = recall(scope, chatId, id, allowed);
      if (result.persisted) onInvalidated?.('recall');
      return result;
    },
    forget: (scope: Scope, chatId: string, target: string | null, keyword: string) => {
      const result = forget(scope, chatId, target, keyword);
      onInvalidated?.('forget');
      return result;
    },
    previewForget: (scope: Scope, chatId: string, target: string | null, keyword: string) => previewForget(scope, chatId, target, keyword),
    revokeSource: (kind: 'episode' | 'semantic' | 'profile' | 'memory', id: string) => {
      revokeSource(kind, id);
      onInvalidated?.('revoke_source');
    },
    epoch: () => epoch.get()!,
    advanceEpoch: (reason = 'epoch') => {
      advanceEpoch.run();
      onInvalidated?.(reason);
    },
    rejectReply: (scope: Scope, chatId: string, id: string) => rememberRejected.run(scope, chatId, id),
  };
}
