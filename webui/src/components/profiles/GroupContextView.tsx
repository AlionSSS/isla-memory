import { useMemo, useState } from 'react';
import type { GroupContextOverview } from '../../types.ts';
import { sanitizeDisplayText } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import {
  GROUP_CONTEXT_META,
  type ProfileStatusFilter,
  SemanticSectionList,
  SemanticStatusFilterBar,
  buildGroupedSections,
  countByProfileStatus,
  matchesProfileStatus,
} from './SemanticSectionList.tsx';

export function GroupContextView({
  groupOverview,
  pendingActions,
  onToggleGroupCollect,
  onOpenEvidence,
  onSelectMember,
}: {
  groupOverview: GroupContextOverview;
  pendingActions: ReadonlySet<string>;
  onToggleGroupCollect: (collectEnabled: boolean) => void;
  onOpenEvidence: (id: string) => void;
  onSelectMember: (userId: string) => void;
}) {
  const [statusFilter, setStatusFilter] = useState<ProfileStatusFilter>('all');
  const statusCounts = useMemo(() => countByProfileStatus(groupOverview.items), [groupOverview.items]);
  const filteredItems = useMemo(
    () => groupOverview.items.filter((item) => matchesProfileStatus(item, statusFilter)),
    [groupOverview.items, statusFilter],
  );

  const groupContextSections = useMemo(
    () =>
      buildGroupedSections(
        filteredItems,
        GROUP_CONTEXT_META,
        (item) => item.category,
        { key: 'other', label: '其他认知', hint: '群共享记忆条目' },
      ),
    [filteredItems],
  );

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <div className="panel-card space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-base font-semibold">
                {sanitizeDisplayText(groupOverview.title) || `群 ${groupOverview.groupId}`}
              </div>
              <div className="font-mono-num text-xs text-[var(--text-muted)]">
                群 ID: {groupOverview.groupId} · 已生效 {statusCounts.confirmed} / 总计 {statusCounts.total} 条
              </div>
            </div>
            <label className="flex items-center gap-2 rounded-lg bg-[var(--bg-elevated)] px-3 py-1.5 text-xs">
              <input
                type="checkbox"
                disabled={pendingActions.has(`groupCollect:${groupOverview.groupId}`)}
                checked={groupOverview.collectEnabled}
                onChange={(e) => onToggleGroupCollect(e.target.checked)}
              />
              启用群采集与召回
            </label>
          </div>
          <div className="border-t border-[var(--border-subtle)] pt-2.5">
            <SemanticStatusFilterBar
              value={statusFilter}
              counts={statusCounts}
              onChange={setStatusFilter}
            />
          </div>
        </div>

        <SemanticSectionList
          sections={groupContextSections}
          emptyText={groupOverview.items.length === 0 ? '该群暂无群共享上下文沉淀' : '当前状态筛选下暂无群共享条目'}
          onOpenEvidence={onOpenEvidence}
        />
      </div>

      <div className="panel-card p-4">
        <div className="mb-3 text-xs font-semibold text-[var(--text-secondary)]">
          群成员个体画像索引（{groupOverview.members.length}）
        </div>
        <div className="max-h-[460px] space-y-1.5 overflow-y-auto">
          {groupOverview.members.map((m) => (
            <button
              key={m.userId}
              type="button"
              onClick={() => onSelectMember(m.userId)}
              className="panel-elevated flex w-full items-center justify-between px-3 py-2 text-left text-xs hover:border-[var(--accent-primary)]"
            >
              <div className="min-w-0">
                <div className="truncate font-medium">{sanitizeDisplayText(m.displayName) || m.userId}</div>
                <div className="font-mono-num text-[11px] text-[var(--text-muted)]">{m.userId}</div>
              </div>
              <Badge tone="neutral">{m.profileCount} 条</Badge>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
