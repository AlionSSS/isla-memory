import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FlaskConical, Play, ShieldAlert, Sparkles, Eye } from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import type { ChatSummary, DiagnosticRecallResponse } from '../types.ts';
import { categoryLabel, formatNumber, scopeLabel } from '../utils/format.ts';
import { Badge } from './Badge.tsx';
import { useToast } from './Toast.tsx';
import { Button, EmptyState, Field } from './ui/index.ts';

const FILTER_REASON_LABEL: Record<string, string> = {
  tentative_observation: '处于观察期（等待跨天二次印证）',
  expired_transient: '临时状态已过期',
  cross_scope_ungranted: '未获跨场景授权',
  excluded: '已加入单条排除清单',
  chat_paused: '主体或会话已暂停采集',
};

export function RecallPage({
  bot,
  chats,
  onOpenEvidence,
}: {
  bot: { botId: string };
  chats: ChatSummary[];
  onOpenEvidence: (id: string) => void;
}) {
  const toast = useToast();
  const botKey = bot.botId;
  const [messageType, setMessageType] = useState<'private' | 'group'>(chats[0]?.scope ?? 'group');
  const [chatId, setChatId] = useState(chats[0]?.chatId ?? '');
  const [requesterId, setRequesterId] = useState('');
  const [query, setQuery] = useState('');
  const [retrievalMode, setRetrievalMode] = useState<'hybrid' | 'fts'>('hybrid');
  const [includeEpisodic, setIncludeEpisodic] = useState(true);
  const [includeSemantic, setIncludeSemantic] = useState(true);
  const [limit, setLimit] = useState(8);
  const [inspectFiltered, setInspectFiltered] = useState(true);

  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DiagnosticRecallResponse | null>(null);

  const userTouchedChatRef = useRef(false);
  const prevBotKeyRef = useRef(botKey);

  useEffect(() => {
    if (prevBotKeyRef.current !== botKey) {
      prevBotKeyRef.current = botKey;
      userTouchedChatRef.current = false;
      setMessageType(chats[0]?.scope ?? 'group');
      setChatId(chats[0]?.chatId ?? '');
      setRequesterId('');
      setResult(null);
      setError(null);
    }
  }, [botKey, chats]);

  useEffect(() => {
    if (!userTouchedChatRef.current && !chatId && chats[0]) {
      setMessageType(chats[0].scope);
      setChatId(chats[0].chatId);
    }
  }, [chats, chatId]);

  async function handleRun(e: FormEvent) {
    e.preventDefault();
    if (!query.trim() || !chatId.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const memoryTypes: Array<'episodic' | 'semantic'> = [
        ...(includeEpisodic ? (['episodic'] as const) : []),
        ...(includeSemantic ? (['semantic'] as const) : []),
      ];
      const data = await apiFetch<DiagnosticRecallResponse>(botApiPath(bot, '/recall/diagnostic'), {
        method: 'POST',
        body: JSON.stringify({
          messageType,
          chatId: chatId.trim(),
          requesterId: requesterId.trim() || chatId.trim(),
          query: query.trim(),
          retrievalMode,
          memoryTypes: memoryTypes.length > 0 ? memoryTypes : ['episodic', 'semantic'],
          limit,
          inspectFiltered,
        }),
      });
      setResult(data);
    } catch (err) {
      const msg = getErrorMessage(err, '模拟召回失败');
      setError(msg);
      toast.error(msg);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
      <form onSubmit={handleRun} className="panel-card min-w-0 space-y-4 p-5 text-xs xl:col-span-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <FlaskConical className="h-4 w-4 text-[var(--accent-primary)]" />
            场景模拟参数
          </div>
          <Badge tone="success">零副作用</Badge>
        </div>
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
          完全遵循线上记忆作用域、群聊穿透、跨场景授权与观察期门控，且不会递增 <code className="font-mono-num">recall_count</code>。
        </p>

        <div className="grid grid-cols-2 gap-2.5">
          <Field label="目标场景">
            {(id) => (
              <select
                id={id}
                value={messageType}
                onChange={(e) => setMessageType(e.target.value as 'private' | 'group')}
                className="hairline-input w-full px-2.5 py-2"
              >
                <option value="group">群聊 (group)</option>
                <option value="private">私聊 (private)</option>
              </select>
            )}
          </Field>
          <Field label="检索模式">
            {(id) => (
              <select
                id={id}
                value={retrievalMode}
                onChange={(e) => setRetrievalMode(e.target.value as 'hybrid' | 'fts')}
                className="hairline-input w-full px-2.5 py-2"
              >
                <option value="hybrid">混合检索 (FTS + 向量)</option>
                <option value="fts">仅 FTS5 全文</option>
              </select>
            )}
          </Field>
        </div>

        <Field label="会话 ID（快速选或手填）">
          {(id) => (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <select
                aria-label="选择会话"
                value={chats.some((c) => c.scope === messageType && c.chatId === chatId) ? `${messageType}:${chatId}` : ''}
                onChange={(e) => {
                  const picked = chats.find((c) => `${c.scope}:${c.chatId}` === e.target.value);
                  if (picked) {
                    userTouchedChatRef.current = true;
                    setMessageType(picked.scope);
                    setChatId(picked.chatId);
                  }
                }}
                className="hairline-input min-w-0 w-full px-2.5 py-2"
              >
                <option value="">自定义 / 选择会话...</option>
                {chats.map((c) => (
                  <option key={`${c.scope}:${c.chatId}`} value={`${c.scope}:${c.chatId}`}>
                    {c.title ?? c.chatId}
                  </option>
                ))}
              </select>
              <input
                id={id}
                value={chatId}
                onChange={(e) => {
                  userTouchedChatRef.current = true;
                  setChatId(e.target.value);
                }}
                placeholder="群号 / 私聊对方 QQ"
                className="hairline-input min-w-0 w-full px-2.5 py-2 font-mono-num"
              />
            </div>
          )}
        </Field>

        <Field label="模拟发言人 ID (requesterId)">
          {(id) => (
            <input
              id={id}
              value={requesterId}
              onChange={(e) => setRequesterId(e.target.value)}
              placeholder="留空则默认等同 chatId"
              className="hairline-input w-full px-2.5 py-2 font-mono-num"
            />
          )}
        </Field>

        <Field label="查询语句 (Query)">
          {(id) => (
            <textarea
              id={id}
              rows={3}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="输入要模拟召回的问题或关键词..."
              className="hairline-input w-full px-3 py-2 text-sm"
            />
          )}
        </Field>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={includeEpisodic} onChange={(e) => setIncludeEpisodic(e.target.checked)} />
            情景记忆
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={includeSemantic} onChange={(e) => setIncludeSemantic(e.target.checked)} />
            语义记忆
          </label>
          <label className="ml-auto flex items-center gap-1.5">
            <span>Top</span>
            <input
              type="number"
              min={1}
              max={15}
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              className="hairline-input w-14 px-2 py-1 font-mono-num"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 rounded-lg bg-[var(--bg-elevated)] p-2.5 text-[var(--text-secondary)]">
          <input type="checkbox" checked={inspectFiltered} onChange={(e) => setInspectFiltered(e.target.checked)} />
          开启透视诊断（显示打分拆解与被观察期/门控拦截候选）
        </label>

        {error && <div className="rounded-lg bg-[var(--accent-danger-soft)] p-2.5 text-[var(--accent-danger)]">{error}</div>}

        <Button
          type="submit"
          variant="primary"
          size="md"
          loading={running}
          disabled={!query.trim() || !chatId.trim()}
          className="w-full py-2.5"
        >
          <Play className="h-4 w-4" /> {running ? '检索诊断中...' : '运行模拟召回'}
        </Button>
      </form>

      <div className="min-w-0 space-y-4 xl:col-span-8">
        {!result ? (
          <EmptyState
            className="h-full min-h-[360px]"
            icon={<Sparkles className="h-6 w-6 text-[var(--accent-primary)]" />}
            text="输入查询语句并点击「运行模拟召回」，在此查看命中记忆、向量路径与各路分值拆解"
          />
        ) : (
          <>
            <div className="panel-card flex flex-wrap items-center gap-2 p-3 text-xs">
              <Badge tone="signal">向量通道: {result.diagnostics.vectorRoute}</Badge>
              <Badge tone="neutral">可见向量数: {result.diagnostics.vectorCandidateCount}</Badge>
              {result.diagnostics.vectorGeneration != null && (
                <Badge tone="neutral">世代 {result.diagnostics.vectorGeneration}</Badge>
              )}
              <Badge tone={result.diagnostics.rerankerUsed ? 'success' : 'neutral'}>
                精排器: {result.diagnostics.rerankerUsed ? '已启用' : '未触发'}
              </Badge>
              {!result.diagnostics.chatReadable && <Badge tone="danger">当前会话已禁止读取</Badge>}
            </div>

            <div className="space-y-2.5">
              {result.items.map((item, idx) => {
                const bd = result.diagnostics.breakdowns.find((b) => b.id === item.id);
                return (
                  <div key={item.id} className="panel-card p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-num text-xs font-bold text-[var(--accent-primary)]">#{idx + 1}</span>
                        <Badge tone={item.type === 'episodic' ? 'episodic' : 'primary'}>
                          {item.type === 'episodic' ? '情景记忆' : categoryLabel(item.category ?? 'domain_fact', item.subCategory)}
                        </Badge>
                        <Badge tone="neutral">{item.source}</Badge>
                        <span className="font-mono-num text-xs font-semibold text-[var(--text-primary)]">
                          综合分 {formatNumber(item.score, 4)}
                        </span>
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        onClick={() => onOpenEvidence(item.id)}
                      >
                        <Eye className="h-3 w-3" /> 证据链
                      </Button>
                    </div>
                    {item.type === 'episodic' && item.topic && (
                      <div className="mt-2 text-sm font-semibold">{item.topic}</div>
                    )}
                    <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">{item.content}</p>

                    {inspectFiltered && bd && (
                      <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2.5 font-mono-num text-[11px] text-[var(--text-muted)] sm:grid-cols-4">
                        <span>FTS 排名: {bd.ftsBestRank ?? '—'}</span>
                        <span>向量排名: {bd.vectorBestRank ?? '—'}</span>
                        <span>余弦相似度: {formatNumber(bd.vectorBestCosine, 3)}</span>
                        <span>RRF 融合: {formatNumber(bd.rrfScore, 4)}</span>
                        <span>时间衰减: ×{formatNumber(bd.recencyFactor, 3)}</span>
                        <span>显著加权: ×{formatNumber(bd.salienceFactor, 3)}</span>
                        <span>Stage1: {formatNumber(bd.stage1Score, 4)}</span>
                        <span>精排分: {formatNumber(bd.rerankScore, 4)}</span>
                      </div>
                    )}
                  </div>
                );
              })}
              {result.items.length === 0 && (
                <EmptyState text="本次模拟召回没有命中任何可见记忆" className="py-10" />
              )}
            </div>

            {inspectFiltered && result.diagnostics.filteredCandidates.length > 0 && (
              <div className="panel-card space-y-2 p-4">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--accent-tentative)]">
                  <ShieldAlert className="h-4 w-4" />
                  透视诊断：匹配关键词但被门控拦截的候选（{result.diagnostics.filteredCandidates.length}）
                </div>
                <div className="space-y-1.5">
                  {result.diagnostics.filteredCandidates.map((fc) => (
                    <div key={fc.id} className="panel-elevated flex items-center justify-between gap-3 px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <Badge tone="tentative">{FILTER_REASON_LABEL[fc.reason] ?? fc.reason}</Badge>
                          <Badge tone="neutral">{scopeLabel(fc.scopeType)}</Badge>
                        </div>
                        <div className="mt-1 truncate text-[var(--text-secondary)]">{fc.content}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenEvidence(fc.id)}
                        className="shrink-0 text-[11px] text-[var(--accent-primary)] hover:underline"
                      >
                        查看
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
