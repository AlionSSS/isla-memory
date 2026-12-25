import { id, scope, unixMs } from '../common/identity.js';
import type { NoticeEventType, OneBotV11Event, OneBotV11Segment, Scope, SenderRole } from '../types.js';

interface Chat {
  readonly scope: Scope;
  readonly chatId: string;
  readonly messageId: string;
}

export interface NormalizedNoticeEvent extends Chat {
  readonly kind: 'notice';
  readonly noticeEvent: NoticeEventType;
  readonly subType?: string;
  readonly userId: string;
  readonly operatorId?: string;
  readonly targetId?: string;
  readonly isSelf?: boolean;
  readonly duration?: number;
  readonly targetMessageId?: string;
  readonly timestamp: number;
}

export interface NormalizedMessageEvent extends Chat {
  readonly kind: 'message';
  readonly userId: string;
  readonly displayName: string;
  readonly senderRole: SenderRole | null;
  readonly replyToId: string | null;
  readonly segments: OneBotV11Event['message'];
  readonly isSelf: boolean;
  readonly timestamp: number;
}

export type NormalizedEvent =
  | (Chat & { readonly kind: 'recall' })
  | NormalizedNoticeEvent
  | NormalizedMessageEvent;

const supportedNotices = new Set<NoticeEventType>([
  'group_ban', 'group_increase', 'group_decrease', 'group_admin', 'essence',
]);

function normalizeTimestamp(raw: number): number {
  const ts = unixMs(raw);
  return ts < 100_000_000_000 ? ts * 1_000 : ts;
}

function normalizeSenderRole(value: unknown): SenderRole | null {
  return value === 'owner' || value === 'admin' || value === 'member' ? value : null;
}

function optionalId(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return id(value as string | number, field);
}

export function extractReplyToId(message: OneBotV11Event['message']): string | null {
  const segments = oneBotSegments(message);
  if (!Array.isArray(segments)) return null;
  for (const segment of segments as readonly OneBotV11Segment[]) {
    if (segment?.type === 'reply' && segment.data && typeof segment.data === 'object' && !Array.isArray(segment.data)) {
      const raw = segment.data.id;
      if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        try {
          return id(raw as string | number, 'reply.id');
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function normalizeEvent(event: OneBotV11Event, selfId: string, acceptSent: boolean): NormalizedEvent | undefined {
  if (event.post_type === 'notice') {
    if (event.notice_type === 'group_recall') {
      return { kind: 'recall', scope: 'group', chatId: id(event.group_id, 'group_id'), messageId: id(event.message_id, 'message_id') };
    }
    if (event.notice_type === 'friend_recall') {
      return { kind: 'recall', scope: 'private', chatId: id(event.user_id, 'user_id'), messageId: id(event.message_id, 'message_id') };
    }
    if (event.notice_type === 'notify' && event.sub_type === 'poke') {
      const hasGroup = event.group_id !== undefined && event.group_id !== null && String(event.group_id).trim() !== '';
      const targetId = id(event.target_id, 'target_id');
      const actorId = optionalId(event.sender_id, 'sender_id') ?? id(event.user_id, 'user_id');
      const scope: Scope = hasGroup ? 'group' : 'private';
      const chatId = hasGroup
        ? id(event.group_id, 'group_id')
        : actorId !== selfId
          ? actorId
          : targetId !== selfId
            ? targetId
            : id(event.user_id, 'user_id');
      const timestamp = normalizeTimestamp(event.time);
      const messageId = `n_poke_${actorId}_${targetId}_${timestamp}`;
      return {
        kind: 'notice',
        scope,
        chatId,
        messageId,
        noticeEvent: 'poke',
        subType: 'poke',
        userId: actorId,
        targetId,
        isSelf: actorId === selfId,
        timestamp,
      };
    }
    if (typeof event.notice_type === 'string' && supportedNotices.has(event.notice_type as NoticeEventType)) {
      const noticeEvent = event.notice_type as NoticeEventType;
      const chatId = id(event.group_id, 'group_id');
      const timestamp = normalizeTimestamp(event.time);
      const subType = nonemptyText(event.sub_type);
      const operatorId = optionalId(event.operator_id, 'operator_id');
      if (noticeEvent === 'essence') {
        const targetMessageId = id(event.message_id, 'message_id');
        const userId = optionalId(event.sender_id, 'sender_id') ?? operatorId ?? 'system';
        const messageId = `n_essence_${subType ?? 'add'}_${targetMessageId}_${timestamp}`;
        return {
          kind: 'notice',
          scope: 'group',
          chatId,
          messageId,
          noticeEvent,
          ...(subType === undefined ? {} : { subType }),
          userId,
          ...(operatorId === undefined ? {} : { operatorId }),
          targetMessageId,
          timestamp,
        };
      }
      const userId = id(event.user_id, 'user_id');
      const duration = typeof event.duration === 'number' && Number.isFinite(event.duration) && event.duration >= 0
        ? Math.floor(event.duration)
        : undefined;
      const messageId = `n_${noticeEvent}_${subType ?? 'event'}_${userId}_${timestamp}`;
      return {
        kind: 'notice',
        scope: 'group',
        chatId,
        messageId,
        noticeEvent,
        ...(subType === undefined ? {} : { subType }),
        userId,
        ...(operatorId === undefined ? {} : { operatorId }),
        ...(duration === undefined ? {} : { duration }),
        timestamp,
      };
    }
    return undefined;
  }
  const isSelf = event.post_type === 'message_sent';
  if (isSelf ? !acceptSent : event.post_type !== 'message') return undefined;
  const messageType = scope(event.message_type);
  // Temporary private messages can have a different audience than the direct friend chat.
  if (messageType === 'private' && event.sub_type === 'group') return undefined;
  const userId = isSelf ? selfId : id(event.user_id, 'user_id');
  if (!isSelf && userId === selfId) return undefined;
  const chatId = messageType === 'group' ? id(event.group_id, 'group_id')
    : isSelf ? id(event.target_id, 'target_id') : userId;
  const timestamp = normalizeTimestamp(event.time);
  return {
    kind: 'message', scope: messageType, chatId, messageId: id(event.message_id, 'message_id'), userId, isSelf,
    displayName: (messageType === 'group' ? nonemptyText(event.sender?.card) : undefined) ??
      nonemptyText(event.sender?.nickname) ?? userId,
    senderRole: messageType === 'group' ? normalizeSenderRole(event.sender?.role) : null,
    replyToId: extractReplyToId(event.message),
    segments: event.message,
    timestamp,
  };
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin === 0 ? `${hours} 小时` : `${hours} 小时 ${remMin} 分钟`;
}

export function renderNotice(
  notice: NormalizedNoticeEvent,
  lookupMember: (userId: string) => string | undefined,
  options?: { readonly selfId?: string; readonly selfName?: string },
): string {
  const label = (uid: string): string => {
    if (options?.selfId !== undefined && uid === options.selfId) {
      return `${options.selfName ?? '我'}(${uid})`;
    }
    const name = lookupMember(uid);
    return name !== undefined && name !== uid ? `${name}(${uid})` : uid;
  };
  const target = label(notice.userId);
  const op = notice.operatorId !== undefined ? label(notice.operatorId) : undefined;
  switch (notice.noticeEvent) {
    case 'group_ban': {
      const lifted = notice.subType === 'lift_ban' || notice.duration === 0;
      if (lifted) return op ? `${op} 解除 ${target} 禁言` : `${target} 已解除禁言`;
      const dur = notice.duration !== undefined ? ` ${formatDuration(notice.duration)}` : '';
      return op ? `${op} 将 ${target} 禁言${dur}` : `${target} 被禁言${dur}`;
    }
    case 'group_increase':
      return op && notice.subType === 'invite'
        ? `${op} 邀请 ${target} 加入群聊`
        : `${target} 加入群聊`;
    case 'group_decrease':
      if (notice.subType === 'kick' || notice.subType === 'kick_me') {
        return op ? `${op} 将 ${target} 移出群聊` : `${target} 被移出群聊`;
      }
      return `${target} 退出群聊`;
    case 'group_admin':
      return notice.subType === 'unset'
        ? `${target} 被取消群管理员`
        : `${target} 被设为群管理员`;
    case 'essence': {
      const msgRef = notice.targetMessageId ? `消息(${notice.targetMessageId})` : '一条消息';
      const action = notice.subType === 'delete' ? '移出群精华' : '设为群精华';
      return op ? `${op} 将 ${target} 的${msgRef}${action}` : `${target} 的${msgRef}被${action}`;
    }
    case 'poke': {
      const poked = notice.targetId !== undefined ? label(notice.targetId) : '对方';
      return `${target} 戳了戳 ${poked}`;
    }
  }
}

function nonemptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function unescapeCq(value: string, param: boolean): string {
  return value.replace(/&#91;|&#93;|&#44;|&amp;/g, (entity) => {
    if (entity === '&amp;') return '&';
    if (entity === '&#91;') return '[';
    if (entity === '&#93;') return ']';
    return param ? ',' : entity;
  });
}

function parseCq(message: string): OneBotV11Segment[] {
  let from = 0;
  const segments: OneBotV11Segment[] = [];
  const appendText = (text: string) => {
    if (text) segments.push({ type: 'text', data: { text: unescapeCq(text, false) } });
  };
  for (const match of message.matchAll(/\[CQ:([a-zA-Z0-9_-]+)((?:,[^\[\]]*)?)\]/g)) {
    const entries: [string, string][] = [];
    const params = match[2];
    let valid = true;
    if (params) {
      for (const part of params.slice(1).split(',')) {
        const eq = part.indexOf('=');
        if (eq <= 0) {
          valid = false;
          break;
        }
        entries.push([part.slice(0, eq), unescapeCq(part.slice(eq + 1), true)]);
      }
    }
    if (!valid) continue;
    appendText(message.slice(from, match.index));
    segments.push({ type: match[1]!, data: Object.fromEntries(entries) });
    from = match.index + match[0].length;
  }
  appendText(message.slice(from));
  return segments;
}

export function renderMessage(
  message: OneBotV11Event['message'],
  selfId: string,
  lookup: { member(id: string): string | undefined; replyAuthor(id: string): string | undefined; selfName?: string },
): string {
  const segments = oneBotSegments(message);
  if (!Array.isArray(segments)) throw new TypeError('message must be a CQ string or a segment array');
  return (segments as readonly OneBotV11Segment[]).map(({ type, data }) => {
    if (typeof type !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(type) || typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new TypeError('Invalid OneBot message segment');
    }
    switch (type) {
      case 'text':
        if (typeof data.text !== 'string') throw new TypeError('text segment requires data.text');
        return data.text;
      case 'at': {
        const target = id(data.qq, 'at.qq');
        if (target === 'all') return '@all';
        const known = lookup.member(target);
        // A configured name is the only reliable label for this account; the member cache may hold
        // the numeric id, which reads worse than the generic fallback.
        const name = target === selfId
          ? lookup.selfName ?? (known !== undefined && known !== target ? known : 'Bot')
          : known;
        return name === undefined ? `@${target}` : `@${name}(${target})`;
      }
      case 'reply': {
        const target = id(data.id, 'reply.id');
        const name = lookup.replyAuthor(target);
        // Keep the anchor, not quoted content that could survive a later recall.
        return name === undefined ? `[reply:${target}]` : `[reply:${target} @${name}]`;
      }
      default:
        return `[${type}]`;
    }
  }).join('');
}

export function oneBotSegments(message: OneBotV11Event['message']): readonly OneBotV11Segment[] | undefined {
  return typeof message === 'string' ? parseCq(message) : message;
}
