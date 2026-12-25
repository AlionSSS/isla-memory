import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../common/fs.js';

interface StoredAuthFile {
  readonly version: 1;
  readonly salt: string;
  readonly hash: string;
  readonly updatedAt: number;
}

interface SessionEntry {
  readonly createdAt: number;
  readonly expiresAt: number;
}

interface FailureRecord {
  failures: number;
  blockedUntil: number;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const AUTH_FILE_NAME = '.webui-auth.json';
export const SESSION_COOKIE_NAME = 'isla_webui_session';

function hashToken(token: string, salt: string): string {
  return scryptSync(token, salt, 32).toString('hex');
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function loadAuthFile(path: string): StoredAuthFile | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredAuthFile>;
  if (
    raw.version !== 1
    || typeof raw.salt !== 'string'
    || typeof raw.hash !== 'string'
    || !/^[0-9a-f]{32}$/.test(raw.salt)
    || !/^[0-9a-f]{64}$/.test(raw.hash)
  ) {
    throw new Error(`Invalid WebUI auth file: ${path}`);
  }
  return raw as StoredAuthFile;
}

function writeAuthFile(path: string, record: StoredAuthFile): void {
  writeJsonAtomic(path, record);
}

export function createWebUiAuth(options: {
  readonly dataDir: string;
  readonly adminToken?: string;
  readonly allowFirstRunSetup?: boolean;
}) {
  const explicitToken = options.adminToken?.trim() || process.env.ISLA_MEMORY_ADMIN_TOKEN?.trim() || '';
  const tokenSource: 'option' | 'env' | 'file' = options.adminToken?.trim()
    ? 'option'
    : process.env.ISLA_MEMORY_ADMIN_TOKEN?.trim()
      ? 'env'
      : 'file';

  const authPath = join(options.dataDir, AUTH_FILE_NAME);
  let stored: StoredAuthFile | null = null;
  let generatedToken: string | undefined;

  if (tokenSource === 'file') {
    stored = loadAuthFile(authPath);
    if (!stored && options.allowFirstRunSetup !== true) {
      generatedToken = randomBytes(24).toString('base64url');
      const salt = randomBytes(16).toString('hex');
      stored = {
        version: 1,
        salt,
        hash: hashToken(generatedToken, salt),
        updatedAt: Date.now(),
      };
      writeAuthFile(authPath, stored);
    }
  }

  const sessions = new Map<string, SessionEntry>();
  const failTracker = new Map<string, FailureRecord>();

  function verifyToken(candidate: string): boolean {
    if (!candidate || candidate.length > 512) return false;
    if (tokenSource !== 'file') {
      return timingSafeEqual(sha256(candidate), sha256(explicitToken));
    }
    if (!stored) return false;
    return safeEqualHex(hashToken(candidate, stored.salt), stored.hash);
  }

  function checkRateLimit(clientKey: string, now = Date.now()): { allowed: boolean; retryAfterMs: number } {
    const rec = failTracker.get(clientKey);
    if (!rec || rec.blockedUntil <= now) return { allowed: true, retryAfterMs: 0 };
    return { allowed: false, retryAfterMs: rec.blockedUntil - now };
  }

  function recordAuthAttempt(clientKey: string, success: boolean, now = Date.now()): void {
    if (success) {
      failTracker.delete(clientKey);
      return;
    }
    const prev = failTracker.get(clientKey) ?? { failures: 0, blockedUntil: 0 };
    const failures = prev.failures + 1;
    let blockedUntil = 0;
    if (failures >= 5) {
      const delayMs = Math.min(5 * 60_000, 2_000 * 2 ** Math.min(failures - 5, 8));
      blockedUntil = now + delayMs;
    }
    failTracker.set(clientKey, { failures, blockedUntil });
  }

  function issueSession(now = Date.now()): string {
    for (const [key, entry] of sessions.entries()) {
      if (entry.expiresAt <= now) sessions.delete(key);
    }
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, { createdAt: now, expiresAt: now + SESSION_TTL_MS });
    return token;
  }

  function validateSession(sessionId: string | undefined, now = Date.now()): boolean {
    if (!sessionId) return false;
    const entry = sessions.get(sessionId);
    if (!entry) return false;
    if (entry.expiresAt <= now) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function revokeSession(sessionId: string | undefined): void {
    if (sessionId) sessions.delete(sessionId);
  }

  function rotateToken(nextToken?: string): { token: string } {
    if (tokenSource !== 'file') {
      throw new Error('Cannot rotate token managed by environment variable or startup option');
    }
    const token = nextToken?.trim() || randomBytes(24).toString('base64url');
    if (token.length < 16) throw new RangeError('Token must be at least 16 characters');
    const salt = randomBytes(16).toString('hex');
    stored = {
      version: 1,
      salt,
      hash: hashToken(token, salt),
      updatedAt: Date.now(),
    };
    writeAuthFile(authPath, stored);
    sessions.clear();
    return { token };
  }

  function isSetupRequired(): boolean {
    return tokenSource === 'file' && stored === null;
  }

  function initializeToken(nextToken: string): void {
    if (!isSetupRequired()) {
      throw new Error('Admin token is already initialized');
    }
    const token = nextToken.trim();
    if (token.length < 16 || token.length > 512) {
      throw new RangeError('Token must be between 16 and 512 characters');
    }
    const salt = randomBytes(16).toString('hex');
    stored = {
      version: 1,
      salt,
      hash: hashToken(token, salt),
      updatedAt: Date.now(),
    };
    writeAuthFile(authPath, stored);
  }

  return {
    tokenSource,
    generatedToken,
    get setupRequired() {
      return isSetupRequired();
    },
    initializeToken,
    verifyToken,
    checkRateLimit,
    recordAuthAttempt,
    issueSession,
    validateSession,
    revokeSession,
    rotateToken,
  };
}
