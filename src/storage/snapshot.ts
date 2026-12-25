import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, copyFileSync, createReadStream, fsyncSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { botIdOf } from '../common/identity.js';
import { initialSchema } from './schema.js';
import { acquireLock, childDirectory, SCHEMA_VERSION } from './db.js';

const FORMAT = 'isla-memory-snapshot';
const FORMAT_VERSION = 1;
const DB_FILE = 'memory.db';
const MANIFEST_FILE = 'manifest.json';
const SIDECARS = ['-wal', '-shm', '-journal'] as const;

interface SnapshotManifest {
  readonly format: typeof FORMAT;
  readonly formatVersion: typeof FORMAT_VERSION;
  readonly schemaVersion: number;
  /** Immutable robot id; the bound social account is routing only and never travels with a snapshot. */
  readonly botId: string;
  readonly createdAt: number;
  readonly sha256: string;
}

function requireDirectory(path: string): string {
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory: ${path}`);
  return path;
}

function requireDbFile(path: string, optional = false): void {
  const info = lstatSync(path, { throwIfNoEntry: !optional });
  if (info !== undefined && (!info.isFile() || info.nlink !== 1)) {
    throw new Error(`Expected a regular file with one link: ${path}`);
  }
}

function requireAbsent(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw new Error(`Path already exists: ${path}`);
}

function removeIfPresent(path: string): void {
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

async function checksum(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function checkSchemaVersion(db: Database.Database): void {
  const version = db.pragma('user_version', { simple: true });
  if (version !== SCHEMA_VERSION) {
    throw new Error(
      `不支持的快照 schema 版本：当前快照为 v${version}，本程序需要 v${SCHEMA_VERSION}。请先备份并使用匹配版本的 isla-memory 导出/导入。`,
    );
  }
}

function checkStandaloneDb(path: string): void {
  for (const suffix of SIDECARS) requireAbsent(path + suffix);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma('trusted_schema = OFF');
    checkSchemaVersion(db);
    if (db.pragma('journal_mode', { simple: true }) !== 'delete') throw new Error('Snapshot is not a standalone DB');
    const schema = (conn: Database.Database) => conn.prepare(`
      SELECT type, name, tbl_name, sql FROM sqlite_schema
      WHERE name NOT IN ('sqlite_stat1', 'sqlite_stat4') ORDER BY type, name
    `).raw().all();
    const expected = new Database(':memory:');
    try {
      expected.exec(initialSchema);
      if (JSON.stringify(schema(db)) !== JSON.stringify(schema(expected))) throw new Error('Invalid snapshot schema');
    } finally { expected.close(); }
    if (db.pragma('integrity_check', { simple: true }) !== 'ok' || (db.pragma('foreign_key_check') as unknown[]).length) {
      throw new Error('Snapshot failed SQLite integrity checks');
    }
  } finally { db.close(); }
}

function readManifest(path: string, botId: string): SnapshotManifest {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error('Invalid snapshot manifest file');
  const data: Partial<SnapshotManifest> | null = JSON.parse(readFileSync(path, 'utf8'));
  if (data?.format !== FORMAT || data.formatVersion !== FORMAT_VERSION) throw new Error('Unsupported snapshot format');
  if (data.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `不支持的快照 schema 版本：清单为 v${data.schemaVersion}，本程序需要 v${SCHEMA_VERSION}。请先备份并使用匹配版本的 isla-memory 导出/导入。`,
    );
  }
  if (typeof data.botId !== 'string' ||
      typeof data.createdAt !== 'number' || !Number.isSafeInteger(data.createdAt) || data.createdAt < 0 ||
      typeof data.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(data.sha256)) {
    throw new Error('Invalid snapshot manifest');
  }
  if (botIdOf(data.botId) !== botId) throw new Error('Snapshot belongs to a different robot');
  return { format: FORMAT, formatVersion: FORMAT_VERSION, schemaVersion: SCHEMA_VERSION,
    botId, createdAt: data.createdAt, sha256: data.sha256 };
}

// Local operator commands only. Do not expose arbitrary filesystem paths through host tools or HTTP.
export async function exportSnapshot(dataDir: string, input: string, snapshotDir: string): Promise<SnapshotManifest> {
  const botId = botIdOf(input);
  const root = realpathSync(dataDir);
  const botDir = requireDirectory(join(requireDirectory(join(root, 'bots')), botId));
  const source = join(botDir, DB_FILE);
  const output = resolve(snapshotDir);
  const unlock = acquireLock(botDir);
  try {
    requireDbFile(source);
    for (const suffix of SIDECARS) requireDbFile(source + suffix, true);
    mkdirSync(output, { mode: 0o700 });
    const dbPath = join(output, DB_FILE);
    const pending = join(output, `${MANIFEST_FILE}.tmp`);
    try {
      const db = new Database(source, { readonly: true, fileMustExist: true });
      try {
        checkSchemaVersion(db);
        await db.backup(dbPath);
      } finally { db.close(); }
      const snapshot = new Database(dbPath, { fileMustExist: true });
      try {
        if (snapshot.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
          throw new Error('Could not make a standalone snapshot');
        }
      } finally { snapshot.close(); }
      chmodSync(dbPath, 0o600);
      checkStandaloneDb(dbPath);
      syncFile(dbPath);
      const manifest: SnapshotManifest = { format: FORMAT, formatVersion: FORMAT_VERSION, schemaVersion: SCHEMA_VERSION,
        botId, createdAt: Date.now(), sha256: await checksum(dbPath) };
      writeFileSync(pending, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      // A directory without the final manifest is never a complete snapshot.
      renameSync(pending, join(output, MANIFEST_FILE));
      return manifest;
    } catch (error) {
      removeIfPresent(pending);
      for (const suffix of ['', ...SIDECARS]) removeIfPresent(dbPath + suffix);
      rmdirSync(output);
      throw error;
    }
  } finally { unlock(); }
}

export async function importSnapshot(dataDir: string, input: string, snapshotDir: string): Promise<SnapshotManifest> {
  const botId = botIdOf(input);
  const output = resolve(dataDir);
  const inputDir = requireDirectory(resolve(snapshotDir));
  const manifest = readManifest(join(inputDir, MANIFEST_FILE), botId);
  const source = join(inputDir, DB_FILE);
  requireDbFile(source);
  for (const suffix of SIDECARS) requireAbsent(source + suffix);
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const bots = childDirectory(realpathSync(output), 'bots');
  const botDir = childDirectory(bots, botId);
  const destination = join(botDir, DB_FILE);
  const unlock = acquireLock(botDir);
  try {
    for (const suffix of ['', ...SIDECARS]) requireAbsent(destination + suffix);
    const staging = mkdtempSync(join(botDir, '.snapshot-'));
    const stagedDb = join(staging, DB_FILE);
    try {
      copyFileSync(source, stagedDb, constants.COPYFILE_EXCL);
      chmodSync(stagedDb, 0o600);
      if (await checksum(stagedDb) !== manifest.sha256) throw new Error('Snapshot SHA-256 mismatch');
      checkStandaloneDb(stagedDb);
      syncFile(stagedDb);
      // The shared writer lock protects the absent destination through the same-volume rename.
      renameSync(stagedDb, destination);
      return manifest;
    } finally {
      removeIfPresent(stagedDb);
      rmdirSync(staging);
    }
  } finally { unlock(); }
}
