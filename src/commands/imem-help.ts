/** One `/imem` command, described once and shared by chat replies and help views. */
export interface CommandHelpEntry {
  readonly usage: string;
  readonly zh: string;
  readonly en: string;
}

/** Every user-facing `/imem` governance command, in display order. */
export const COMMAND_HELP: readonly CommandHelpEntry[] = Object.freeze([
  {
    usage: '/imem me [groupId]',
    zh: '查看本场景的个体画像卡与 1 跳关系；私聊下附带可查询的群画像清单，传 groupId 查看该群画像（仅私聊）',
    en: "Show this scene's profile card and 1-hop relations; DMs also list queryable groups and accept a groupId (DM only)",
  },
  {
    usage: '/imem source <id>',
    zh: '两层溯源：查看情景记忆原文或语义记忆的支撑情景',
    en: 'Inspect two-level provenance for an episode or semantic memory',
  },
  {
    usage: '/imem forget <keyword>',
    zh: '按关键词两跳级联遗忘记忆',
    en: 'Cascade-forget memories matching a keyword',
  },
  {
    usage: '/imem pause [on|off]',
    zh: '暂停或恢复自己的采集',
    en: 'Pause or resume your own capture',
  },
  {
    usage: '/imem profile list [page]',
    zh: '分页列出自己的个体画像（仅私聊）',
    en: 'List your profile items by page (DM only)',
  },
  {
    usage: '/imem profile add [group <groupId>] <identity|personal_fact|preference> <text>',
    zh: '手工新增并锁定一条个体画像（仅私聊）',
    en: 'Add and lock a manual profile item (DM only)',
  },
  {
    usage: '/imem profile edit <semanticId> <text>',
    zh: '编辑并人工锁定一条个体画像（仅私聊）',
    en: 'Edit and lock a profile item (DM only)',
  },
  {
    usage: '/imem profile remove <semanticId>',
    zh: '删除一条个体画像（仅私聊）',
    en: 'Remove a profile item (DM only)',
  },
  {
    usage: '/imem sync [list]',
    zh: '查看群聊画像向私聊工具开放的范围（仅私聊）',
    en: 'Inspect which group profiles private-chat tools may read (DM only)',
  },
  {
    usage: '/imem sync <groupId|*> <on|off>',
    zh: '按群或全局开/关群聊画像的私聊可查范围（仅私聊）',
    en: "Enable or disable private-chat access to a group's profile (DM only)",
  },
  {
    usage: '/imem grant [list]',
    zh: '列出已配置的跨场景授权策略（仅私聊）',
    en: 'List cross-scene scope grants (DM only)',
  },
  {
    usage: '/imem grant add <dm|group <sourceGroupId>> <*|identity|personal_fact|preference> <targetGroupId|*>',
    zh: '新增跨场景授权策略（仅私聊）',
    en: 'Add a cross-scene scope grant (DM only)',
  },
  {
    usage: '/imem grant remove <grantId>',
    zh: '撤销一条跨场景授权策略（仅私聊）',
    en: 'Remove a cross-scene scope grant (DM only)',
  },
  {
    usage: '/imem exclude <semanticId> <targetGroupId|*>',
    zh: '将单条语义记忆排除出跨场景共享（仅私聊）',
    en: 'Exclude one semantic memory from cross-scene sharing (DM only)',
  },
  {
    usage: '/imem unexclude <semanticId> <targetGroupId|*>',
    zh: '取消单条语义记忆的共享排除（仅私聊）',
    en: 'Remove a per-item sharing exclusion (DM only)',
  },
]);

/** Usage map keyed by command, used when a command does not match any branch. */
export const COMMAND_HELP_USAGE: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(COMMAND_HELP.map(entry => [entry.usage, entry.zh])),
);
