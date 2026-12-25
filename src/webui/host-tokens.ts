import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../common/fs.js';
import { botIdOf } from '../common/identity.js';

export type HostTokenBotScope = '*' | readonly string[];

export interface HostTokenRecord {
  readonly id: string;
  readonly name: string;
  readonly token: string;
  readonly botIds: HostTokenBotScope;
  readonly createdAt: string;
  readonly disabledAt: string | null;
}

interface StoredHostTokensFile {
  readonly tokens: HostTokenRecord[];
}

export interface CreateHostTokenInput {
  readonly name: string;
  readonly botIds: HostTokenBotScope;
}

export interface HostTokenStore {
  readonly filePath: string;
  listTokens(): readonly HostTokenRecord[];
  createToken(input: CreateHostTokenInput): HostTokenRecord;
  removeToken(id: string): HostTokenRecord | null;
  setTokenEnabled(id: string, enabled: boolean): HostTokenRecord | null;
  verifyToken(candidate: string): HostTokenRecord | null;
  isBotAllowed(record: HostTokenRecord, botId: string): boolean;
}

export const HOST_TOKENS_FILE_NAME = '.host-tokens.json';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new TypeError('Token name must be a non-empty string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new RangeError('Token name must be between 1 and 128 characters');
  }
  return trimmed;
}

function normalizeBotScope(raw: unknown): HostTokenBotScope {
  if (raw === '*') return '*';
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError('botIds must be "*" or a non-empty array of botId strings');
  }
  const unique = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new TypeError('Each botId in botIds must be a non-empty string');
    }
    unique.add(botIdOf(item.trim()));
  }
  return Object.freeze([...unique]);
}

function parseStoredRecord(raw: unknown, index: number, path: string): HostTokenRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid host token entry #${index} in ${path}`);
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== 'string' || !obj.id.trim()
    || typeof obj.name !== 'string' || !obj.name.trim()
    || typeof obj.token !== 'string' || !obj.token.trim()
    || typeof obj.createdAt !== 'string' || !obj.createdAt.trim()
  ) {
    throw new Error(`Invalid host token entry #${index} in ${path}`);
  }
  const rawDisabled = obj.disabledAt !== undefined ? obj.disabledAt : obj.revokedAt;
  if (rawDisabled !== undefined && rawDisabled !== null && typeof rawDisabled !== 'string') {
    throw new Error(`Invalid host token entry #${index} in ${path}`);
  }
  const disabledAt = typeof rawDisabled === 'string' ? rawDisabled : null;
  const botIds = normalizeBotScope(obj.botIds);
  return Object.freeze({
    id: obj.id,
    name: obj.name,
    token: obj.token,
    botIds,
    createdAt: obj.createdAt,
    disabledAt,
  });
}

function loadHostTokensFile(path: string): HostTokenRecord[] {
  if (!existsSync(path)) return [];
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredHostTokensFile>;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tokens)) {
    throw new Error(`Invalid host tokens file: ${path}`);
  }
  return raw.tokens.map((entry, idx) => parseStoredRecord(entry, idx, path));
}

function writeHostTokensFile(path: string, tokens: readonly HostTokenRecord[]): void {
  const payload: StoredHostTokensFile = { tokens: [...tokens] };
  writeJsonAtomic(path, payload);
}

export function createHostTokenStore(dataDir: string): HostTokenStore {
  const filePath = join(dataDir, HOST_TOKENS_FILE_NAME);
  const records: HostTokenRecord[] = loadHostTokensFile(filePath);
  const activeDigests = new Map<string, { readonly digest: Buffer; readonly record: HostTokenRecord }>();

  function rebuildActiveIndex(): void {
    activeDigests.clear();
    for (const record of records) {
      if (record.disabledAt === null) {
        activeDigests.set(record.id, { digest: sha256(record.token), record });
      }
    }
  }

  rebuildActiveIndex();

  function listTokens(): readonly HostTokenRecord[] {
    return records.map(item => ({
      ...item,
      botIds: item.botIds === '*' ? '*' : [...item.botIds],
    }));
  }

  function createToken(input: CreateHostTokenInput): HostTokenRecord {
    const name = normalizeName(input.name);
    const botIds = normalizeBotScope(input.botIds);
    const record: HostTokenRecord = Object.freeze({
      id: `tok_${randomBytes(12).toString('hex')}`,
      name,
      token: `isla_host_${randomBytes(24).toString('base64url')}`,
      botIds,
      createdAt: new Date().toISOString(),
      disabledAt: null,
    });
    records.push(record);
    writeHostTokensFile(filePath, records);
    activeDigests.set(record.id, { digest: sha256(record.token), record });
    return record;
  }

  function removeToken(id: string): HostTokenRecord | null {
    const idx = records.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const [removed] = records.splice(idx, 1);
    activeDigests.delete(id);
    writeHostTokensFile(filePath, records);
    return removed ?? null;
  }

  function setTokenEnabled(id: string, enabled: boolean): HostTokenRecord | null {
    const idx = records.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const current = records[idx]!;
    if (enabled && current.disabledAt === null) {
      activeDigests.set(current.id, { digest: sha256(current.token), record: current });
      return current;
    }
    if (!enabled && current.disabledAt !== null) {
      activeDigests.delete(current.id);
      return current;
    }
    const updated: HostTokenRecord = Object.freeze({
      ...current,
      disabledAt: enabled ? null : new Date().toISOString(),
    });
    records[idx] = updated;
    if (enabled) {
      activeDigests.set(updated.id, { digest: sha256(updated.token), record: updated });
    } else {
      activeDigests.delete(updated.id);
    }
    writeHostTokensFile(filePath, records);
    return updated;
  }

  function verifyToken(candidate: string): HostTokenRecord | null {
    if (!candidate || candidate.length > 512) return null;
    const candidateDigest = sha256(candidate);
    let matched: HostTokenRecord | null = null;
    for (const entry of activeDigests.values()) {
      if (timingSafeEqual(candidateDigest, entry.digest)) {
        matched = entry.record;
      }
    }
    return matched;
  }

  function isBotAllowed(record: HostTokenRecord, botId: string): boolean {
    if (record.disabledAt !== null) return false;
    if (record.botIds === '*') return true;
    return record.botIds.includes(botId);
  }

  return {
    filePath,
    listTokens,
    createToken,
    removeToken,
    setTokenEnabled,
    verifyToken,
    isBotAllowed,
  };
}
