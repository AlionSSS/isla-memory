import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import type { AccessContext, Scope, SemanticGraphNodeType } from '../types.js';

export interface MemberDisplay {
  displayNameFor(ctx: AccessContext, userId: string, fallback?: string): string;
  formatGraphEndpoint(
    ctx: AccessContext,
    nodeType: SemanticGraphNodeType,
    canonicalKey: string,
    name: string,
  ): string;
}

export function createMemberDisplay(db: Database.Database, access: BotAccess): MemberDisplay {
  const { bot } = access;
  const findMemberName = db.prepare<[Scope, string, string], string>(`
    SELECT display_name FROM chat_members WHERE scope = ? AND chat_id = ? AND user_id = ?
  `).pluck();

  function displayNameFor(ctx: AccessContext, userId: string, fallback?: string): string {
    const local = findMemberName.get(ctx.messageType, ctx.chatId, userId);
    if (local) return local;
    if (ctx.messageType === 'private' && userId === ctx.chatId) {
      const syncedGroup = access.dmSyncedGroupWhere(ctx, 'cm.chat_id');
      const synced = db.prepare<(string | number)[], string>(`
        SELECT cm.display_name
        FROM chat_members cm
        WHERE cm.scope = 'group'
          AND cm.user_id = ?
          AND (${syncedGroup.sql})
        ORDER BY cm.updated_at DESC
        LIMIT 1
      `).pluck().get(userId, ...syncedGroup.params);
      if (synced) return synced;
    }
    return fallback && fallback.trim() ? fallback : userId;
  }

  function formatGraphEndpoint(
    ctx: AccessContext,
    nodeType: SemanticGraphNodeType,
    canonicalKey: string,
    name: string,
  ): string {
    if (nodeType === 'User') {
      if (canonicalKey === bot.accountId) return `我(${bot.accountId})`;
      const display = displayNameFor(ctx, canonicalKey, name);
      return display === canonicalKey ? canonicalKey : `${display}(${canonicalKey})`;
    }
    return name || canonicalKey;
  }

  return { displayNameFor, formatGraphEndpoint };
}
