import { useState } from 'react';
import { ChevronDown, ChevronRight, Eye, Lock } from 'lucide-react';
import type { SemanticItem } from '../../types.ts';
import { facetLabel, formatTime, statusLabel, statusTone } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import { Button, EmptyState } from '../ui/index.ts';

export type ProfileStatusFilter = 'all' | 'confirmed' | 'tentative' | 'stale';

export interface ProfileStatusCounts {
  total: number;
  confirmed: number;
  tentative: number;
  stale: number;
}

export function countByProfileStatus(items: readonly SemanticItem[]): ProfileStatusCounts {
  let confirmed = 0;
  let tentative = 0;
  let stale = 0;
  for (const item of items) {
    if (item.status === 'confirmed') confirmed += 1;
    else if (item.status === 'tentative') tentative += 1;
    else stale += 1;
  }
  return { total: items.length, confirmed, tentative, stale };
}

export function matchesProfileStatus(item: SemanticItem, filter: ProfileStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'confirmed') return item.status === 'confirmed';
  if (filter === 'tentative') return item.status === 'tentative';
  return item.status !== 'confirmed' && item.status !== 'tentative';
}

export function SemanticStatusFilterBar({
  value,
  counts,
  onChange,
}: {
  value: ProfileStatusFilter;
  counts: ProfileStatusCounts;
  onChange: (next: ProfileStatusFilter) => void;
}) {
  const options: Array<{ key: ProfileStatusFilter; label: string; count: number }> = [
    { key: 'all', label: '全部状态', count: counts.total },
    { key: 'confirmed', label: '已生效', count: counts.confirmed },
    { key: 'tentative', label: '观察期', count: counts.tentative },
  ];
  if (counts.stale > 0 || value === 'stale') {
    options.push({ key: 'stale', label: '已过期 / 替代', count: counts.stale });
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-[11px] text-[var(--text-muted)]">状态：</span>
      {options.map((opt) => {
        const active = value === opt.key;
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            className={`rounded-lg border px-2 py-1 text-[11px] transition-colors ${
              active
                ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]'
            }`}
          >
            <span>{opt.label}</span>
            <span className="ml-1 font-mono-num opacity-75">{opt.count}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface SemanticSection {
  key: string;
  label: string;
  hint: string;
  items: SemanticItem[];
}

export interface SectionMeta {
  key: string;
  label: string;
  hint: string;
}

export const PROFILE_GROUP_META: ReadonlyArray<SectionMeta> = [
  { key: 'identity', label: '身份属性', hint: '身份、角色、职业与关系定位' },
  { key: 'personal_fact', label: '个人事实', hint: '长期经历、客观状态与个人背景' },
  { key: 'preference', label: '偏好', hint: '喜好习惯、选择倾向与沟通风格' },
];

export const GROUP_CONTEXT_META: ReadonlyArray<SectionMeta> = [
  { key: 'group_context', label: '群体语境', hint: '群定位、群规、群梗百科与公共资源' },
  { key: 'domain_fact', label: '领域事实', hint: '共识决策、排障结论与客观事物事实' },
];

export function buildGroupedSections(
  items: SemanticItem[],
  metas: ReadonlyArray<SectionMeta>,
  pickKey: (item: SemanticItem) => string,
  fallbackMeta: SectionMeta,
): SemanticSection[] {
  const buckets = new Map<string, SemanticItem[]>();
  for (const meta of metas) buckets.set(meta.key, []);
  const other: SemanticItem[] = [];
  for (const item of items) {
    const bucket = buckets.get(pickKey(item));
    if (bucket) bucket.push(item);
    else other.push(item);
  }
  const sections: SemanticSection[] = metas
    .map((meta) => ({ ...meta, items: buckets.get(meta.key) ?? [] }))
    .filter((section) => section.items.length > 0);
  if (other.length > 0) sections.push({ ...fallbackMeta, items: other });
  return sections;
}

export function SemanticSectionList({
  sections,
  emptyText,
  showScopeBadge = false,
  onOpenEvidence,
}: {
  sections: SemanticSection[];
  emptyText: string;
  showScopeBadge?: boolean;
  onOpenEvidence: (id: string) => void;
}) {
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const toggleSection = (key: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      {sections.map((section) => {
        const collapsed = collapsedKeys.has(section.key);
        return (
          <section key={section.key} className="space-y-2.5">
            <button
              type="button"
              onClick={() => toggleSection(section.key)}
              aria-expanded={!collapsed}
              className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left transition hover:bg-[var(--bg-elevated)]"
            >
              <div className="flex items-center gap-2">
                {collapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                )}
                <span className="h-3.5 w-1 rounded-full bg-[var(--accent-primary)]" />
                <h3 className="text-xs font-semibold tracking-wide text-[var(--text-primary)]">{section.label}</h3>
                <Badge tone="primary">{section.items.length} 条</Badge>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">{section.hint}</span>
            </button>
            {!collapsed && (
              <div className="space-y-2.5">
                {section.items.map((item) => (
                  <div
                    key={item.id}
                    className={`panel-card p-4 ${
                      item.status === 'expired' || item.status === 'superseded' ? 'opacity-70' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {showScopeBadge && (
                          <Badge tone="neutral">{item.scopeType === 'dm' ? '私聊记忆' : `群内 · ${item.chatTitle ?? item.chatId}`}</Badge>
                        )}
                        {item.facet && <Badge tone="signal">{facetLabel(item.facet)}</Badge>}
                        <Badge tone={statusTone(item.status)}>{statusLabel(item.status)}</Badge>
                        {item.editedAt && (
                          <Badge tone="episodic">
                            <Lock className="h-3 w-3" /> 锁定
                          </Badge>
                        )}
                      </div>
                      <Button variant="secondary" size="xs" onClick={() => onOpenEvidence(item.id)}>
                        <Eye className="h-3 w-3" /> 证据
                      </Button>
                    </div>
                    <p className="mt-2 text-sm">{item.content}</p>
                    <div className="mt-1.5 font-mono-num text-[11px] text-[var(--text-muted)]">
                      最近支持 {formatTime(item.lastSupportedAt)} · 印证 {item.evidenceCount}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        );
      })}
      {sections.length === 0 && <EmptyState text={emptyText} className="py-10" />}
    </div>
  );
}
