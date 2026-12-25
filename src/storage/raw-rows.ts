import type { RawEpisode } from '../types.js';

export type RawRow = Omit<RawEpisode, 'isSelf'> & { isSelf: number };

export function rawColumns(alias = 'r'): string {
  return `${alias}.rowid, ${alias}.message_id AS messageId, ${alias}.scope, ${alias}.chat_id AS chatId,
    ${alias}.user_id AS userId, ${alias}.display_name AS displayName, ${alias}.content, ${alias}.is_self AS isSelf,
    ${alias}.timestamp, ${alias}.sender_role AS senderRole, ${alias}.reply_to_id AS replyToId,
    ${alias}.event_type AS eventType, ${alias}.notice_event AS noticeEvent`;
}

export function asEpisode(row: RawRow): RawEpisode {
  return { ...row, isSelf: row.isSelf === 1 };
}
