import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type {
  ChatSummary,
  EpisodeItem,
  ForgetPreviewResult,
  MemoryTab,
  RawMessageItem,
  SemanticItem,
} from '../types.ts';
import type { UrlMemoriesState } from '../utils/urlState.ts';
import { useToast } from './Toast.tsx';
import { Button, EmptyState, SegmentedControl } from './ui/index.ts';
import { EpisodeList } from './memories/EpisodeList.tsx';
import { MemoryModals } from './memories/MemoryModals.tsx';
import { RawMessageList } from './memories/RawMessageList.tsx';
import { SemanticList } from './memories/SemanticList.tsx';
import { initialMemoriesModalState, memoriesModalReducer } from './memories/memoriesReducer.ts';

type MemoriesPayload =
  | { botKey: string; tab: 'episodes'; total: number; items: EpisodeItem[] }
  | { botKey: string; tab: 'semantics'; total: number; items: SemanticItem[] }
  | { botKey: string; tab: 'raw'; total: number; items: RawMessageItem[] };

function parseChatKey(key: string): { scope?: 'private' | 'group'; chatId: string } {
  if (!key) return { chatId: '' };
  if (key.startsWith('private:')) return { scope: 'private', chatId: key.slice('private:'.length) };
  if (key.startsWith('group:')) return { scope: 'group', chatId: key.slice('group:'.length) };
  return { chatId: key };
}

export function MemoriesPage({
  bot,
  chats,
  urlParams,
  onUrlParamsChange,
  memoryRevision = 0,
  onOpenEvidence,
}: {
  bot: { botId: string };
  chats: ChatSummary[];
  urlParams: UrlMemoriesState;
  onUrlParamsChange: (patch: Partial<UrlMemoriesState>, options?: { replace?: boolean }) => void;
  memoryRevision?: number;
  onOpenEvidence: (id: string) => void;
}) {
  const toast = useToast();
  const botKey = bot.botId;

  const {
    tab,
    chat: chatKey,
    status: statusFilter,
    q: submittedQ,
    sort: sortBy,
    edited: editedOnly,
    recalled: includeRecalled,
    offset,
  } = urlParams;

  const [q, setQ] = useState(submittedQ);
  const limit = 25;

  const [pendingIds, setPendingIds] = useState<Set<string>>(() => new Set());
  const [modalState, dispatchModal] = useReducer(memoriesModalReducer, initialMemoriesModalState);

  const prevBotKeyRef = useRef(botKey);
  useEffect(() => {
    if (prevBotKeyRef.current !== botKey) {
      prevBotKeyRef.current = botKey;
      setPendingIds(new Set());
      dispatchModal({ type: 'resetAll' });
    }
  }, [botKey]);

  useEffect(() => {
    setQ(submittedQ);
  }, [submittedQ]);

  const queryKey = JSON.stringify([
    botKey,
    tab,
    chatKey,
    submittedQ,
    sortBy,
    tab === 'semantics' ? statusFilter : '',
    tab !== 'raw' ? editedOnly : false,
    tab === 'raw' ? includeRecalled : true,
    offset,
  ]);

  const query = useApiQuery<MemoriesPayload>(
    queryKey,
    async (signal) => {
      const parsedChat = parseChatKey(chatKey);
      const qs = new URLSearchParams();
      if (parsedChat.chatId) qs.set('chatId', parsedChat.chatId);
      if (submittedQ) qs.set('q', submittedQ);
      qs.set('offset', String(offset));
      qs.set('limit', String(limit));

      if (tab === 'episodes') {
        if (parsedChat.scope) qs.set('scopeType', parsedChat.scope === 'private' ? 'dm' : 'group');
        if (editedOnly) qs.set('editedOnly', 'true');
        qs.set('sortBy', sortBy === 'created_at' ? 'created_at' : 'end_ts');
        const res = await apiFetch<{ total: number; items: EpisodeItem[] }>(botApiPath(bot, `/episodes?${qs.toString()}`), { signal });
        return { botKey, tab: 'episodes', ...res };
      }
      if (tab === 'semantics') {
        if (parsedChat.scope) qs.set('scope', parsedChat.scope);
        if (statusFilter) qs.set('status', statusFilter);
        if (editedOnly) qs.set('editedOnly', 'true');
        qs.set('sortBy', sortBy === 'created_at' ? 'created_at' : 'last_supported_at');
        const res = await apiFetch<{ total: number; items: SemanticItem[] }>(botApiPath(bot, `/semantics?${qs.toString()}`), { signal });
        return { botKey, tab: 'semantics', ...res };
      }
      if (parsedChat.scope) qs.set('scope', parsedChat.scope);
      if (includeRecalled) qs.set('includeRecalled', 'true');
      const res = await apiFetch<{ total: number; items: RawMessageItem[] }>(botApiPath(bot, `/raw?${qs.toString()}`), { signal });
      return { botKey, tab: 'raw', ...res };
    },
    {
      keepPreviousData: true,
      onError: (err) => {
        toast.error(`加载记忆列表失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const currentPayload = query.data && query.data.botKey === botKey && query.data.tab === tab ? query.data : null;
  const episodes = currentPayload?.tab === 'episodes' ? currentPayload : { total: 0, items: [] as EpisodeItem[] };
  const semantics = currentPayload?.tab === 'semantics' ? currentPayload : { total: 0, items: [] as SemanticItem[] };
  const raws = currentPayload?.tab === 'raw' ? currentPayload : { total: 0, items: [] as RawMessageItem[] };
  const loading = query.loading;
  const reloadRef = useRef(query.reload);
  reloadRef.current = query.reload;

  const prevRevisionRef = useRef(memoryRevision);
  useEffect(() => {
    if (prevRevisionRef.current !== memoryRevision) {
      prevRevisionRef.current = memoryRevision;
      void reloadRef.current();
    }
  }, [memoryRevision]);

  const markPending = useCallback((id: string, active: boolean) => {
    setPendingIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  function submitSearch() {
    const trimmed = q.trim();
    if (trimmed === submittedQ && offset === 0) {
      void query.reload();
      return;
    }
    onUrlParamsChange({ q: trimmed, offset: 0 });
  }

  async function saveEpisodeEdit() {
    if (!modalState.editingEp || modalState.saving) return;
    const shouldReextract = modalState.epForm.salienceScore >= 3 && modalState.epForm.reextract;
    dispatchModal({ type: 'startRequest' });
    try {
      await apiFetch(botApiPath(bot, `/episodes/${encodeURIComponent(modalState.editingEp.id)}`), {
        method: 'PATCH',
        body: JSON.stringify({
          topic: modalState.epForm.topic,
          summary: modalState.epForm.summary,
          outcome: modalState.epForm.outcome,
          salienceScore: modalState.epForm.salienceScore,
          reextractSemantic: shouldReextract,
        }),
      });
      dispatchModal({ type: 'closeModal' });
      toast.success(
        shouldReextract
          ? '情景记忆已订正并同步索引，已重新入队下游语义提炼（仍尊重已锁定语义）。'
          : '情景记忆已订正并同步重建 FTS5 与向量索引。',
      );
      await query.reload();
    } catch (err) {
      dispatchModal({ type: 'requestError', error: getErrorMessage(err, '保存情景订正失败') });
    }
  }

  async function triggerReextract(episodeId: string) {
    const pendingKey = `reextract:${episodeId}`;
    if (pendingIds.has(pendingKey)) return;
    markPending(pendingKey, true);
    try {
      await apiFetch(botApiPath(bot, `/episodes/${encodeURIComponent(episodeId)}/reextract`), {
        method: 'POST',
        body: '{}',
      });
      toast.success('已标记该情景记忆重新参与下游语义提炼。');
      await query.reload();
    } catch (err) {
      toast.error(getErrorMessage(err, '触发下游语义重提炼失败'));
    } finally {
      markPending(pendingKey, false);
    }
  }

  async function saveSemanticEdit() {
    if (!modalState.editingSem || modalState.saving) return;
    dispatchModal({ type: 'startRequest' });
    try {
      await apiFetch(botApiPath(bot, `/semantics/${encodeURIComponent(modalState.editingSem.id)}`), {
        method: 'PATCH',
        body: JSON.stringify({ content: modalState.semEditText }),
      });
      dispatchModal({ type: 'closeModal' });
      toast.success('语义记忆已更新并写入用户编辑锁定（edited_at）。');
      await query.reload();
    } catch (err) {
      dispatchModal({ type: 'requestError', error: getErrorMessage(err, '保存语义记忆失败') });
    }
  }

  async function resolveTentative(id: string, decision: 'confirm' | 'expire') {
    const pendingKey = `resolve:${id}`;
    if (pendingIds.has(pendingKey)) return;
    markPending(pendingKey, true);
    try {
      await apiFetch(botApiPath(bot, `/semantics/${encodeURIComponent(id)}/resolve`), {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      toast.success(decision === 'confirm' ? '已将该观察期记忆人工转正为已生效。' : '已将该条目标记为过期停用。');
      await query.reload();
    } catch (err) {
      toast.error(getErrorMessage(err, '裁决观察期记忆失败'));
    } finally {
      markPending(pendingKey, false);
    }
  }

  async function handleCreateManual() {
    if (modalState.saving) return;
    dispatchModal({ type: 'startRequest' });
    try {
      await apiFetch(botApiPath(bot, '/semantics'), {
        method: 'POST',
        body: JSON.stringify(modalState.createForm),
      });
      dispatchModal({ type: 'createSemSucceeded' });
      toast.success('已手工新增语义记忆并写入锁定保护。');
      await query.reload();
    } catch (err) {
      dispatchModal({ type: 'requestError', error: getErrorMessage(err, '手工新增语义失败') });
    }
  }

  async function handlePreviewForget() {
    if (modalState.saving) return;
    dispatchModal({ type: 'startRequest' });
    try {
      const { scope, chatId, targetUserId, keyword } = modalState.forgetForm;
      const res = await apiFetch<ForgetPreviewResult>(botApiPath(bot, '/forget/preview'), {
        method: 'POST',
        body: JSON.stringify({
          scope,
          chatId,
          targetUserId: targetUserId.trim() || null,
          keyword,
        }),
      });
      dispatchModal({ type: 'setForgetPreview', preview: res });
    } catch (err) {
      dispatchModal({ type: 'requestError', error: getErrorMessage(err, '预演遗忘影响范围失败') });
    }
  }

  async function handleExecuteForget() {
    if (modalState.saving) return;
    dispatchModal({ type: 'startRequest' });
    try {
      const { scope, chatId, targetUserId, keyword } = modalState.forgetForm;
      await apiFetch(botApiPath(bot, '/forget'), {
        method: 'POST',
        body: JSON.stringify({
          scope,
          chatId,
          targetUserId: targetUserId.trim() || null,
          keyword,
        }),
      });
      dispatchModal({ type: 'closeModal' });
      dispatchModal({ type: 'setForgetPreview', preview: null });
      toast.success('遗忘级联执行完毕，相关情景、语义与图谱关系已失效并写入墓碑。');
      await query.reload();
    } catch (err) {
      dispatchModal({ type: 'requestError', error: getErrorMessage(err, '执行遗忘级联失败') });
    }
  }

  const total = tab === 'episodes' ? episodes.total : tab === 'semantics' ? semantics.total : raws.total;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<MemoryTab>
          ariaLabel="记忆视图切换"
          value={tab}
          onChange={(nextTab) => onUrlParamsChange({ tab: nextTab, offset: 0 })}
          options={[
            { value: 'episodes', label: '情景记忆', title: '情景记忆（支持人工编辑订正）' },
            { value: 'semantics', label: '语义记忆', title: '语义记忆（含已生效与观察期）' },
            { value: 'raw', label: '原始冷存', title: '原始冷存时间轴（只读，含撤回墓碑）' },
          ]}
        />

        <div className="flex items-center gap-2">
          {tab === 'semantics' && (
            <Button variant="primary" size="sm" onClick={() => dispatchModal({ type: 'openCreateSem' })}>
              <Plus className="h-3.5 w-3.5" /> 手工新增语义
            </Button>
          )}
          <Button variant="danger" size="sm" onClick={() => dispatchModal({ type: 'openForget' })}>
            <Trash2 className="h-3.5 w-3.5" /> 遗忘级联清理
          </Button>
        </div>
      </div>

      <div className="panel-card flex flex-wrap items-center gap-2.5 p-3">
        <select
          aria-label="按会话筛选"
          value={chatKey}
          onChange={(e) => onUrlParamsChange({ chat: e.target.value, offset: 0 })}
          className="hairline-input px-2.5 py-1.5 text-xs"
        >
          <option value="">全部会话（私聊 + 群聊）</option>
          {chatKey && !chats.some((c) => `${c.scope}:${c.chatId}` === chatKey) && (
            <option value={chatKey}>{chatKey}</option>
          )}
          {chats.map((c) => (
            <option key={`${c.scope}:${c.chatId}`} value={`${c.scope}:${c.chatId}`}>
              {c.scope === 'group' ? '[群] ' : '[私] '}
              {c.title ? `${c.title} (${c.chatId})` : c.chatId}
            </option>
          ))}
        </select>

        {tab === 'semantics' && (
          <select
            aria-label="按语义状态筛选"
            value={statusFilter}
            onChange={(e) => onUrlParamsChange({ status: e.target.value, offset: 0 })}
            className="hairline-input px-2.5 py-1.5 text-xs"
          >
            <option value="">全部状态</option>
            <option value="confirmed">已生效 (confirmed)</option>
            <option value="tentative">观察期 (tentative)</option>
            <option value="superseded">已替代 (superseded)</option>
            <option value="expired">已过期 (expired)</option>
          </select>
        )}

        {tab !== 'raw' && (
          <>
            <select
              aria-label="排序方式"
              value={sortBy}
              onChange={(e) => onUrlParamsChange({ sort: e.target.value as 'time' | 'created_at', offset: 0 })}
              className="hairline-input px-2.5 py-1.5 text-xs"
            >
              <option value="time">{tab === 'episodes' ? '按事件结束时间' : '按最近支持时间'}</option>
              <option value="created_at">按入库时间</option>
            </select>
            <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={editedOnly}
                onChange={(e) => onUrlParamsChange({ edited: e.target.checked, offset: 0 })}
              />
              仅看人工编辑/订正
            </label>
          </>
        )}

        {tab === 'raw' && (
          <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={includeRecalled}
              onChange={(e) => onUrlParamsChange({ recalled: e.target.checked, offset: 0 })}
            />
            显示撤回墓碑
          </label>
        )}

        <div className="flex w-full items-center gap-1.5 sm:ml-auto sm:w-auto">
          {loading && currentPayload && (
            <span className="shrink-0 text-[11px] text-[var(--text-muted)]">同步中...</span>
          )}
          <input
            aria-label="关键词筛选"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                submitSearch();
              }
            }}
            placeholder="关键词筛选…"
            className="hairline-input min-w-0 flex-1 px-2.5 py-1.5 text-xs placeholder:font-sans sm:w-48 sm:flex-none"
          />
          <Button variant="secondary" size="icon" aria-label="搜索记忆" onClick={submitSearch}>
            <Search className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {!currentPayload && loading ? (
        <EmptyState text="加载中..." />
      ) : !currentPayload && query.error ? (
        <EmptyState
          tone="danger"
          title={`加载失败：${query.error}`}
          action={
            <Button variant="secondary" size="sm" onClick={() => void query.reload()}>
              重试加载
            </Button>
          }
        />
      ) : tab === 'episodes' ? (
        <EpisodeList
          items={episodes.items}
          loading={loading}
          pendingIds={pendingIds}
          onOpenEvidence={onOpenEvidence}
          onEdit={(episode) => dispatchModal({ type: 'openEditEp', episode })}
          onReextract={(episodeId) => void triggerReextract(episodeId)}
        />
      ) : tab === 'semantics' ? (
        <SemanticList
          items={semantics.items}
          loading={loading}
          pendingIds={pendingIds}
          onOpenEvidence={onOpenEvidence}
          onEdit={(semantic) => dispatchModal({ type: 'openEditSem', semantic })}
          onResolve={(id, decision) => void resolveTentative(id, decision)}
        />
      ) : (
        <RawMessageList items={raws.items} loading={loading} />
      )}

      {total > limit && (
        <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
          <span className="font-mono-num">
            共 {total} 条 · 第 {Math.floor(offset / limit) + 1} / {Math.ceil(total / limit)} 页
          </span>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={offset === 0}
              onClick={() => onUrlParamsChange({ offset: Math.max(0, offset - limit) })}
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={offset + limit >= total}
              onClick={() => onUrlParamsChange({ offset: offset + limit })}
            >
              下一页
            </Button>
          </div>
        </div>
      )}

      <MemoryModals
        state={modalState}
        dispatch={dispatchModal}
        onSaveEpisode={() => void saveEpisodeEdit()}
        onSaveSemantic={() => void saveSemanticEdit()}
        onCreateSemantic={() => void handleCreateManual()}
        onPreviewForget={() => void handlePreviewForget()}
        onExecuteForget={() => void handleExecuteForget()}
      />
    </div>
  );
}
