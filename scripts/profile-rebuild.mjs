// One-off maintenance tool for a gray deployment: throw away every derived table (memories,
// profiles, vector index state, graph projections) and restart extraction cursors, so the normal
// extraction path rebuilds everything from the surviving raw episodes. It runs the same DDL the
// initial schema uses, exposed for hosts that want to force a rebuild without changing
// `user_version`. Run with `--dry-run` (default) first, then `--apply` with the host stopped. The
// gray home is passed in: Core never assumes where a deployment lives.
//
//   node scripts/profile-rebuild.mjs --home <gray home> [--apply]
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { derivedSchema, derivedSchemaObjects, derivedTables } from '../dist/storage/schema.js';

const { values } = parseArgs({
  options: {
    home: { type: 'string' },
    apply: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    db: { type: 'string' },
  },
});
if (!values.home) throw new Error('Missing --home <gray home>, e.g. --home <dataDir>');
const home = values.home;

function findDatabase() {
  if (values.db) return values.db;
  const root = join(home, 'memory', 'bots');
  const found = [];
  for (const platform of readdirSync(root, { withFileTypes: true })) {
    if (!platform.isDirectory()) continue;
    for (const bot of readdirSync(join(root, platform.name), { withFileTypes: true })) {
      if (!bot.isDirectory()) continue;
      const candidate = join(root, platform.name, bot.name, 'memory.db');
      if (existsSync(candidate)) found.push(candidate);
    }
  }
  if (found.length !== 1) throw new Error(`Expected exactly one memory.db, found ${found.length}: ${found.join(', ')}`);
  return found[0];
}

const dbPath = findDatabase();
const db = new Database(dbPath, { readonly: !values.apply, fileMustExist: true });
try {
  if (values.apply && existsSync(join(dirname(dbPath), 'core.lock')) && !values.force) {
    throw new Error('core.lock is present: stop the host before applying, or pass --force');
  }
  const version = db.pragma('user_version', { simple: true });
  const chats = db.prepare(`SELECT scope, chat_id AS chatId, count(*) AS rows, min(timestamp) AS first, max(timestamp) AS last
    FROM raw_episodes WHERE recalled = 0 GROUP BY scope, chat_id ORDER BY rows DESC`).all();
  const kinds = db.prepare(`SELECT sub_category AS subCategory, origin, count(*) AS rows FROM semantic_memories
    WHERE deleted = 0 AND category = 'user_profile' GROUP BY sub_category, origin ORDER BY sub_category, origin`).all();
  const memories = db.prepare('SELECT count(*) AS rows FROM semantic_memories WHERE deleted = 0').get().rows;
  const episodes = db.prepare('SELECT count(*) AS rows FROM episodes WHERE deleted = 0').get().rows;
  const rawRows = chats.reduce((sum, chat) => sum + chat.rows, 0);

  console.log(JSON.stringify({
    dbPath, schemaVersion: version, mode: values.apply ? 'apply' : 'dry-run',
    rawEpisodes: rawRows, history: chats, episodes, memories, profileItems: kinds,
  }, null, 2));

  if (!values.apply) {
    console.log('\nDry run only. Re-run with --apply while the host is stopped to drop derived tables and reschedule extraction.');
  } else {
    db.transaction(() => {
      for (const object of derivedSchemaObjects) {
        const [kind, ...name] = object.split(' ');
        db.exec(`DROP ${kind} IF EXISTS ${name.join(' ')}`);
      }
      for (const table of derivedTables) db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.exec(derivedSchema);
      db.prepare('UPDATE extraction_cursors SET last_extracted_rowid = 0, last_extract_at = 0, updated_at = ?')
        .run(Date.now());
    })();
    console.log(`\nDropped and rebuilt every derived table; ${rawRows} raw episodes will be reprocessed.`);
    console.log('Restart the host; the normal extraction path rebuilds memories, profiles and relations.');
  }
} finally {
  db.close();
}
