import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Search, User, Users } from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type { ChatSummary, GroupContextOverview, SubjectSummary, UserProfileOverview } from '../types.ts';
import type { ProfileScopeFilter, UrlProfilesState } from '../utils/urlState.ts';
import { sanitizeDisplayText } from '../utils/format.ts';
import { useToast } from './Toast.tsx';
import { Button, EmptyState, SegmentedControl } from './ui/index.ts';
import { GroupContextView } from './profiles/GroupContextView.tsx';
import { UserProfileView, type GrantFormState } from './profiles/UserProfileView.tsx';

export function ProfilesPage({
  bot,
  chats,
  subjects,
  contextLoaded,
  urlParams,
  onUrlParamsChange,
  memoryRevision = 0,
  onOpenEvidence,
}: {
  bot: { botId: string };
  chats: ChatSummary[];
  subjects: SubjectSummary[];
  contextLoaded: boolean;
  urlParams: UrlProfilesState;
  onUrlParamsChange: (patch: Partial<UrlProfilesState>, options?: { replace?: boolean }) => void;
  memoryRevision?: number;
  onOpenEvidence: (id: string) => void;
}) {
  const toast = useToast();
  const botKey = bot.botId;

  const { mode, uid: selectedUserId, gid: selectedGroupId, scope: scopeFilter } = urlParams;
  const [userIdInput, setUserIdInput] = useState(selectedUserId);
  const groupChats = useMemo(() => chats.filter((c) => c.scope === 'group'), [chats]);
  const [pendingActions, setPendingActions] = useState<Set<string>>(() => new Set());

  const selectUser = useCallback(
    (userId: string, nextScope: ProfileScopeFilter = 'all', options?: { replace?: boolean }) => {
      setUserIdInput(userId);
      onUrlParamsChange({ mode: 'user', uid: userId, scope: nextScope }, options);
    },
    [onUrlParamsChange],
  );

  const prevBotKeyRef = useRef(botKey);
  useEffect(() => {
    if (prevBotKeyRef.current !== botKey) {
      prevBotKeyRef.current = botKey;
      setPendingActions(new Set());
    }
  }, [botKey]);

  useEffect(() => {
    setUserIdInput(selectedUserId);
  }, [selectedUserId]);

  useEffect(() => {
    if (!contextLoaded) return;
    if (!selectedUserId && subjects[0]) {
      onUrlParamsChange({ uid: subjects[0].userId, scope: 'all' }, { replace: true });
    }
  }, [contextLoaded, subjects, selectedUserId, mode, onUrlParamsChange]);

  useEffect(() => {
    if (!contextLoaded) return;
    if (groupChats.length === 0) return;
    if (!selectedGroupId || !groupChats.some((g) => g.chatId === selectedGroupId)) {
      onUrlParamsChange({ gid: groupChats[0]!.chatId }, { replace: true });
    }
  }, [contextLoaded, groupChats, selectedGroupId, mode, onUrlParamsChange]);

  const userQuery = useApiQuery<UserProfileOverview>(
    mode === 'user' && selectedUserId ? `${botKey}:user:${selectedUserId}` : null,
    (signal) =>
      apiFetch<UserProfileOverview>(botApiPath(bot, `/profiles/users/${encodeURIComponent(selectedUserId)}`), { signal }),
    {
      keepPreviousData: false,
      onError: (err) => {
        toast.error(`加载个体画像失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const groupQuery = useApiQuery<GroupContextOverview>(
    mode === 'group' && selectedGroupId ? `${botKey}:group:${selectedGroupId}` : null,
    (signal) =>
      apiFetch<GroupContextOverview>(botApiPath(bot, `/profiles/groups/${encodeURIComponent(selectedGroupId)}`), { signal }),
    {
      keepPreviousData: false,
      onError: (err) => {
        toast.error(`加载群共享上下文失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const userProfile = userQuery.data ?? null;
  const groupOverview = groupQuery.data ?? null;

  const userReloadRef = useRef(userQuery.reload);
  userReloadRef.current = userQuery.reload;
  const groupReloadRef = useRef(groupQuery.reload);
  groupReloadRef.current = groupQuery.reload;
  const prevRevisionRef = useRef(memoryRevision);
  useEffect(() => {
    if (prevRevisionRef.current !== memoryRevision) {
      prevRevisionRef.current = memoryRevision;
      if (mode === 'user' && selectedUserId) void userReloadRef.current();
      if (mode === 'group' && selectedGroupId) void groupReloadRef.current();
    }
  }, [memoryRevision, mode, selectedUserId, selectedGroupId]);

  function submitUserIdForm(e: FormEvent) {
    e.preventDefault();
    const trimmed = userIdInput.trim();
    if (!trimmed) {
      toast.warning('请输入有效的用户 ID');
      return;
    }
    if (trimmed === selectedUserId) {
      void userQuery.reload();
      return;
    }
    selectUser(trimmed);
  }

  async function runPendingAction(key: string, action: () => Promise<void>) {
    if (pendingActions.has(key)) return;
    setPendingActions((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      await action();
    } finally {
      setPendingActions((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  async function toggleOptOut(paused: boolean) {
    if (!userProfile) return;
    const prevPaused = userProfile.paused;
    await runPendingAction(`optOut:${userProfile.userId}`, async () => {
      userQuery.setData((prev) => (prev ? { ...prev, paused } : prev));
      try {
        await apiFetch(botApiPath(bot, '/policies/user-opt-out'), {
          method: 'PUT',
          body: JSON.stringify({ userId: userProfile.userId, paused }),
        });
        toast.success(paused ? '已暂停采集该用户' : '已恢复采集该用户');
        await userQuery.reload();
      } catch (err) {
        userQuery.setData((prev) => (prev ? { ...prev, paused: prevPaused } : prev));
        toast.error(`更新采集状态失败: ${getErrorMessage(err)}`);
      }
    });
  }

  async function toggleDmSync(groupId: string, enabled: boolean) {
    if (!userProfile) return;
    const prevSync = userProfile.dmSync;
    await runPendingAction(`dmSync:${userProfile.userId}:${groupId}`, async () => {
      userQuery.setData((prev) => {
        if (!prev) return prev;
        const exists = prev.dmSync.some((s) => s.groupId === groupId);
        const nextSync = exists
          ? prev.dmSync.map((s) => (s.groupId === groupId ? { ...s, enabled } : s))
          : [...prev.dmSync, { groupId, enabled, updatedAt: Date.now() }];
        return { ...prev, dmSync: nextSync };
      });
      try {
        await apiFetch(botApiPath(bot, '/policies/dm-sync'), {
          method: 'PUT',
          body: JSON.stringify({ userId: userProfile.userId, groupId, enabled }),
        });
        toast.success(enabled ? '已开启全局群聊穿透' : '已关闭全局群聊穿透');
        await userQuery.reload();
      } catch (err) {
        userQuery.setData((prev) => (prev ? { ...prev, dmSync: prevSync } : prev));
        toast.error(`更新群聊穿透策略失败: ${getErrorMessage(err)}`);
      }
    });
  }

  async function addGrant(grantForm: GrantFormState) {
    if (!userProfile) return;
    const targetGroupId = grantForm.targetGroupId.trim();
    const sourceGroupId = grantForm.sourceGroupId.trim();
    if (!targetGroupId) {
      toast.warning('请填写目标群 ID 或 *');
      return;
    }
    if (grantForm.sourceScopeType === 'group_member' && !sourceGroupId) {
      toast.warning('源为群内时请填写源群 ID');
      return;
    }
    await runPendingAction('addGrant', async () => {
      try {
        await apiFetch(botApiPath(bot, '/policies/scope-grants'), {
          method: 'POST',
          body: JSON.stringify({
            userId: userProfile.userId,
            ...grantForm,
            sourceGroupId,
            targetGroupId,
          }),
        });
        toast.success('已添加跨场景授权白名单');
        await userQuery.reload();
      } catch (err) {
        toast.error(`添加授权失败: ${getErrorMessage(err)}`);
      }
    });
  }

  async function deleteGrant(grantId: string) {
    await runPendingAction(`delGrant:${grantId}`, async () => {
      try {
        await apiFetch(botApiPath(bot, `/policies/scope-grants/${encodeURIComponent(grantId)}`), { method: 'DELETE' });
        toast.success('已删除跨场景授权');
        await userQuery.reload();
      } catch (err) {
        toast.error(`删除授权失败: ${getErrorMessage(err)}`);
      }
    });
  }

  async function removeExclusion(semanticId: string, targetGroupId: string) {
    await runPendingAction(`rmExcl:${semanticId}:${targetGroupId}`, async () => {
      try {
        await apiFetch(botApiPath(bot, '/policies/exclusions'), {
          method: 'PUT',
          body: JSON.stringify({ semanticId, targetGroupId, excluded: false }),
        });
        toast.success('已撤销单条排除');
        await userQuery.reload();
      } catch (err) {
        toast.error(`撤销排除失败: ${getErrorMessage(err)}`);
      }
    });
  }

  async function toggleGroupCollect(collectEnabled: boolean) {
    if (!groupOverview) return;
    const prevEnabled = groupOverview.collectEnabled;
    await runPendingAction(`groupCollect:${groupOverview.groupId}`, async () => {
      groupQuery.setData((prev) => (prev ? { ...prev, collectEnabled } : prev));
      try {
        await apiFetch(botApiPath(bot, '/policies/chat'), {
          method: 'PUT',
          body: JSON.stringify({ scope: 'group', chatId: groupOverview.groupId, collectEnabled }),
        });
        toast.success(collectEnabled ? '已启用群采集与召回' : '已关闭群采集与召回');
        await groupQuery.reload();
      } catch (err) {
        groupQuery.setData((prev) => (prev ? { ...prev, collectEnabled: prevEnabled } : prev));
        toast.error(`更新群采集策略失败: ${getErrorMessage(err)}`);
      }
    });
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<'user' | 'group'>
          ariaLabel="画像视角切换"
          value={mode}
          onChange={(nextMode) => onUrlParamsChange({ mode: nextMode })}
          options={[
            { value: 'user', label: '个体画像与授权', icon: <User className="h-3.5 w-3.5" /> },
            { value: 'group', label: '群共享上下文', icon: <Users className="h-3.5 w-3.5" /> },
          ]}
        />

        {mode === 'user' ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="选择已收录用户"
              value={subjects.some((u) => u.userId === selectedUserId) ? selectedUserId : ''}
              onChange={(e) => {
                if (e.target.value) selectUser(e.target.value);
              }}
              className="hairline-input px-3 py-1.5 text-xs"
            >
              {!subjects.some((u) => u.userId === selectedUserId) && (
                <option value="">手填 ID ({selectedUserId || '—'})</option>
              )}
              {subjects.map((u) => (
                <option key={u.userId} value={u.userId}>
                  {sanitizeDisplayText(u.displayName) || u.userId} ({u.userId}) · 有效 {u.semanticCount} 条
                </option>
              ))}
            </select>
            <form onSubmit={submitUserIdForm} className="flex items-center gap-1.5">
              <input
                aria-label="输入用户 ID"
                value={userIdInput}
                onChange={(e) => setUserIdInput(e.target.value)}
                placeholder="输入用户 ID 后回车..."
                className="hairline-input w-40 px-2.5 py-1.5 font-mono-num text-xs"
              />
              <Button type="submit" variant="secondary" size="sm" aria-label="定位用户画像">
                <Search className="h-3.5 w-3.5" /> 定位
              </Button>
            </form>
          </div>
        ) : (
          <select
            aria-label="选择群聊会话"
            value={selectedGroupId}
            disabled={groupChats.length === 0}
            onChange={(e) => onUrlParamsChange({ gid: e.target.value })}
            className="hairline-input px-3 py-1.5 text-xs"
          >
            {selectedGroupId && !groupChats.some((g) => g.chatId === selectedGroupId) && (
              <option value={selectedGroupId}>{selectedGroupId}</option>
            )}
            {groupChats.length === 0 ? (
              <option value="">暂无群聊会话</option>
            ) : (
              groupChats.map((g) => (
                <option key={g.chatId} value={g.chatId}>
                  {g.title ? `${g.title} (${g.chatId})` : g.chatId}
                </option>
              ))
            )}
          </select>
        )}
      </div>

      {mode === 'user' && !selectedUserId && (
        <EmptyState text="暂无个体画像记录，请在右上角输入用户 ID 进行定位。" />
      )}

      {mode === 'user' && selectedUserId && userQuery.isInitialLoading && (
        <EmptyState text="正在加载个体画像..." />
      )}

      {mode === 'user' && selectedUserId && userQuery.error && !userProfile && (
        <EmptyState
          tone="danger"
          title={`加载用户 ${selectedUserId} 失败：${userQuery.error}`}
          action={
            <Button variant="secondary" size="sm" onClick={() => void userQuery.reload()}>
              重试加载
            </Button>
          }
        />
      )}

      {mode === 'user' && userProfile && (
        <UserProfileView
          userProfile={userProfile}
          chats={chats}
          selectedUserId={selectedUserId}
          scopeFilter={scopeFilter}
          pendingActions={pendingActions}
          onScopeFilterChange={(scope) => onUrlParamsChange({ scope })}
          onOpenGroupContext={(groupId) => onUrlParamsChange({ mode: 'group', gid: groupId })}
          onOpenEvidence={onOpenEvidence}
          onToggleOptOut={(paused) => void toggleOptOut(paused)}
          onToggleDmSync={(groupId, enabled) => void toggleDmSync(groupId, enabled)}
          onAddGrant={(form) => void addGrant(form)}
          onDeleteGrant={(grantId) => void deleteGrant(grantId)}
          onRemoveExclusion={(semanticId, targetGroupId) => void removeExclusion(semanticId, targetGroupId)}
        />
      )}

      {mode === 'group' && !selectedGroupId && (
        <EmptyState text={contextLoaded ? '暂无群聊会话记录。' : '正在加载群聊会话...'} />
      )}

      {mode === 'group' && selectedGroupId && groupQuery.isInitialLoading && (
        <EmptyState text="正在加载群共享上下文..." />
      )}

      {mode === 'group' && selectedGroupId && groupQuery.error && !groupOverview && (
        <EmptyState
          tone="danger"
          title={`加载群共享上下文失败：${groupQuery.error}`}
          action={
            <Button variant="secondary" size="sm" onClick={() => void groupQuery.reload()}>
              重试加载
            </Button>
          }
        />
      )}

      {mode === 'group' && groupOverview && (
        <GroupContextView
          groupOverview={groupOverview}
          pendingActions={pendingActions}
          onToggleGroupCollect={(collectEnabled) => void toggleGroupCollect(collectEnabled)}
          onOpenEvidence={onOpenEvidence}
          onSelectMember={(userId) => selectUser(userId, `group:${groupOverview.groupId}`)}
        />
      )}
    </div>
  );
}
