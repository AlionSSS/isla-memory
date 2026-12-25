import type { GroupProfileScope, ManagedUserProfile, UserProfileView } from '../types.js';

export const COMMAND_CARD_LENGTH_LIMIT = 6000;
const FORWARD_NODE_CHAR_LIMIT = 1500;
const FORWARD_MAX_NODES = 20;

/** How a command result is rendered back into a structured reply. */
export type CommandFormat = 'card' | 'list' | 'json';

/** Payload behind `format: 'card'`: the profile plus the pullable group scopes it was read alongside. */
export interface PersonaCard {
  readonly profile: UserProfileView;
  readonly groupScopes?: readonly GroupProfileScope[];
  readonly scopeLabel?: string;
}

export interface CommandForwardNode {
  readonly title: string;
  readonly content: string;
}

export type CommandReplyPayload =
  | {
      readonly type: 'text';
      readonly text: string;
    }
  | {
      readonly type: 'forward_nodes';
      readonly text: string;
      readonly nodes: readonly CommandForwardNode[];
    };

interface PersonaSection {
  readonly title: string;
  readonly countLabel: string;
  readonly summaryLine: string;
  readonly entries: string[];
}

const cardValue = (value: string): string => value.replace(/\s+/gu, ' ').trim();

function personaHeader(card: UserProfileView): string {
  const name = cardValue(card.name);
  return name !== '' && name !== card.userId ? `${name}（${card.userId}）` : card.userId;
}

const withProfileSource = (text: string, source: string | undefined): string =>
  source && (source.endsWith('(shared)') || source === 'shared') ? `${text} [${source}]` : text;

function groupPersonaRelations(
  relations: UserProfileView['relations'],
): { target: string; labels: string[] }[] {
  const groups: { target: string; labels: string[]; seen: Set<string> }[] = [];
  const byTarget = new Map<string, { target: string; labels: string[]; seen: Set<string> }>();
  for (const rel of relations) {
    const target = cardValue(rel.target);
    const baseLabel = cardValue(rel.label || rel.relation);
    if (target === '' || baseLabel === '') continue;
    const label = withProfileSource(baseLabel, rel.source);
    let group = byTarget.get(target);
    if (!group) {
      group = { target, labels: [], seen: new Set() };
      byTarget.set(target, group);
      groups.push(group);
    }
    if (!group.seen.has(label)) {
      group.seen.add(label);
      group.labels.push(label);
    }
  }
  return groups.map(({ target, labels }) => ({ target, labels }));
}

function collectPersonaSections(card: UserProfileView): { header: string; sections: PersonaSection[] } {
  const header = personaHeader(card);
  const sections: PersonaSection[] = [];
  const pushItems = (
    title: string,
    items: readonly { readonly content: string; readonly source?: string }[],
  ) => {
    const entries = items
      .map(({ content, source }) => {
        const text = cardValue(content);
        return text === '' ? '' : `• ${withProfileSource(text, source)}`;
      })
      .filter(Boolean);
    if (entries.length === 0) return;
    sections.push({
      title,
      countLabel: String(entries.length),
      summaryLine: `${title}：${entries.length} 条`,
      entries,
    });
  };
  pushItems('身份定位', card.identity);
  pushItems('个人事实', card.personalFacts);
  pushItems('偏好与习惯', card.preferences);

  const relationGroups = groupPersonaRelations(card.relations);
  if (relationGroups.length > 0) {
    const totalLabels = relationGroups.reduce((sum, group) => sum + group.labels.length, 0);
    const sameCount = relationGroups.length === totalLabels;
    const countLabel = sameCount
      ? `${relationGroups.length} 对象`
      : `${relationGroups.length} 对象 · ${totalLabels} 条`;
    const summaryLine = sameCount
      ? `关系网络：${relationGroups.length} 个对象`
      : `关系网络：${relationGroups.length} 个对象 · ${totalLabels} 条`;
    const entries = relationGroups.map(({ target, labels }) =>
      labels.length === 1
        ? `• ${target}：${labels[0]}`
        : `• ${target}\n${labels.map(label => `  - ${label}`).join('\n')}`,
    );
    sections.push({ title: '关系网络', countLabel, summaryLine, entries });
  }
  return { header, sections };
}

function renderCardText(
  header: string,
  sections: readonly PersonaSection[],
  dropped: ReadonlyMap<string, number>,
): string {
  const blocks = [`👤 ${header}`];
  for (const section of sections) {
    if (section.entries.length === 0) continue;
    const cut = dropped.get(section.title) ?? 0;
    const body = [...section.entries];
    if (cut > 0) body.push(`…（已截断 ${cut} 条）`);
    blocks.push(`【${section.title} · ${section.countLabel}】\n${body.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/** `/imem me` plain-text layout (also used as fallback when merged-forward delivery is unavailable). */
export function formatPersonaCard(card: UserProfileView): string {
  const { header, sections } = collectPersonaSections(card);
  if (sections.length === 0) return `👤 ${header}\n暂无画像记忆。`;
  const dropped = new Map<string, number>();
  let text = renderCardText(header, sections, dropped);
  for (const section of [...sections].reverse()) {
    while (section.entries.length > 0 && text.length > COMMAND_CARD_LENGTH_LIMIT) {
      section.entries.pop();
      dropped.set(section.title, (dropped.get(section.title) ?? 0) + 1);
      text = renderCardText(header, sections, dropped);
    }
  }
  return text;
}

function chunkEntries(entries: readonly string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLength = 0;
  for (const entry of entries) {
    const added = current.length === 0 ? entry.length : entry.length + 1;
    if (current.length > 0 && currentLength + added > maxChars) {
      chunks.push(current.join('\n'));
      current = [entry];
      currentLength = entry.length;
    } else {
      current.push(entry);
      currentLength += added;
    }
  }
  if (current.length > 0) chunks.push(current.join('\n'));
  return chunks;
}

function groupScopeLabel(scope: GroupProfileScope): string {
  const name = cardValue(scope.name ?? '');
  return name === '' ? scope.groupId : `${name}(${scope.groupId})`;
}

function personaScopeEntries(scopes: readonly GroupProfileScope[]): string[] {
  return scopes.map(scope => `• ${groupScopeLabel(scope)}：${scope.itemCount} 条`);
}

function personaScopeText(scopes: readonly GroupProfileScope[]): string {
  if (scopes.length === 0) return '';
  return `【画像分布 · ${scopes.length} 个群】\n${personaScopeEntries(scopes).join('\n')}`;
}

/** `/imem me`: render as QQ merged-forward nodes with a plain-text fallback; empty profiles stay plain text. */
export function formatPersonaForward(
  card: UserProfileView,
  options: { readonly groupScopes?: readonly GroupProfileScope[]; readonly scopeLabel?: string } = {},
): CommandReplyPayload {
  const scopes = options.groupScopes ?? [];
  const fallbackText = [
    options.scopeLabel ? `【群 ${options.scopeLabel}】` : '',
    formatPersonaCard(card),
    personaScopeText(scopes),
  ]
    .filter(Boolean)
    .join('\n\n');

  const { header, sections } = collectPersonaSections(card);
  if (sections.length === 0 && scopes.length === 0) {
    return { type: 'text', text: fallbackText };
  }

  const nodes: CommandForwardNode[] = [
    {
      title: '记忆画像卡',
      content: [
        options.scopeLabel ? `👤 ${header} · 群 ${options.scopeLabel}` : `👤 ${header}`,
        ...sections.map(section => section.summaryLine),
      ].join('\n'),
    },
  ];
  // Reserve space for the in-bubble section title (`【title · count (i/n)】\n`) because QQ renders
  // the bot's own nickname on every forward bubble instead of node title.
  const chunkLimit = Math.max(200, FORWARD_NODE_CHAR_LIMIT - 48);
  for (const section of sections) {
    const chunks = chunkEntries(section.entries, chunkLimit);
    chunks.forEach((body, index) => {
      const part = chunks.length > 1 ? ` · ${index + 1}/${chunks.length}` : '';
      const heading = `【${section.title} · ${section.countLabel}${part}】`;
      nodes.push({
        title: `${section.title} (${section.countLabel}${part})`,
        content: `${heading}\n${body}`,
      });
    });
  }
  if (scopes.length > 0) {
    const chunks = chunkEntries(personaScopeEntries(scopes), chunkLimit);
    chunks.forEach((body, index) => {
      const part = chunks.length > 1 ? ` · ${index + 1}/${chunks.length}` : '';
      nodes.push({
        title: `画像分布 (${scopes.length} 个群${part})`,
        content: `【画像分布 · ${scopes.length} 个群${part}】\n${body}`,
      });
    });
  }
  if (nodes.length > FORWARD_MAX_NODES) {
    return {
      type: 'forward_nodes',
      text: fallbackText,
      nodes: [
        ...nodes.slice(0, FORWARD_MAX_NODES - 1),
        {
          title: '提示',
          content: '画像条目较多，其余内容已省略，可私聊发送 /imem profile list 分页查看。',
        },
      ],
    };
  }
  return { type: 'forward_nodes', text: fallbackText, nodes };
}

function formatProfileItem(item: ManagedUserProfile): string {
  return JSON.stringify({
    subCategory: item.subCategory,
    content: item.content,
    scope: item.scopeType === 'dm' ? 'dm' : `group:${item.chatId}`,
    origin: item.origin,
    locked: item.editedAt !== null,
    id: item.id,
    ...(item.exclusions.length ? { exclusions: item.exclusions } : {}),
  });
}

function formatProfileList(value: unknown): string {
  const { page, items, hasMore, nextPage } = value as {
    page: number;
    items: readonly ManagedUserProfile[];
    hasMore: boolean;
    nextPage?: number;
  };
  const lines = ['{', `  "page": ${page},`, '  "items": ['];
  items.forEach((item, index) =>
    lines.push(`    ${formatProfileItem(item)}${index < items.length - 1 ? ',' : ''}`),
  );
  lines.push('  ],', `  "hasMore": ${hasMore}${nextPage === undefined ? '' : ','}`);
  if (nextPage !== undefined) lines.push(`  "nextPage": ${nextPage}`);
  lines.push('}');
  return lines.join('\n');
}

/** Render a command result into the structured API reply payload. */
export function renderCommandReply(received: {
  readonly format: CommandFormat;
  readonly result: unknown;
}): CommandReplyPayload {
  if (received.format === 'card') {
    const card = received.result as PersonaCard;
    return formatPersonaForward(card.profile, {
      ...(card.groupScopes ? { groupScopes: card.groupScopes } : {}),
      ...(card.scopeLabel ? { scopeLabel: card.scopeLabel } : {}),
    });
  }
  const text =
    received.format === 'list'
      ? formatProfileList(received.result)
      : JSON.stringify(received.result, null, 2);
  if (text.length > COMMAND_CARD_LENGTH_LIMIT) {
    return { type: 'text', text: '结果过长，未发送。请缩小查询范围。' };
  }
  return { type: 'text', text };
}
