import { useEffect, useId, useRef, useState } from 'react';
import {
  X,
  Layers,
  MessageSquareText,
  GitCommitHorizontal,
  Lock,
  Clock,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  ArrowLeft,
  Pencil,
} from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type { ContextMessageItem, EpisodeItem, EvidenceInspection } from '../types.ts';
import { categoryLabel, facetLabel, formatTime, outcomeLabel, sanitizeDisplayText, scopeLabel, statusLabel, statusTone } from '../utils/format.ts';
import { Badge } from './Badge.tsx';
import { useToast } from './Toast.tsx';
import { Button, EmptyState, Field, trapFocusInContainer, useOverlayLayer } from './ui/index.ts';

function shortLabel(text: string, max = 18): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

export function EvidenceDrawer({
  bot,
  historyStack,
  onClose,
  onSelectTarget,
  onBack,
  onJumpToStack,
  onMemoryMutated,
}: {
  bot: { botId: string } | null;
  historyStack: string[];
  onClose: () => void;
  onSelectTarget: (id: string) => void;
  onBack: () => void;
  onJumpToStack: (index: number) => void;
  onMemoryMutated?: () => void;
}) {
  const toast = useToast();
  const targetId = historyStack[historyStack.length - 1] ?? null;
  const queryKey = bot && targetId ? `${bot.botId}:${targetId}` : null;
  const { data, loading, error, reload } = useApiQuery<EvidenceInspection>(
    queryKey,
    (signal) =>
      apiFetch<EvidenceInspection>(botApiPath(bot!, `/evidence/${encodeURIComponent(targetId!)}`), { signal }),
    { keepPreviousData: false },
  );

  const labelMapRef = useRef<Map<string, string>>(new Map());
  const [, setLabelVersion] = useState(0);
  const drawerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  const [editing, setEditing] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [semDraft, setSemDraft] = useState('');
  const [epDraft, setEpDraft] = useState<{
    topic: string;
    summary: string;
    outcome: EpisodeItem['outcome'];
    salienceScore: number;
    reextract: boolean;
  }>({
    topic: '',
    summary: '',
    outcome: 'resolved',
    salienceScore: 3,
    reextract: false,
  });

  useEffect(() => {
    setEditing(false);
    setEditError(null);
    setSavingEdit(false);
  }, [targetId, bot?.botId]);

  useEffect(() => {
    if (!data || !targetId) return;
    const label =
      data.kind === 'episode'
        ? `情景：${shortLabel(data.episode.topic, 16)}`
        : `语义：${shortLabel(data.semantic.content, 16)}`;
    if (labelMapRef.current.get(targetId) !== label) {
      labelMapRef.current.set(targetId, label);
      setLabelVersion((v) => v + 1);
    }
  }, [data, targetId]);

  useOverlayLayer(
    Boolean(targetId),
    () => {
      if (editing) {
        setEditing(false);
        setEditError(null);
        return;
      }
      onClose();
    },
    drawerRef,
  );

  if (!targetId) return null;

  function startEditSemantic() {
    if (data?.kind !== 'semantic') return;
    setSemDraft(data.semantic.content);
    setEditError(null);
    setEditing(true);
  }

  function startEditEpisode() {
    if (data?.kind !== 'episode') return;
    setEpDraft({
      topic: data.episode.topic,
      summary: data.episode.summary,
      outcome: data.episode.outcome,
      salienceScore: data.episode.salienceScore,
      reextract: false,
    });
    setEditError(null);
    setEditing(true);
  }

  async function submitSemanticEdit() {
    if (!bot || data?.kind !== 'semantic' || savingEdit) return;
    const trimmed = semDraft.trim();
    if (!trimmed) {
      setEditError('语义记忆内容不能为空');
      return;
    }
    setSavingEdit(true);
    setEditError(null);
    try {
      await apiFetch(botApiPath(bot, `/semantics/${encodeURIComponent(data.semantic.id)}`), {
        method: 'PATCH',
        body: JSON.stringify({ content: trimmed }),
      });
      setEditing(false);
      toast.success('语义记忆已更新并写入用户编辑锁定（edited_at）。');
      await reload();
      onMemoryMutated?.();
    } catch (err) {
      setEditError(getErrorMessage(err, '保存语义记忆失败'));
    } finally {
      setSavingEdit(false);
    }
  }

  async function submitEpisodeEdit() {
    if (!bot || data?.kind !== 'episode' || savingEdit) return;
    if (!epDraft.topic.trim() || !epDraft.summary.trim()) {
      setEditError('话题标题和情景摘要不能为空');
      return;
    }
    const clampedSalience = Math.min(5, Math.max(1, Math.round(epDraft.salienceScore || 1)));
    setSavingEdit(true);
    setEditError(null);
    const shouldReextract = clampedSalience >= 3 && epDraft.reextract;
    try {
      await apiFetch(botApiPath(bot, `/episodes/${encodeURIComponent(data.episode.id)}`), {
        method: 'PATCH',
        body: JSON.stringify({
          topic: epDraft.topic.trim(),
          summary: epDraft.summary.trim(),
          outcome: epDraft.outcome,
          salienceScore: clampedSalience,
          reextractSemantic: shouldReextract,
        }),
      });
      setEditing(false);
      toast.success(
        shouldReextract
          ? '情景记忆已订正并同步索引，已重新入队下游语义提炼（仍尊重已锁定语义）。'
          : '情景记忆已订正并同步重建 FTS5 与向量索引。',
      );
      await reload();
      onMemoryMutated?.();
    } catch (err) {
      setEditError(getErrorMessage(err, '保存情景订正失败'));
    } finally {
      setSavingEdit(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <aside
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(e) => trapFocusInContainer(e, drawerRef.current)}
        className="flex h-full w-full max-w-xl flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-[var(--shadow-elevated)] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            {historyStack.length > 1 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={onBack}
                title="返回上一层证据"
                aria-label="返回上一层证据"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>返回</span>
              </Button>
            )}
            <div className="min-w-0">
              <div id={titleId} className="flex items-center gap-2 text-sm font-semibold">
                <Layers className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                <span>两层证据溯源抽屉</span>
              </div>
              <div className="mt-0.5 truncate font-mono-num text-[11px] text-[var(--text-muted)]">{targetId}</div>
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="关闭证据抽屉"
          >
            <X className="h-4 w-4" />
          </Button>
        </header>

        {historyStack.length > 1 && (
          <nav
            aria-label="证据溯源路径"
            className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 px-5 py-2 text-[11px]"
          >
            {historyStack.map((id, idx) => {
              const isCurrent = idx === historyStack.length - 1;
              const label = labelMapRef.current.get(id) ?? shortLabel(id, 14);
              return (
                <span key={`${id}-${idx}`} className="inline-flex items-center gap-1">
                  {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />}
                  {isCurrent ? (
                    <span className="max-w-[190px] truncate rounded bg-[var(--accent-primary-soft)] px-1.5 py-0.5 font-medium text-[var(--accent-primary)]">
                      {label}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onJumpToStack(idx)}
                      title={`跳回：${id}`}
                      className="max-w-[170px] truncate rounded px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)]"
                    >
                      {label}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>
        )}

        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          {loading && <div className="py-12 text-center text-xs text-[var(--text-muted)]">正在加载证据链路...</div>}
          {error && (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--accent-danger-soft)] p-3 text-xs text-[var(--accent-danger)]">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void reload()}
                className="shrink-0 rounded border border-[var(--accent-danger)]/40 px-2 py-0.5 font-medium hover:bg-[var(--accent-danger)]/15"
              >
                重试
              </button>
            </div>
          )}

          {!loading && data?.kind === 'semantic' && (
            <>
              <section className="panel-elevated p-4">
                <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="primary">{categoryLabel(data.semantic.category, data.semantic.subCategory)}</Badge>
                    {data.semantic.facet && <Badge tone="signal">{facetLabel(data.semantic.facet)}</Badge>}
                    <Badge tone={statusTone(data.semantic.status)}>
                      {statusLabel(data.semantic.status)}
                    </Badge>
                    <Badge tone="neutral">{scopeLabel(data.semantic.scopeType)}</Badge>
                    {data.semantic.editedAt && (
                      <Badge tone="episodic">
                        <Lock className="h-3 w-3" /> 人工已锁定
                      </Badge>
                    )}
                  </div>
                  {!editing && (
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={startEditSemantic}
                      className="text-[var(--accent-primary)]"
                    >
                      <Pencil className="h-3 w-3" /> 编辑订正
                    </Button>
                  )}
                </div>

                {editing ? (
                  <div className="space-y-2.5 text-xs">
                    <Field label="语义记忆内容">
                      {(id) => (
                        <textarea
                          id={id}
                          rows={4}
                          value={semDraft}
                          onChange={(e) => setSemDraft(e.target.value)}
                          placeholder="输入订正后的语义记忆内容..."
                          className="hairline-input w-full px-3 py-2 text-sm"
                        />
                      )}
                    </Field>
                    {editError && (
                      <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-[var(--accent-danger)]">
                        {editError}
                      </div>
                    )}
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingEdit}
                        onClick={() => {
                          setEditing(false);
                          setEditError(null);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        loading={savingEdit}
                        onClick={() => void submitSemanticEdit()}
                      >
                        {savingEdit ? '保存中...' : '保存并锁定'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="leading-relaxed text-[var(--text-primary)]">{data.semantic.content}</p>
                )}

                <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-3 text-[11px] text-[var(--text-muted)]">
                  <div>最近支持时间：<span className="font-mono-num text-[var(--text-secondary)]">{formatTime(data.semantic.lastSupportedAt)}</span></div>
                  <div>入库时间：<span className="font-mono-num text-[var(--text-secondary)]">{formatTime(data.semantic.createdAt)}</span></div>
                  <div>印证次数：<span className="font-mono-num text-[var(--text-secondary)]">{data.semantic.evidenceCount}</span></div>
                  <div>召回次数：<span className="font-mono-num text-[var(--text-secondary)]">{data.semantic.recallCount}</span></div>
                </div>
              </section>

              {(data.versionChain.predecessors.length > 0 || data.versionChain.successors.length > 0) && (
                <section className="space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <GitCommitHorizontal className="h-3.5 w-3.5" />
                    版本替代链路
                  </div>
                  <div className="space-y-1.5">
                    {data.versionChain.predecessors.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectTarget(item.id)}
                        className="panel-elevated block w-full p-2.5 text-left text-xs hover:border-[var(--border-strong)]"
                      >
                        <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                          <span>前驱版本 · {statusLabel(item.status)}</span>
                          <span className="font-mono-num">{formatTime(item.lastSupportedAt)}</span>
                        </div>
                        <div className="text-[var(--text-secondary)]">{item.content}</div>
                      </button>
                    ))}
                    {data.versionChain.successors.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelectTarget(item.id)}
                        className="panel-elevated block w-full p-2.5 text-left text-xs hover:border-[var(--border-strong)]"
                      >
                        <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--accent-primary)]">
                          <span>后续替代版本 · {statusLabel(item.status)}</span>
                          <span className="font-mono-num">{formatTime(item.lastSupportedAt)}</span>
                        </div>
                        <div className="text-[var(--text-primary)]">{item.content}</div>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              <section className="space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold text-[var(--text-secondary)]">
                  <span className="flex items-center gap-1.5">
                    <Clock className="h-3.5 w-3.5 text-[var(--accent-episodic)]" />
                    第 1 层证据：上游情景记忆（{data.supportingEpisodes.length}）
                  </span>
                </div>
                {data.supportingEpisodes.length === 0 ? (
                  <EmptyState
                    variant="elevated"
                    text="无上游情景记忆（可能为手工录入或关联情景已被遗忘）"
                  />
                ) : (
                  <div className="space-y-2">
                    {data.supportingEpisodes.map((ep) => (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() => onSelectTarget(ep.id)}
                        className="panel-elevated block w-full p-3 text-left transition hover:border-[var(--accent-episodic)]"
                      >
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--text-primary)]">{ep.topic}</span>
                          <Badge tone="episodic">显著性 {ep.salienceScore}</Badge>
                        </div>
                        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{ep.summary}</p>
                        <div className="mt-1.5 font-mono-num text-[11px] text-[var(--text-muted)]">
                          {ep.eventDateStart} · {outcomeLabel(ep.outcome)}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <RawListSection rawMessages={data.rawMessages} title="第 2 层证据：原始冷存对话" />
            </>
          )}

          {!loading && data?.kind === 'episode' && (
            <>
              <section className="panel-elevated p-4">
                <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone="episodic">情景记忆</Badge>
                    <Badge tone="neutral">{scopeLabel(data.episode.scopeType)} · {data.episode.chatId}</Badge>
                    <Badge tone="neutral">{outcomeLabel(data.episode.outcome)}</Badge>
                    <Badge tone="neutral">显著性 {data.episode.salienceScore}/5</Badge>
                    {data.episode.editedAt && (
                      <Badge tone="success">
                        <Lock className="h-3 w-3" /> 人工已订正
                      </Badge>
                    )}
                  </div>
                  {!editing && (
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={startEditEpisode}
                      className="text-[var(--accent-primary)]"
                    >
                      <Pencil className="h-3 w-3" /> 订正
                    </Button>
                  )}
                </div>

                {editing ? (
                  <div className="space-y-3 text-xs">
                    <Field label="话题标题 (topic)">
                      {(id) => (
                        <input
                          id={id}
                          value={epDraft.topic}
                          onChange={(e) => setEpDraft((p) => ({ ...p, topic: e.target.value }))}
                          className="hairline-input w-full px-3 py-1.5 text-sm"
                        />
                      )}
                    </Field>
                    <Field label="情景摘要 (summary)">
                      {(id) => (
                        <textarea
                          id={id}
                          rows={4}
                          value={epDraft.summary}
                          onChange={(e) => setEpDraft((p) => ({ ...p, summary: e.target.value }))}
                          className="hairline-input w-full px-3 py-2 text-sm"
                        />
                      )}
                    </Field>
                    <div className="grid grid-cols-2 gap-2.5">
                      <Field label="事件状态 (outcome)">
                        {(id) => (
                          <select
                            id={id}
                            value={epDraft.outcome}
                            onChange={(e) => setEpDraft((p) => ({ ...p, outcome: e.target.value as EpisodeItem['outcome'] }))}
                            className="hairline-input w-full px-2.5 py-1.5"
                          >
                            <option value="resolved">已解决 (resolved)</option>
                            <option value="ongoing">进行中 (ongoing)</option>
                            <option value="open_question">待定问题 (open_question)</option>
                            <option value="casual">日常闲聊 (casual)</option>
                          </select>
                        )}
                      </Field>
                      <Field label="显著性评分 (1..5)">
                        {(id) => (
                          <input
                            id={id}
                            type="number"
                            min={1}
                            max={5}
                            value={epDraft.salienceScore}
                            onChange={(e) => setEpDraft((p) => ({ ...p, salienceScore: Number(e.target.value) }))}
                            className="hairline-input w-full px-2.5 py-1.5 font-mono-num"
                          />
                        )}
                      </Field>
                    </div>
                    <label className="flex items-center gap-2 rounded-lg bg-[var(--bg-surface)] p-2 text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        disabled={epDraft.salienceScore < 3}
                        checked={epDraft.salienceScore >= 3 && epDraft.reextract}
                        onChange={(e) => setEpDraft((p) => ({ ...p, reextract: e.target.checked }))}
                      />
                      {epDraft.salienceScore >= 3
                        ? '保存后同时标记为「待重提炼下游语义」（不自动覆写已锁定语义）'
                        : '仅显著性 ≥ 3 的情景会入队下游语义提炼（低显著性将在周期全局反思中处理）'}
                    </label>
                    {editError && (
                      <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-[var(--accent-danger)]">
                        {editError}
                      </div>
                    )}
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingEdit}
                        onClick={() => {
                          setEditing(false);
                          setEditError(null);
                        }}
                      >
                        取消
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        loading={savingEdit}
                        onClick={() => void submitEpisodeEdit()}
                      >
                        {savingEdit ? '保存中...' : '保存订正'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="mb-1 text-base font-semibold">{data.episode.topic}</div>
                    <p className="leading-relaxed text-[var(--text-secondary)]">{data.episode.summary}</p>
                  </>
                )}

                <div className="mt-3 flex flex-wrap gap-4 border-t border-[var(--border-subtle)] pt-3 text-[11px] text-[var(--text-muted)]">
                  <span>
                    事件窗口：
                    <span className="font-mono-num text-[var(--text-secondary)]">
                      {data.episode.eventDateStart === data.episode.eventDateEnd
                        ? data.episode.eventDateStart
                        : `${data.episode.eventDateStart} ~ ${data.episode.eventDateEnd}`}
                    </span>
                  </span>
                  <span>入库时间：<span className="font-mono-num text-[var(--text-secondary)]">{formatTime(data.episode.createdAt)}</span></span>
                </div>
              </section>

              {data.derivedSemantics.length > 0 && (
                <section className="space-y-2">
                  <div className="text-xs font-semibold text-[var(--text-secondary)]">
                    由此情景提炼出的下游语义记忆（{data.derivedSemantics.length}）
                  </div>
                  <div className="space-y-1.5">
                    {data.derivedSemantics.map((sem) => (
                      <button
                        key={sem.id}
                        type="button"
                        onClick={() => onSelectTarget(sem.id)}
                        className="panel-elevated block w-full p-2.5 text-left text-xs hover:border-[var(--accent-primary)]"
                      >
                        <div className="mb-1 flex items-center gap-1.5">
                          <Badge tone="primary">{categoryLabel(sem.category, sem.subCategory)}</Badge>
                          {sem.facet && <Badge tone="signal">{facetLabel(sem.facet)}</Badge>}
                          <Badge tone={statusTone(sem.status)}>{statusLabel(sem.status)}</Badge>
                        </div>
                        <div className="text-[var(--text-primary)]">{sem.content}</div>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              <RawListSection rawMessages={data.rawMessages} title="第 1 层证据：原始冷存对话" />

              {data.contextMessages && data.contextMessages.length > 0 && (
                <ContextMessagesSection
                  contextMessages={data.contextMessages}
                  onSelectTarget={onSelectTarget}
                />
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

function RawListSection({ rawMessages, title }: { rawMessages: EvidenceInspection['rawMessages']; title: string }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
        <MessageSquareText className="h-3.5 w-3.5" />
        {title}（{rawMessages.length}）
      </div>
      {rawMessages.length === 0 ? (
        <div className="panel-elevated p-3 text-xs text-[var(--text-muted)]">
          暂无可用原始消息（可能已超出原文滚动保留周期）
        </div>
      ) : (
        <div className="space-y-1.5">
          {rawMessages.map((msg) => (
            <div key={msg.messageId} className="panel-elevated px-3 py-2 text-xs">
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-1.5">
                  <span className={msg.isSelf ? 'font-semibold text-[var(--accent-primary)]' : 'font-semibold text-[var(--text-primary)]'}>
                    {sanitizeDisplayText(msg.displayName) || msg.userId}
                  </span>
                  <span className="font-mono-num text-[var(--text-muted)]">({msg.userId})</span>
                  {msg.recalled && (
                    <Badge tone="danger">
                      <RotateCcw className="h-2.5 w-2.5" /> 已撤回墓碑
                    </Badge>
                  )}
                </div>
                <span className="font-mono-num text-[var(--text-muted)]">{formatTime(msg.timestamp)}</span>
              </div>
              <div className={msg.recalled ? 'italic text-[var(--text-muted)]' : 'whitespace-pre-wrap break-words text-[var(--text-secondary)]'}>
                {msg.recalled ? '[原消息已在平台侧撤回，原文已清空]' : msg.content}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ContextMessagesSection({
  contextMessages,
  onSelectTarget,
}: {
  contextMessages: readonly ContextMessageItem[];
  onSelectTarget: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <section className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
      >
        <span className="flex items-center gap-1.5">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          提炼窗口前序上下文（非本条直属证据，{contextMessages.length}）
        </span>
        <span className="text-[11px] font-normal text-[var(--text-muted)]">
          {expanded ? '收起' : '展开核对'}
        </span>
      </button>
      {expanded && (
        <div className="space-y-2">
          <div className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
            这些是本批提炼时一并传入的只读重叠上下文（ctx），用于理解回复指代与衔接，本身通常已归属更早的情景记忆；若模型将前情内容混入了本条摘要，可在上方或列表中点击「订正」。
          </div>
          <div className="space-y-1.5 opacity-90">
            {contextMessages.map((msg) => (
              <div key={msg.messageId} className="panel-elevated border-dashed px-3 py-2 text-xs">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={msg.isSelf ? 'font-semibold text-[var(--accent-primary)]' : 'font-semibold text-[var(--text-primary)]'}>
                      {sanitizeDisplayText(msg.displayName) || msg.userId}
                    </span>
                    <span className="font-mono-num text-[var(--text-muted)]">({msg.userId})</span>
                    {msg.linkedEpisode && (
                      <button
                        type="button"
                        onClick={() => onSelectTarget(msg.linkedEpisode!.id)}
                        className="rounded bg-[var(--bg-muted)] px-1.5 py-0.5 text-[11px] text-[var(--accent-episodic)] hover:underline"
                        title={`跳转查看前序情景：${msg.linkedEpisode.topic}`}
                      >
                        归属前序情景：{msg.linkedEpisode.topic}
                      </button>
                    )}
                  </div>
                  <span className="font-mono-num text-[var(--text-muted)]">{formatTime(msg.timestamp)}</span>
                </div>
                <div className="whitespace-pre-wrap break-words text-[var(--text-secondary)]">{msg.content}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
