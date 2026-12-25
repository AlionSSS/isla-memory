import type Database from 'better-sqlite3';
import { defaultTimeZone, formatInstant } from '../common/time-format.js';
import type { NoticeEventType, RawEventType, Scope, SenderRole } from '../types.js';

export interface JsonlInputRow {
  readonly rowid?: number;
  readonly messageId: string;
  readonly scope: Scope;
  readonly chatId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly content: string;
  readonly isSelf: boolean;
  readonly timestamp: number;
  readonly senderRole?: SenderRole | null;
  readonly replyToId?: string | null;
  readonly eventType?: RawEventType;
  readonly noticeEvent?: NoticeEventType | null;
  /** Marks read-only overlap context rows from the tail of the previous batch. */
  readonly isContext?: boolean;
}

export interface ReplyTargetSnapshot {
  readonly userId: string;
  readonly content: string;
}

export type ReplyLookup = (scope: Scope, chatId: string, messageId: string) => ReplyTargetSnapshot | undefined;

export interface CompactJsonlOptions {
  readonly timeZone?: string;
  readonly imageCounts?: ReadonlyMap<number, number>;
  readonly lookupReply?: ReplyLookup;
  readonly maxReplyTextChars?: number;
}

const DEFAULT_MAX_REPLY_TEXT_CHARS = 80;
const LEADING_REPLY_TAG = /^\[reply:[^\]]+\]\s*/u;

function truncateReplyText(text: string, limit: number): string {
  const cleaned = text.replace(LEADING_REPLY_TAG, '').replace(/\s+/gu, ' ').trim();
  const chars = [...cleaned];
  if (chars.length <= limit) return cleaned;
  return `${chars.slice(0, Math.max(1, limit - 1)).join('')}…`;
}

/**
 * Creates a safe cross-batch reply lookup against SQLite.
 * Always enforces `recalled = 0` so recalled message text can never leak into extraction prompts.
 */
export function createReplyLookup(db: Database.Database): ReplyLookup {
  const stmt = db.prepare<[Scope, string, string], ReplyTargetSnapshot>(
    `SELECT user_id AS userId, content FROM raw_episodes
     WHERE scope = ? AND chat_id = ? AND message_id = ? AND recalled = 0`,
  );
  return (scope, chatId, messageId) => stmt.get(scope, chatId, messageId);
}

/**
 * Renders a window of raw episodes into Compact JSONL for Stage 1 episodic segmentation.
 * - Reuses `formatInstant` under the `"time"` key so relative dates resolve unambiguously.
 * - Emits `"reply.text"` only for cross-batch, non-recalled messages (truncated to ~80 chars).
 * - Omits empty/default fields (`role` omitted for ordinary members/DMs, `self`/`ctx`/`imgs` only when truthy).
 */
export function renderCompactJsonl(rows: readonly JsonlInputRow[], options: CompactJsonlOptions = {}): string {
  const timeZone = options.timeZone ?? defaultTimeZone;
  const maxReplyChars = options.maxReplyTextChars ?? DEFAULT_MAX_REPLY_TEXT_CHARS;
  const inBatch = new Map<string, JsonlInputRow>();
  for (const row of rows) {
    if ((row.eventType ?? 'msg') === 'msg') {
      inBatch.set(`${row.scope}:${row.chatId}:${row.messageId}`, row);
    }
  }

  const lines: string[] = [];
  for (const row of rows) {
    const time = formatInstant(row.timestamp, timeZone);
    if (row.eventType === 'notice') {
      const record: Record<string, unknown> = {
        type: 'notice',
        id: row.messageId,
        time,
      };
      if (row.noticeEvent) record.event = row.noticeEvent;
      if (row.isContext) record.ctx = true;
      record.text = row.content;
      lines.push(JSON.stringify(record));
      continue;
    }

    const record: Record<string, unknown> = {
      type: 'msg',
      id: row.messageId,
      time,
      uid: row.userId,
      name: row.displayName,
    };
    if (row.senderRole === 'owner' || row.senderRole === 'admin') {
      record.role = row.senderRole;
    }
    if (row.isSelf) record.self = true;
    if (row.isContext) record.ctx = true;
    const imgCount = row.rowid !== undefined ? (options.imageCounts?.get(row.rowid) ?? 0) : 0;
    if (imgCount > 0) record.imgs = imgCount;

    let text = row.content;
    if (row.replyToId) {
      const localTarget = inBatch.get(`${row.scope}:${row.chatId}:${row.replyToId}`);
      if (localTarget) {
        record.reply = { id: row.replyToId, uid: localTarget.userId };
      } else {
        const external = options.lookupReply?.(row.scope, row.chatId, row.replyToId);
        if (external) {
          const snippet = truncateReplyText(external.content, maxReplyChars);
          record.reply = snippet
            ? { id: row.replyToId, uid: external.userId, text: snippet }
            : { id: row.replyToId, uid: external.userId };
        } else {
          record.reply = { id: row.replyToId };
        }
      }
      text = text.replace(LEADING_REPLY_TAG, '');
    }

    record.text = text;
    lines.push(JSON.stringify(record));
  }
  return lines.join('\n');
}
