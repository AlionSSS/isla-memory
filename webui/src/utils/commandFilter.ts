import type { ChatSummary, NavSection, SubjectSummary } from '../types.ts';

export interface CommandItem {
  id: string;
  group: string;
  label: string;
  subLabel?: string;
  action: () => void;
}

export interface CommandPaletteHandlers {
  onNavigate: (section: NavSection) => void;
  onOpenChatMemories: (chatKey: string) => void;
  onOpenProfile: (kind: 'user' | 'group', id: string) => void;
}

export function buildCommandItems(
  chats: ChatSummary[],
  subjects: SubjectSummary[],
  handlers: CommandPaletteHandlers,
): CommandItem[] {
  const pages: CommandItem[] = [
    { id: 'nav-overview', group: '工作区跳转', label: '系统总览', subLabel: '多机器人健康、向量底座与配额', action: () => handlers.onNavigate('overview') },
    { id: 'nav-memories', group: '工作区跳转', label: '记忆浏览器', subLabel: '情景记忆、语义记忆与原始冷存', action: () => handlers.onNavigate('memories') },
    { id: 'nav-profiles', group: '工作区跳转', label: '认知画像', subLabel: '个体画像、群体语境与跨场景授权', action: () => handlers.onNavigate('profiles') },
    { id: 'nav-graph', group: '工作区跳转', label: '关系图谱', subLabel: '语义图谱与群内互动信号拓扑', action: () => handlers.onNavigate('graph') },
    { id: 'nav-recall', group: '工作区跳转', label: '召回调试台', subLabel: '无副作用模拟召回与打分诊断', action: () => handlers.onNavigate('recall') },
    { id: 'nav-pipeline', group: '工作区跳转', label: '提炼进度', subLabel: '情景切分、语义提炼与周期全局反思', action: () => handlers.onNavigate('pipeline') },
    { id: 'nav-settings', group: '工作区跳转', label: '配置中心', subLabel: '全局基线、单 Bot 覆盖与令牌管理', action: () => handlers.onNavigate('settings') },
  ];
  const chatItems: CommandItem[] = chats.map((c) => ({
    id: `chat-${c.scope}-${c.chatId}`,
    group: '按会话查看记忆 / 画像',
    label: c.title ? `${c.title} (${c.chatId})` : `${c.scope === 'group' ? '群聊' : '私聊'} ${c.chatId}`,
    subLabel: `情景 ${c.episodeCount} · 语义 ${c.semanticCount}`,
    action: () =>
      c.scope === 'group'
        ? handlers.onOpenProfile('group', c.chatId)
        : handlers.onOpenChatMemories(`${c.scope}:${c.chatId}`),
  }));
  const userItems: CommandItem[] = subjects.map((u) => ({
    id: `user-${u.userId}`,
    group: '个体画像直达',
    label: `${u.displayName} (${u.userId})`,
    subLabel: `已生效 ${u.semanticCount} · 观察期 ${u.tentativeCount}`,
    action: () => handlers.onOpenProfile('user', u.userId),
  }));
  return [...pages, ...chatItems, ...userItems];
}

export function filterCommandItems<T extends Pick<CommandItem, 'label' | 'subLabel'>>(
  allItems: T[],
  query: string,
  emptyLimit = 14,
  searchLimit = 16,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return allItems.slice(0, emptyLimit);
  return allItems
    .filter((i) => `${i.label} ${i.subLabel ?? ''}`.toLowerCase().includes(q))
    .slice(0, searchLimit);
}
