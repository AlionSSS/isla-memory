export const sequenceKey = 'ann_drill_source_seq';
export const journalTable = 'ann_drill_changes';

// Only for fresh, isolated drill databases. TEMP triggers affect this writer connection alone.
// Several rows may change in one transaction: the clock is a watermark, not a batch count or log.
export function installDrillSourceClock(db, { journal = false } = {}) {
  const bump = (row = 'NULL', previous = 'NULL') => `BEGIN
    UPDATE system_meta SET value = CAST(value AS INTEGER) + 1
      WHERE key = '${sequenceKey}' AND CAST(value AS INTEGER) < ${Number.MAX_SAFE_INTEGER};
    SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'ANN drill source clock unavailable') END;
    ${journal ? `INSERT INTO ${journalTable}(seq, row_key, previous_key)
      SELECT CAST(value AS INTEGER), ${row}, ${previous} FROM system_meta WHERE key = '${sequenceKey}';` : ''}
  END;`;
  db.transaction(() => db.exec(`
    INSERT OR IGNORE INTO system_meta (key, value) VALUES ('${sequenceKey}', '0');
    ${journal ? `CREATE TABLE IF NOT EXISTS ${journalTable} (seq INTEGER PRIMARY KEY, row_key INTEGER, previous_key INTEGER);` : ''}

    CREATE TEMP TRIGGER ann_drill_vector_insert AFTER INSERT ON main.memory_vectors
      WHEN new.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
      ${bump('new.vec_id')}
    CREATE TEMP TRIGGER ann_drill_vector_delete AFTER DELETE ON main.memory_vectors
      WHEN old.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
      ${bump('old.vec_id')}
    CREATE TEMP TRIGGER ann_drill_vector_change AFTER UPDATE ON main.memory_vectors
      WHEN (new.vec_id IS NOT old.vec_id OR new.generation IS NOT old.generation OR new.vec IS NOT old.vec)
        AND (new.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER)
          OR old.generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER))
      ${bump('new.vec_id', 'CASE WHEN new.vec_id IS NOT old.vec_id THEN old.vec_id END')}

    CREATE TEMP TRIGGER ann_drill_memory_visibility AFTER UPDATE OF scope_type, chat_id, subject_id, active
      ON main.vector_entries
      WHEN (new.scope_type IS NOT old.scope_type OR new.chat_id IS NOT old.chat_id
        OR new.subject_id IS NOT old.subject_id OR new.active IS NOT old.active)
      AND EXISTS (SELECT 1 FROM memory_vectors WHERE vec_id = new.vec_id
        AND generation = CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER))
      ${bump('new.vec_id')}

    CREATE TEMP TRIGGER ann_drill_pause_insert AFTER INSERT ON main.chat_governance
      WHEN new.collect_enabled = 0 ${bump()}
    CREATE TEMP TRIGGER ann_drill_pause_change AFTER UPDATE OF collect_enabled ON main.chat_governance
      WHEN (new.collect_enabled = 0) IS NOT (old.collect_enabled = 0) ${bump()}
    CREATE TEMP TRIGGER ann_drill_pause_delete AFTER DELETE ON main.chat_governance
      WHEN old.collect_enabled = 0 ${bump()}

    CREATE TEMP TRIGGER ann_drill_generation AFTER UPDATE OF value ON main.system_meta
      WHEN new.key = 'active_vector_generation' AND new.value IS NOT old.value ${bump()}
  `))();
}

export function readDrillSourceStamp(db) {
  const stamp = db.prepare(`SELECT
    CAST((SELECT value FROM system_meta WHERE key = 'active_vector_generation') AS INTEGER) AS generation,
    CAST((SELECT value FROM system_meta WHERE key = ?) AS INTEGER) AS sequence`).get(sequenceKey);
  if (!Number.isSafeInteger(stamp.generation) || stamp.generation < 0 ||
      !Number.isSafeInteger(stamp.sequence) || stamp.sequence < 0) throw new Error('Missing ANN drill source stamp');
  return stamp;
}
