import { oneBotSegments } from './onebot.js';
import type { OneBotV11Event, OneBotV11Segment, Scope } from '../types.js';

export interface ImemCommandMatch {
  readonly argsText: string;
}

const ALLOWED_COMMAND_SEGMENT_TYPES = new Set(['text', 'at', 'reply']);
const IMEM_COMMAND_RE = /^\/imem(?:\s+([\s\S]*))?$/i;

/**
 * Parses plain command text for `/imem` or `/imem <args>`.
 * Shared by both OneBot WS inbound filtering (T2) and `POST /api/v1/commands` (T4).
 */
export function parseImemCommandText(text: string): ImemCommandMatch | undefined {
  const match = IMEM_COMMAND_RE.exec(text.trim());
  if (!match) return undefined;
  return { argsText: (match[1] ?? '').trim() };
}

/**
 * Recognizes `/imem` commands from normalized HTTP command input.
 * Private chat accepts `/imem ...` directly; group chat requires an explicit `@self` mention.
 */
export function matchImemCommandText(input: {
  readonly rawText: string;
  readonly chatType: Scope;
  readonly isMentioned: boolean;
}): ImemCommandMatch | undefined {
  if (input.chatType === 'group' && !input.isMentioned) return undefined;
  return parseImemCommandText(input.rawText);
}

function hasSelfMention(segments: readonly OneBotV11Segment[], selfId: string): boolean {
  for (const segment of segments) {
    if (segment.type !== 'at') continue;
    const qq = segment.data?.qq;
    if (qq !== undefined && qq !== null && String(qq).trim() === selfId) return true;
  }
  return false;
}

/**
 * Recognizes `/imem` governance commands directly from a raw OneBot v11 message event.
 * - Private chat: `/imem ...`
 * - Group chat: `@self /imem ...` (must contain an `at` segment targeting `selfId`)
 */
export function matchImemCommandEvent(
  event: OneBotV11Event,
  selfId: string,
): ImemCommandMatch | undefined {
  if (event.post_type !== 'message') return undefined;
  if (event.message_type !== 'private' && event.message_type !== 'group') return undefined;

  const segments = oneBotSegments(event.message);
  if (!Array.isArray(segments) || segments.length === 0) return undefined;
  if (!segments.every((seg) => seg && ALLOWED_COMMAND_SEGMENT_TYPES.has(seg.type))) return undefined;

  const isMentioned = event.message_type === 'group' ? hasSelfMention(segments, selfId) : false;
  const rawText = segments
    .filter((seg) => seg.type === 'text')
    .map((seg) => (typeof seg.data?.text === 'string' ? seg.data.text : ''))
    .join('');

  return matchImemCommandText({
    rawText,
    chatType: event.message_type,
    isMentioned,
  });
}

export function isImemCommandEvent(event: OneBotV11Event, selfId: string): boolean {
  return matchImemCommandEvent(event, selfId) !== undefined;
}
