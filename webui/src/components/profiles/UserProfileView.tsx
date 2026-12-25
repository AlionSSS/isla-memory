import { useMemo, useReducer, useState } from 'react';
import { ArrowRight, Plus, Shield, Trash2 } from 'lucide-react';
import type { ChatSummary, UserProfileOverview } from '../../types.ts';
import { sanitizeDisplayText } from '../../utils/format.ts';
import type { ProfileScopeFilter } from '../../utils/urlState.ts';
import { Button } from '../ui/index.ts';
import {
  PROFILE_GROUP_META,
  type ProfileStatusFilter,
  SemanticSectionList,
  SemanticStatusFilterBar,
  buildGroupedSections,
  countByProfileStatus,
  matchesProfileStatus,
} from './SemanticSectionList.tsx';

export interface GrantFormState {
  sourceScopeType: 'dm' | 'group_member';
  sourceGroupId: string;
  subCategory: '*' | 'identity' | 'personal_fact' | 'preference';
  targetGroupId: string;
}

const INITIAL_GRANT_FORM: GrantFormState = {
  sourceScopeType: 'dm',
  sourceGroupId: '',
  subCategory: '*',
  targetGroupId: '*',
};

function grantFormReducer(
  state: GrantFormState,
  action: { type: 'patch'; patch: Partial<GrantFormState> },
): GrantFormState {
  return { ...state, ...action.patch };
}

function scopeChipClass(active: boolean): string {
  return `rounded-xl border px-2.5 py-1.5 text-left text-xs transition-colors ${
    active
      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] font-medium text-[var(--accent-primary)]'
      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--accent-primary)]'
  }`;
}

export function UserProfileView({
  userProfile,
  chats,
  selectedUserId,
  scopeFilter,
  pendingActions,
  onScopeFilterChange,
  onOpenGroupContext,
  onOpenEvidence,
  onToggleOptOut,
  onToggleDmSync,
  onAddGrant,
  onDeleteGrant,
  onRemoveExclusion,
}: {
  userProfile: UserProfileOverview;
  chats: ChatSummary[];
  selectedUserId: string;
  scopeFilter: ProfileScopeFilter;
  pendingActions: ReadonlySet<string>;
  onScopeFilterChange: (scope: ProfileScopeFilter) => void;
  onOpenGroupContext: (groupId: string) => void;
  onOpenEvidence: (id: string) => void;
  onToggleOptOut: (paused: boolean) => void;
  onToggleDmSync: (groupId: string, enabled: boolean) => void;
  onAddGrant: (form: GrantFormState) => void;
  onDeleteGrant: (grantId: string) => void;
  onRemoveExclusion: (semanticId: string, targetGroupId: string) => void;
}) {
  const [grantForm, dispatchGrant] = useReducer(grantFormReducer, INITIAL_GRANT_FORM);
  const [statusFilter, setStatusFilter] = useState<ProfileStatusFilter>('all');

  const selectedGroupFilterId = scopeFilter.startsWith('group:') ? scopeFilter.slice('group:'.length) : null;

  const scopeSummary = useMemo(() => {
    let dmCount = 0;
    const groupMap = new Map<string, { groupId: string; name: string | null; itemCount: number; lastSupportedAt: number }>();
    for (const item of userProfile.items) {
      if (item.scopeType === 'dm') {
        dmCount += 1;
        continue;
      }
      if (item.scopeType === 'group_member') {
        const prev = groupMap.get(item.chatId);
        if (prev) {
          prev.itemCount += 1;
          if (!prev.name && item.chatTitle) prev.name = item.chatTitle;
          if (item.lastSupportedAt > prev.lastSupportedAt) prev.lastSupportedAt = item.lastSupportedAt;
        } else {
          groupMap.set(item.chatId, {
            groupId: item.chatId,
            name: item.chatTitle ?? null,
            itemCount: 1,
            lastSupportedAt: item.lastSupportedAt,
          });
        }
      }
    }
    if (selectedGroupFilterId && userProfile.userId === selectedUserId && !groupMap.has(selectedGroupFilterId)) {
      const matchedChat = chats.find((c) => c.scope === 'group' && c.chatId === selectedGroupFilterId);
      groupMap.set(selectedGroupFilterId, {
        groupId: selectedGroupFilterId,
        name: matchedChat?.title ?? null,
        itemCount: 0,
        lastSupportedAt: 0,
      });
    }
    const groups = [...groupMap.values()].sort((a, b) => b.lastSupportedAt - a.lastSupportedAt);
    return { totalCount: userProfile.items.length, dmCount, groups };
  }, [userProfile, selectedGroupFilterId, selectedUserId, chats]);

  const scopedItems = useMemo(() => {
    if (scopeFilter === 'all') return userProfile.items;
    if (scopeFilter === 'dm') return userProfile.items.filter((item) => item.scopeType === 'dm');
    const targetGroupId = scopeFilter.slice('group:'.length);
    return userProfile.items.filter((item) => item.scopeType === 'group_member' && item.chatId === targetGroupId);
  }, [userProfile, scopeFilter]);

  const statusCounts = useMemo(() => countByProfileStatus(scopedItems), [scopedItems]);

  const filteredItems = useMemo(
    () => scopedItems.filter((item) => matchesProfileStatus(item, statusFilter)),
    [scopedItems, statusFilter],
  );

  const groupedSections = useMemo(
    () =>
      buildGroupedSections(
        filteredItems,
        PROFILE_GROUP_META,
        (item) => item.subCategory ?? '',
        { key: 'other', label: '其他画像', hint: '未细分维度条目' },
      ),
    [filteredItems],
  );

  const dmGlobalSync = userProfile.dmSync.find((s) => s.groupId === '*')?.enabled ?? true;

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <div className="panel-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-base font-semibold">
                {sanitizeDisplayText(userProfile.displayName) || userProfile.userId}
              </div>
              <div className="font-mono-num text-xs text-[var(--text-muted)]">
                主体 ID: {userProfile.userId} · 已生效 {countByProfileStatus(userProfile.items).confirmed} / 总计 {userProfile.items.length} 条
              </div>
            </div>
            <label className="flex items-center gap-2 rounded-lg bg-[var(--bg-elevated)] px-3 py-1.5 text-xs">
              <input
                type="checkbox"
                disabled={pendingActions.has(`optOut:${userProfile.userId}`)}
                checked={userProfile.paused}
                onChange={(e) => onToggleOptOut(e.target.checked)}
              />
              暂停采集该用户（Opt-Out）
            </label>
          </div>

          <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
            <div className="mb-2 flex h-6 items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">记忆来源筛选</div>
              <button
                type="button"
                disabled={!selectedGroupFilterId}
                tabIndex={selectedGroupFilterId ? 0 : -1}
                aria-hidden={!selectedGroupFilterId}
                onClick={() => {
                  if (selectedGroupFilterId) onOpenGroupContext(selectedGroupFilterId);
                }}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--accent-primary)] transition-opacity ${
                  selectedGroupFilterId
                    ? 'opacity-100 hover:bg-[var(--accent-primary-soft)]'
                    : 'pointer-events-none opacity-0'
                }`}
              >
                查看群共享上下文 <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => onScopeFilterChange('all')} className={scopeChipClass(scopeFilter === 'all')}>
                <span>全部</span>
                <span className="ml-1.5 font-mono-num text-[var(--text-muted)]">{scopeSummary.totalCount} 条</span>
              </button>
              <button type="button" onClick={() => onScopeFilterChange('dm')} className={scopeChipClass(scopeFilter === 'dm')}>
                <span>私聊记忆</span>
                <span className="ml-1.5 font-mono-num text-[var(--text-muted)]">{scopeSummary.dmCount} 条</span>
              </button>
              {scopeSummary.groups.map((gs) => {
                const filterKey: ProfileScopeFilter = `group:${gs.groupId}`;
                return (
                  <button
                    key={gs.groupId}
                    type="button"
                    onClick={() => onScopeFilterChange(filterKey)}
                    className={scopeChipClass(scopeFilter === filterKey)}
                  >
                    <span className="font-medium">{gs.name ?? gs.groupId}</span>
                    <span className="ml-1.5 font-mono-num text-[var(--text-muted)]">{gs.itemCount} 条</span>
                  </button>
                );
              })}
            </div>
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
              <SemanticStatusFilterBar
                value={statusFilter}
                counts={statusCounts}
                onChange={setStatusFilter}
              />
            </div>
          </div>
        </div>

        <SemanticSectionList
          sections={groupedSections}
          showScopeBadge
          emptyText={
            userProfile.items.length === 0
              ? '该主体暂无个体画像条目'
              : '当前来源或状态筛选下暂无个体画像条目'
          }
          onOpenEvidence={onOpenEvidence}
        />
      </div>

      <div className="space-y-4">
        <div className="panel-card space-y-3 p-4 text-xs">
          <div className="flex items-center gap-1.5 font-semibold">
            <Shield className="h-4 w-4 text-[var(--accent-primary)]" />
            作用域与隐私边界控制
          </div>

          <label className="flex items-center justify-between rounded-lg bg-[var(--bg-elevated)] p-2.5">
            <span>全局群聊穿透（私聊查群记忆）</span>
            <input
              type="checkbox"
              disabled={pendingActions.has(`dmSync:${userProfile.userId}:*`)}
              checked={dmGlobalSync}
              onChange={(e) => onToggleDmSync('*', e.target.checked)}
            />
          </label>

          <div className="space-y-1.5 pt-2">
            <div className="font-semibold text-[var(--text-secondary)]">跨场景授权白名单（{userProfile.scopeGrants.length}）</div>
            {userProfile.scopeGrants.map((g) => {
              const deleting = pendingActions.has(`delGrant:${g.id}`);
              return (
                <div key={g.id} className="flex items-center justify-between rounded-lg bg-[var(--bg-elevated)] px-2.5 py-2">
                  <div>
                    <span className="font-mono-num">
                      {g.sourceScopeType === 'dm' ? '私聊' : `群 ${g.sourceGroupId}`}
                    </span>
                    {' → '}
                    <span className="font-mono-num">{g.targetGroupId}</span>
                    <span className="ml-1.5 text-[var(--text-muted)]">({g.subCategory})</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    loading={deleting}
                    aria-label="删除授权"
                    onClick={() => onDeleteGrant(g.id)}
                    className="p-1 text-[var(--accent-danger)] hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              );
            })}

            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-2.5">
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  aria-label="源作用域"
                  value={grantForm.sourceScopeType}
                  onChange={(e) =>
                    dispatchGrant({
                      type: 'patch',
                      patch: { sourceScopeType: e.target.value as 'dm' | 'group_member' },
                    })
                  }
                  className="hairline-input px-2 py-1 text-[11px]"
                >
                  <option value="dm">源: 私聊</option>
                  <option value="group_member">源: 群内</option>
                </select>
                <select
                  aria-label="授权维度"
                  value={grantForm.subCategory}
                  onChange={(e) =>
                    dispatchGrant({
                      type: 'patch',
                      patch: { subCategory: e.target.value as GrantFormState['subCategory'] },
                    })
                  }
                  className="hairline-input px-2 py-1 text-[11px]"
                >
                  <option value="*">全部维度 (*)</option>
                  <option value="identity">身份属性</option>
                  <option value="personal_fact">个人事实</option>
                  <option value="preference">偏好</option>
                </select>
              </div>
              {grantForm.sourceScopeType === 'group_member' && (
                <input
                  aria-label="源群 ID"
                  value={grantForm.sourceGroupId}
                  onChange={(e) => dispatchGrant({ type: 'patch', patch: { sourceGroupId: e.target.value } })}
                  placeholder="源群 ID"
                  className="hairline-input w-full px-2 py-1 font-mono-num text-[11px]"
                />
              )}
              <div className="flex gap-1.5">
                <input
                  aria-label="目标群 ID"
                  value={grantForm.targetGroupId}
                  onChange={(e) => dispatchGrant({ type: 'patch', patch: { targetGroupId: e.target.value } })}
                  placeholder="目标群 ID 或 *"
                  className="hairline-input flex-1 px-2 py-1 font-mono-num text-[11px]"
                />
                <Button
                  variant="primary"
                  size="xs"
                  loading={pendingActions.has('addGrant')}
                  onClick={() => onAddGrant(grantForm)}
                >
                  <Plus className="h-3 w-3" /> {pendingActions.has('addGrant') ? '授权中...' : '授权'}
                </Button>
              </div>
            </div>
          </div>

          {userProfile.exclusions.length > 0 && (
            <div className="space-y-1.5 pt-2">
              <div className="font-semibold text-[var(--text-secondary)]">单条排除清单</div>
              {userProfile.exclusions.map((ex) => {
                const removing = pendingActions.has(`rmExcl:${ex.semanticId}:${ex.targetGroupId}`);
                return (
                  <div key={`${ex.semanticId}-${ex.targetGroupId}`} className="flex items-center justify-between gap-2 rounded bg-[var(--bg-elevated)] p-2">
                    <div className="min-w-0">
                      <div className="truncate">{ex.content}</div>
                      <div className="font-mono-num text-[11px] text-[var(--text-muted)]">排除目标: {ex.targetGroupId}</div>
                    </div>
                    <Button
                      variant="ghost"
                      size="xs"
                      loading={removing}
                      onClick={() => onRemoveExclusion(ex.semanticId, ex.targetGroupId)}
                      className="text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] hover:text-[var(--accent-primary)]"
                    >
                      {removing ? '撤销中...' : '撤销'}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
