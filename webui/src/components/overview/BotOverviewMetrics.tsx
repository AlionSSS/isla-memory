import { Activity, AlertTriangle, ArrowRight, CheckCircle2, Cpu, Database, HardDrive, Layers, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import type { BotOverviewResponse, MemoryTab, NavSection } from '../../types.ts';
import { formatBytes, formatCount, formatRelative } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';

function StatCard({
  icon,
  title,
  value,
  sub,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  value: number;
  sub: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="panel-card p-4 text-left transition duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] active:scale-[0.99]"
    >
      <div className="flex items-center justify-between">
        <span className="text-xs text-[var(--text-secondary)]">{title}</span>
        {icon}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight tabular-nums">{formatCount(value)}</div>
      <div className="mt-1 text-[11px] tabular-nums text-[var(--text-muted)]">{sub}</div>
    </button>
  );
}

function MetricRow({ label, value }: { label: string; value: string | number }) {
  const str = String(value);
  return (
    <div className="min-w-0 rounded-lg bg-[var(--bg-elevated)] px-3 py-2">
      <div className="text-[11px] text-[var(--text-muted)]">{label}</div>
      <div
        title={str}
        className="mt-0.5 break-words font-mono-num text-xs font-medium leading-snug text-[var(--text-primary)]"
      >
        {str}
      </div>
    </div>
  );
}

export function BotOverviewMetrics({
  overview,
  onNavigate,
  onOpenMemories,
}: {
  overview: BotOverviewResponse;
  onNavigate: (nav: NavSection) => void;
  onOpenMemories: (tab: MemoryTab, status?: string) => void;
}) {
  const quotaPct =
    overview.quota.dailyMax > 0
      ? Math.min(100, Math.round((overview.quota.usedToday / overview.quota.dailyMax) * 100))
      : 0;

  return (
    <>
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          icon={<Layers className="h-4 w-4 text-[var(--accent-episodic)]" />}
          title="情景记忆"
          value={overview.counts.episodes.total}
          sub={`待语义提炼 ${formatCount(overview.counts.episodes.pendingSemantic)} · 人工订正 ${formatCount(overview.counts.episodes.edited)}`}
          onClick={() => onOpenMemories('episodes')}
        />
        <StatCard
          icon={<Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />}
          title="已生效语义记忆"
          value={overview.counts.semantics.confirmed}
          sub={`观察期 ${formatCount(overview.counts.semantics.tentative)} · 人工锁定 ${formatCount(overview.counts.semantics.edited)}`}
          onClick={() => onOpenMemories('semantics', 'confirmed')}
        />
        <StatCard
          icon={<Database className="h-4 w-4 text-[var(--accent-tentative)]" />}
          title="语义图谱与互动信号"
          value={overview.counts.graphs.semanticEdgesConfirmed}
          sub={`语义节点 ${formatCount(overview.counts.graphs.semanticNodes)} · 互动边 ${formatCount(overview.counts.graphs.interactionEdges)}`}
          onClick={() => onNavigate('graph')}
        />
        <StatCard
          icon={<HardDrive className="h-4 w-4 text-[var(--accent-success)]" />}
          title="原文冷存与体积"
          value={overview.counts.rawEpisodes.total - overview.counts.rawEpisodes.recalled}
          sub={`memory.db ${formatBytes(overview.storage.dbBytes)} · 撤回墓碑 ${formatCount(overview.counts.rawEpisodes.recalled)}`}
          onClick={() => onOpenMemories('raw')}
        />
      </section>

      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="panel-card p-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Cpu className="h-4 w-4 text-[var(--accent-signal)]" />
              向量索引与写入状态
            </div>
            {overview.vectors.shouldDeferDerivedWrites ? (
              <Badge tone="danger">
                <AlertTriangle className="h-3 w-3" /> 背压保护生效中
              </Badge>
            ) : (
              <Badge tone="success">
                <CheckCircle2 className="h-3 w-3" /> 写入通道正常
              </Badge>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <MetricRow label="索引世代" value={overview.vectors.activeGeneration ?? '未初始化'} />
            <MetricRow label="待切换世代" value={overview.vectors.pendingGeneration ?? '无'} />
            <MetricRow label="活跃可见向量" value={formatCount(overview.vectors.totalEntries)} />
            <MetricRow label="候选提交水位" value={formatCount(overview.vectors.sourceSeq)} />
            <MetricRow
              label="ANN 近似底座"
              value={
                overview.vectors.ann.enabled
                  ? overview.vectors.ann.degraded
                    ? `已降级 (${overview.vectors.ann.recoveryReason ?? 'error'})`
                    : (overview.vectors.ann.activeFile ?? '已启用')
                  : '未启用 / 精确扫描模式'
              }
            />
            <MetricRow
              label="内存增量覆盖层"
              value={
                overview.vectors.overlayPressure
                  ? `${overview.vectors.overlayPressure.deltaKeys} 键 / 日志 ${overview.vectors.overlayPressure.journalEntries}`
                  : '无覆盖层'
              }
            />
            <MetricRow
              label="USearch 原生内核"
              value={
                overview.vectors.usearch?.loadFailed
                  ? '加载失败（回退 JS 点积）'
                  : typeof overview.vectors.usearch?.loadMs === 'number' &&
                      Number.isFinite(overview.vectors.usearch.loadMs)
                    ? `已就绪 (${overview.vectors.usearch.loadMs.toFixed(1)} ms)`
                    : '按需惰性加载'
              }
            />
            <MetricRow label="向量任务状态" value={overview.vectors.working ? '嵌入计算中' : '空闲'} />
          </div>
        </div>

        <div className="panel-card flex flex-col p-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Activity className="h-4 w-4 text-[var(--accent-episodic)]" />
              提炼调用预算与实时队列
            </div>
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="flex items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--accent-primary)] hover:underline"
            >
              前往提炼进度 <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          <div className="flex flex-1 flex-col gap-4">
            <div className="rounded-lg bg-[var(--bg-elevated)] p-3">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="text-[var(--text-secondary)]">今日后台 LLM 调用计数</span>
                <span className="tabular-nums font-semibold">
                  {formatCount(overview.quota.usedToday)} /{' '}
                  {overview.quota.dailyMax > 0 ? formatCount(overview.quota.dailyMax) : '无限制'}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-muted)]">
                <div
                  className="h-full rounded-full bg-[var(--accent-primary)] transition-all"
                  style={{ width: `${overview.quota.dailyMax > 0 ? quotaPct : 12}%` }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                <span>
                  {overview.quota.dailyMax > 0 ? `已使用 ${quotaPct}%` : '未设每日上限'}
                </span>
                <span>
                  {overview.quota.dailyMax > 0
                    ? `剩余 ${formatCount(Math.max(0, overview.quota.dailyMax - overview.quota.usedToday))} 次`
                    : '按实际调用计费'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <MetricRow label="待切分原文条数" value={formatCount(overview.extraction.pendingRawRows)} />
              <MetricRow label="过载跳过计数" value={formatCount(overview.extraction.totalSkipped)} />
              <MetricRow label="最近提炼时间" value={formatRelative(overview.extraction.lastExtractAt)} />
              <MetricRow
                label="Worker 运行态"
                value={[
                  overview.extraction.workers.episode.running ? '情景中' : '情景闲',
                  overview.extraction.workers.semantic.running ? '语义中' : '语义闲',
                  overview.extraction.workers.reflection.running ? '反思中' : '反思闲',
                ].join(' · ')}
              />
            </div>

            <div className="mt-auto rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
              提炼任务会在空闲时段自动推进，异常积压或游标详情请前往「提炼进度」查看。
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
