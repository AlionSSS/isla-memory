import { useEffect, useState } from 'react';
import { Activity, Play, RefreshCw, AlertCircle, PauseCircle } from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type { PipelineResponse } from '../types.ts';
import { formatRelative, sanitizeDisplayText } from '../utils/format.ts';
import { Badge } from './Badge.tsx';
import { useToast } from './Toast.tsx';
import { Button, EmptyState } from './ui/index.ts';

export function PipelinePage({ bot }: { bot: { botId: string } }) {
  const toast = useToast();
  const botKey = bot.botId;

  const [autoPoll, setAutoPoll] = useState(true);
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );
  const [bypassBudget, setBypassBudget] = useState(false);
  const [triggering, setTriggering] = useState<string | null>(null);

  const query = useApiQuery<{ botKey: string; payload: PipelineResponse }>(
    botKey,
    async (signal) => {
      const payload = await apiFetch<PipelineResponse>(botApiPath(bot, '/pipeline'), { signal });
      return { botKey, payload };
    },
    {
      keepPreviousData: true,
      onError: (err) => {
        toast.error(`读取提炼队列失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const data = query.data && query.data.botKey === botKey ? query.data.payload : null;

  useEffect(() => {
    setBypassBudget(false);
  }, [botKey]);

  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = !document.hidden;
      setPageVisible(visible);
      if (visible && autoPoll) {
        void query.reloadIfIdle();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [autoPoll, query.reloadIfIdle]);

  const hasBusyWork = Boolean(
    data
      && (data.workers.episode.running
        || data.workers.semantic.running
        || data.workers.reflection.running
        || data.workers.vectors.working
        || data.cursors.some((c) => c.pendingRawRows > 0 || c.pendingEpisodes > 0)
        || data.workers.episode.retries.length > 0
        || data.workers.semantic.retries.length > 0
        || data.workers.reflection.retries.length > 0),
  );

  useEffect(() => {
    if (!autoPoll || !pageVisible) return;
    const intervalMs = hasBusyWork ? 2500 : 15_000;
    const id = window.setInterval(() => {
      void query.reloadIfIdle();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [autoPoll, pageVisible, hasBusyWork, botKey, query.reloadIfIdle]);

  async function trigger(target: 'episode' | 'semantic' | 'reflection' | 'ann') {
    if (triggering) return;
    const usedBypass = bypassBudget;
    setTriggering(target);
    try {
      const res = await apiFetch<{ ran: boolean; reason?: string; result: { maintainStatus?: string } | null }>(
        botApiPath(bot, '/pipeline/trigger'),
        {
          method: 'POST',
          body: JSON.stringify({ target, bypassBudget: usedBypass, forceDue: target === 'reflection' }),
        },
      );
      if (usedBypass) {
        setBypassBudget(false);
      }
      if (res.ran) {
        if (target === 'ann' && res.result?.maintainStatus === 'current') {
          toast.info('向量底座已是最新，无需重建。');
        } else {
          toast.success(`已执行一轮 ${target} 任务。`);
        }
      } else if (target === 'ann' && res.reason) {
        const reasonMap: Record<string, string> = {
          'below-threshold': '向量数量未达构建阈值（当前仍走精确扫描模式）',
          disabled: 'ANN 索引未启用',
          busy: '向量维护任务正在执行中',
          'no-generation': '尚无可用向量世代',
          cancelled: '维护任务已取消',
        };
        toast.info(`本次未执行 ann：${reasonMap[res.reason] ?? res.reason}。`);
      } else {
        toast.info(`本次未执行 ${target}（可能无待处理队列、模型未启用或已达今日调用预算上限）。`);
      }
      await query.reload();
    } catch (err) {
      toast.error(`执行失败: ${getErrorMessage(err)}`);
    } finally {
      setTriggering(null);
    }
  }

  if (!data && query.loading) {
    return <EmptyState text="正在加载提炼队列状态..." />;
  }

  if (!data && query.error) {
    return (
      <EmptyState
        tone="danger"
        title={`加载提炼队列失败：${query.error}`}
        action={
          <Button variant="secondary" size="sm" onClick={() => void query.reload()}>
            重新加载
          </Button>
        }
      />
    );
  }

  if (!data) {
    return <EmptyState text="正在加载提炼队列状态..." />;
  }

  const allRetries = [
    ...data.workers.episode.retries.map((r) => ({ worker: 'Stage1 情景切分', ...r })),
    ...data.workers.semantic.retries.map((r) => ({ worker: 'Stage2 语义提炼', ...r })),
    ...data.workers.reflection.retries.map((r) => ({ worker: '周期全局反思', ...r })),
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Badge tone={hasBusyWork ? 'episodic' : 'success'}>
            {autoPoll
              ? !pageVisible
                ? '页面后台 · 轮询已暂停'
                : hasBusyWork
                  ? '活跃队列 · 2.5s 自动轮询'
                  : '空闲 · 15s 低频轮询'
              : '自动轮询已暂停'}
          </Badge>
          <span className="font-mono-num text-xs text-[var(--text-secondary)]">
            今日调用：{data.quota.usedToday} / {data.quota.dailyMax > 0 ? data.quota.dailyMax : '无限制'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAutoPoll(!autoPoll)}
          >
            <PauseCircle className="h-3.5 w-3.5" /> {autoPoll ? '暂停轮询' : '恢复轮询'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={query.loading}
            onClick={() => void query.reload()}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${query.loading ? 'animate-spin' : ''}`} />
            {query.loading ? '刷新中...' : '立即刷新'}
          </Button>
        </div>
      </div>

      <div className="panel-card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Activity className="h-4 w-4 text-[var(--accent-primary)]" />
            手动调度与后台 Worker 状态
          </div>
          <label className="flex items-center gap-2 rounded-lg border border-[var(--accent-episodic)]/35 bg-[var(--accent-episodic-soft)] px-3 py-1 text-[11px] text-[var(--accent-episodic)]">
            <input type="checkbox" checked={bypassBudget} onChange={(e) => setBypassBudget(e.target.checked)} />
            单次豁免今日调用预算（执行一次后自动取消）
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <TriggerCard
            title="Stage 1 · 情景切分"
            running={data.workers.episode.running}
            busy={triggering === 'episode'}
            desc="将积压原文窗口切分为情景记忆"
            onRun={() => void trigger('episode')}
          />
          <TriggerCard
            title="Stage 2 · 语义提炼"
            running={data.workers.semantic.running}
            busy={triggering === 'semantic'}
            desc="从高显著情景抽取个体画像与图谱"
            onRun={() => void trigger('semantic')}
          />
          <TriggerCard
            title="周期全局反思"
            running={data.workers.reflection.running}
            busy={triggering === 'reflection'}
            desc="跨天印证转正观察期并归纳规律"
            onRun={() => void trigger('reflection')}
          />
          <TriggerCard
            title="不可变向量底座维护"
            running={data.workers.vectors.working}
            busy={triggering === 'ann'}
            desc={data.workers.ann?.enabled ? `世代 ${data.workers.vectors.activeGeneration ?? '—'}` : '精确扫描模式'}
            onRun={() => void trigger('ann')}
          />
        </div>
      </div>

      {allRetries.length > 0 && (
        <div className="panel-card space-y-2 p-4 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--accent-danger)]">
            <AlertCircle className="h-4 w-4" /> 失败退避重试队列（{allRetries.length}）
          </div>
          <div className="space-y-1.5">
            {allRetries.map((r) => (
              <div key={`${r.worker}:${r.key}`} className="panel-elevated flex items-center justify-between px-3 py-2 font-mono-num">
                <span>{r.worker} · {r.key}</span>
                <span>第 {r.attempts} 次失败 · 下次尝试 {formatRelative(r.after)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="panel-card overflow-x-auto p-4 text-xs">
        <div className="mb-3 text-sm font-semibold">各会话提炼与反思游标</div>
        <table className="w-full text-left">
          <thead className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
            <tr>
              <th className="py-2">会话</th>
              <th className="py-2">待切分原文</th>
              <th className="py-2">待提炼情景</th>
              <th className="py-2">过载跳过计数</th>
              <th className="py-2">最近切分时间</th>
              <th className="py-2">最近全局反思</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {data.cursors.map((c) => (
              <tr key={`${c.scope}:${c.chatId}`} className="hover:bg-[var(--bg-elevated)]">
                <td className="py-2.5">
                  <div className="font-medium">
                    {sanitizeDisplayText(c.title) && sanitizeDisplayText(c.title) !== c.chatId
                      ? sanitizeDisplayText(c.title)
                      : c.scope === 'group'
                        ? `群 ${c.chatId}`
                        : '私聊会话'}
                  </div>
                  <div className="font-mono-num text-[11px] text-[var(--text-muted)]">
                    {c.scope === 'group' ? '群聊' : '私聊'} · {c.chatId}
                  </div>
                </td>
                <td className="py-2.5 font-mono-num">
                  <Badge tone={c.pendingRawRows > 0 ? 'episodic' : 'neutral'}>{c.pendingRawRows}</Badge>
                </td>
                <td className="py-2.5 font-mono-num">
                  <Badge tone={c.pendingEpisodes > 0 ? 'primary' : 'neutral'}>{c.pendingEpisodes}</Badge>
                </td>
                <td className="py-2.5 font-mono-num text-[var(--text-secondary)]">{c.skippedCount}</td>
                <td className="py-2.5 text-[var(--text-secondary)]">{formatRelative(c.lastExtractAt)}</td>
                <td className="py-2.5 text-[var(--text-secondary)]">{formatRelative(c.lastReflectedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.cursors.length === 0 && (
          <EmptyState variant="plain" text="尚无会话提取游标记录" />
        )}
      </div>
    </div>
  );
}

function TriggerCard({
  title,
  desc,
  running,
  busy,
  icon,
  onRun,
}: {
  title: string;
  desc: string;
  running: boolean;
  busy: boolean;
  icon?: React.ReactNode;
  onRun: () => void;
}) {
  return (
    <div className="panel-elevated flex flex-col justify-between gap-3 p-3.5 text-xs">
      <div>
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">{title}</span>
          {icon ?? <Badge tone={running ? 'episodic' : 'neutral'}>{running ? '运行中' : '空闲'}</Badge>}
        </div>
        <div className="mt-1 text-[11px] text-[var(--text-muted)]">{desc}</div>
      </div>
      <Button
        variant="secondary"
        size="sm"
        loading={busy}
        onClick={onRun}
        className="w-full bg-[var(--bg-surface)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)]"
      >
        <Play className="h-3 w-3" /> {busy ? '触发中...' : '立即执行一轮'}
      </Button>
    </div>
  );
}
