import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from '../common/fs.js';
import { accountIdentity, accountKey, botIdOf, id, platformName, unixMs } from '../common/identity.js';
import {
  DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS,
  isValidOneBotHeartbeatTimeoutMs,
  ONEBOT_HEARTBEAT_LIMITS,
} from './constraints.js';
import type { BotOneBotConfig, BotRegistration, OneBotConnectionMode } from '../types.js';

export { DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS };
const ONEBOT_MODES = new Set<OneBotConnectionMode>(['disabled', 'forward', 'reverse']);
const ONEBOT_KEYS = new Set(['mode', 'url', 'accessToken', 'heartbeatTimeoutMs']);

export function normalizeBotOneBotConfig(raw: unknown, label = 'onebot'): BotOneBotConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ONEBOT_KEYS.has(key)) {
      throw new TypeError(`Unknown key "${key}" in ${label}`);
    }
  }
  const mode = obj.mode;
  if (typeof mode !== 'string' || !ONEBOT_MODES.has(mode as OneBotConnectionMode)) {
    throw new TypeError(`${label}.mode must be "disabled", "forward", or "reverse"`);
  }
  let url: string | undefined;
  if (obj.url !== undefined) {
    if (typeof obj.url !== 'string') throw new TypeError(`${label}.url must be a string`);
    const trimmed = obj.url.trim();
    if (trimmed !== '') {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new TypeError(`${label}.url must be a valid ws:// or wss:// URL`);
      }
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw new TypeError(`${label}.url must use ws:// or wss:// protocol`);
      }
      url = trimmed;
    }
  }
  if (mode === 'forward' && !url) {
    throw new TypeError(`${label}.url is required when mode is "forward"`);
  }
  let accessToken: string | undefined;
  if (obj.accessToken !== undefined) {
    if (typeof obj.accessToken !== 'string') throw new TypeError(`${label}.accessToken must be a string`);
    const trimmed = obj.accessToken.trim();
    if (trimmed !== '') accessToken = trimmed;
  }
  let heartbeatTimeoutMs: number | undefined;
  if (obj.heartbeatTimeoutMs !== undefined) {
    if (!isValidOneBotHeartbeatTimeoutMs(obj.heartbeatTimeoutMs)) {
      throw new RangeError(
        `${label}.heartbeatTimeoutMs must be an integer between ${ONEBOT_HEARTBEAT_LIMITS.min} and ${ONEBOT_HEARTBEAT_LIMITS.max}`,
      );
    }
    heartbeatTimeoutMs = obj.heartbeatTimeoutMs;
  }
  return Object.freeze({
    mode: mode as OneBotConnectionMode,
    ...(url !== undefined ? { url } : {}),
    ...(accessToken !== undefined ? { accessToken } : {}),
    heartbeatTimeoutMs: heartbeatTimeoutMs ?? DEFAULT_ONEBOT_HEARTBEAT_TIMEOUT_MS,
  });
}

/**
 * Robot registrations, read from `<dataDir>/isla-memory.robots.json`.
 *
 * A robot owns a memory store; the social account is only how inbound traffic finds it. The file is
 * the authoritative account → robot mapping and carries the robot's own attributes (id, nickname), so
 * they disappear together with the robot. `isla-memory.bots.json` stays reserved for capability
 * overrides.
 */

export function robotsFilePath(dataDir: string): string {
  return join(dataDir, 'isla-memory.robots.json');
}

function parseRobot(botIdKey: string, raw: unknown, path: string): BotRegistration {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`${path}[${botIdKey}] must be a JSON object`);
  }
  const row = raw as Record<string, unknown>;
  for (const key of Object.keys(row)) {
    if (key !== 'platform' && key !== 'accountId' && key !== 'botName' && key !== 'createdAt' &&
        key !== 'onebot') {
      throw new TypeError(`Unknown key "${key}" in ${path}[${botIdKey}]`);
    }
  }
  const botId = botIdOf(botIdKey);
  const account = accountIdentity({ platform: platformName(row.platform), accountId: id(row.accountId, 'accountId') });
  if (row.botName !== undefined && (typeof row.botName !== 'string' || !row.botName.trim())) {
    throw new TypeError(`botName must be a nonempty string in ${path}[${botIdKey}]`);
  }
  const onebot = row.onebot === undefined
    ? undefined
    : normalizeBotOneBotConfig(row.onebot, `${path}[${botIdKey}].onebot`);
  return Object.freeze({
    botId,
    platform: account.platform,
    accountId: account.accountId,
    ...(typeof row.botName === 'string' ? { botName: row.botName.trim() } : {}),
    createdAt: unixMs(row.createdAt),
    ...(onebot !== undefined ? { onebot } : {}),
  });
}

export function loadRobotsFile(dataDir: string): BotRegistration[] {
  const path = robotsFilePath(dataDir);
  if (!existsSync(path)) return [];
  if (!statSync(path).isFile()) throw new TypeError(`Robots path is not a file: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid robots file ${path}: ${(error as Error).message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError(`Robots file must contain a JSON object: ${path}`);
  }
  const { bots } = raw as { bots?: unknown };
  if (bots === undefined) return [];
  if (bots === null || typeof bots !== 'object' || Array.isArray(bots)) {
    throw new TypeError(`Robots file "bots" must be an object: ${path}`);
  }
  const byAccount = new Map<string, string>();
  const result: BotRegistration[] = [];
  for (const [botIdKey, value] of Object.entries(bots as Record<string, unknown>)) {
    const robot = parseRobot(botIdKey, value, path);
    const key = accountKey(robot);
    const owner = byAccount.get(key);
    if (owner !== undefined) {
      throw new TypeError(`Account ${key} is bound to both ${owner} and ${robot.botId} in ${path}`);
    }
    byAccount.set(key, robot.botId);
    result.push(robot);
  }
  return result;
}

export function saveRobotsFile(dataDir: string, robots: readonly BotRegistration[]): BotRegistration[] {
  const path = robotsFilePath(dataDir);
  const bots: Record<string, Record<string, unknown>> = {};
  for (const robot of robots) {
    const onebot = robot.onebot === undefined ? undefined : normalizeBotOneBotConfig(robot.onebot, `robots[${robot.botId}].onebot`);
    bots[botIdOf(robot.botId)] = {
      platform: platformName(robot.platform),
      accountId: id(robot.accountId, 'accountId'),
      ...(robot.botName ? { botName: robot.botName } : {}),
      createdAt: unixMs(robot.createdAt),
      ...(onebot !== undefined ? {
        onebot: {
          mode: onebot.mode,
          ...(onebot.url !== undefined ? { url: onebot.url } : {}),
          ...(onebot.accessToken !== undefined ? { accessToken: onebot.accessToken } : {}),
          ...(onebot.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: onebot.heartbeatTimeoutMs } : {}),
        },
      } : {}),
    };
  }
  writeJsonAtomic(path, { bots });
  return [...robots];
}
