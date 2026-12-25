import type { BotIdentity, Scope } from '../types.js';

export function id(value: unknown, field: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && value.length <= 256 && /^[^\s\x00-\x1f\x7f\uD800-\uDFFF]+$/u.test(value)) {
    return value;
  }
  throw new TypeError(`${field} must be a nonempty ID string or a safe integer`);
}

/**
 * Social platforms (qq, wechat, ...) are folded to lowercase so `QQ` and `qq` cannot split one robot
 * into two account bindings.
 */
export function platformName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(value)) {
    throw new TypeError('platform must be 1-32 chars of letters, digits or underscore');
  }
  return value.toLowerCase();
}

/**
 * The immutable robot id, which is also the memory directory name. It never derives from an account,
 * so a robot keeps its memory after the bound account is replaced.
 */
export function botIdOf(value: unknown): string {
  const segment = id(value, 'botId');
  // Reject aliases rather than mapping different robots into the same directory on Windows.
  if (!/^[a-z0-9_-]{1,64}$/.test(segment) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(segment)) {
    throw new TypeError('botId must be 1-64 chars of lowercase letters, digits, dash or underscore');
  }
  return segment;
}

export interface AccountIdentity {
  readonly platform: string;
  readonly accountId: string;
}

export function accountIdentity(bot: BotIdentity): AccountIdentity {
  return Object.freeze({ platform: platformName(bot.platform), accountId: id(bot.accountId, 'accountId') });
}

/** Routing key for one social account; robots are keyed by `botId` instead. */
export function accountKey(bot: AccountIdentity): string {
  return `${bot.platform}:${bot.accountId}`;
}

export function scope(value: unknown): Scope {
  if (value === 'private' || value === 'group') return value;
  throw new TypeError('Expected private or group scope');
}

export function unixMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Expected a nonnegative safe integer timestamp');
  }
  return value;
}
