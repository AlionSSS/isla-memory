import { lstatSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { initialSchema } from './schema.js';
import { aliasMentioned, containsKeyword } from '../common/text.js';

/**
 * Exact schema this build reads and writes. There is no in-place upgrade: opening a database from
 * any other version fails closed, and the single deployment is moved forward by a one-off script
 * under `scripts/` that runs the SQL and then records this version.
 */
export const SCHEMA_VERSION = 28;

export class DataDirLockedError extends Error {
  constructor(botDir: string, options?: ErrorOptions) {
    super(`Robot data directory is locked: ${botDir}`, options);
    this.name = 'DataDirLockedError';
  }
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function childDirectory(parent: string, name: string): string {
  const path = join(parent, name);
  try {
    mkdirSync(path);
  } catch (error) {
    if (errno(error) !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory: ${path}`);
  return path;
}

function requireRegularFileIfPresent(path: string): void {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected a regular file with one link: ${path}`);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
  }
}

export function acquireLock(botDir: string): () => void {
  const guardPath = join(botDir, '.core-lock.sqlite');
  const markerPath = join(botDir, 'core.lock');
  requireRegularFileIfPresent(guardPath);
  for (const suffix of ['-wal', '-shm', '-journal']) requireRegularFileIfPresent(guardPath + suffix);
  const guard = new Database(guardPath, { timeout: 0 });
  try {
    // The stable SQLite file is never unlinked. Its OS writer lock serializes stale-marker recovery.
    guard.exec('BEGIN IMMEDIATE');
    requireRegularFileIfPresent(markerPath);
    try {
      unlinkSync(markerPath);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
    writeFileSync(markerPath, JSON.stringify({ pid: process.pid, mode: 'writer', startedAt: Date.now() }), {
      flag: 'wx', mode: 0o600,
    });
  } catch (error) {
    guard.close();
    const code = errno(error);
    if (code?.startsWith('SQLITE_BUSY') || code?.startsWith('SQLITE_LOCKED') || code === 'EEXIST') {
      throw new DataDirLockedError(botDir, { cause: error });
    }
    throw error;
  }
  return () => {
    try {
      unlinkSync(markerPath);
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    } finally {
      guard.close();
    }
  };
}

export function openMemoryDb(botDir: string, synchronous: 'NORMAL' | 'FULL'): Database.Database {
  const path = join(botDir, 'memory.db');
  for (const suffix of ['', '-wal', '-shm', '-journal']) requireRegularFileIfPresent(path + suffix);
  const db = new Database(path);
  try {
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version !== 0 && version !== SCHEMA_VERSION) {
      throw new Error(
        `数据库 schema 版本不匹配：当前库为 v${version}，本程序需要 v${SCHEMA_VERSION}。`
        + '为避免损坏数据，已拒绝打开且未执行任何写入。'
        + '请先停止服务并完整备份数据目录（或使用与旧版本匹配的 isla-memory 导出离线快照），再执行对应的一次性迁移脚本或使用匹配版本的程序。',
      );
    }
    if (version === 0 && db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get() !== undefined) {
      throw new Error('Refusing to initialize a nonempty, unversioned database');
    }
    db.exec('CREATE VIRTUAL TABLE temp.fts5_probe USING fts5(x); DROP TABLE temp.fts5_probe;');
    if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') throw new Error('SQLite WAL is required');
    db.pragma(`synchronous = ${synchronous}`);
    db.pragma('foreign_keys = ON');
    db.pragma('cache_size = -16000');
    db.function('contains_keyword', { deterministic: true }, containsKeyword);
    db.function('alias_mentions', { deterministic: true }, (text: unknown, name: unknown) =>
      typeof text === 'string' && typeof name === 'string' && aliasMentioned(text, name) ? 1 : 0);
    if (version === 0) {
      db.transaction(() => {
        db.exec(initialSchema);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
      })();
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
