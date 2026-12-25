import { AlertTriangle, HelpCircle, RotateCcw, Tag, X, ZoomIn, ZoomOut } from 'lucide-react';

export function LargeGraphNotice({
  nodeCount,
  edgeCount,
  onSwitchToTable,
  onDismiss,
}: {
  nodeCount: number;
  edgeCount: number;
  onSwitchToTable?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="absolute left-3 top-3 z-10 flex max-w-md items-center gap-2 rounded-lg border border-[var(--accent-episodic)]/40 bg-[var(--bg-surface)]/95 px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)] shadow-sm backdrop-blur">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--accent-episodic)]" />
      <span>
        图谱规模较大（{nodeCount} 节点 / {edgeCount} 边），建议
        {onSwitchToTable ? (
          <button
            type="button"
            onClick={onSwitchToTable}
            className="mx-1 font-medium text-[var(--accent-primary)] underline-offset-2 hover:underline"
          >
            切换邻接表
          </button>
        ) : (
          '切换邻接表'
        )}
        或聚焦局部邻域。
      </span>
      <button
        type="button"
        aria-label="关闭大图提示"
        onClick={onDismiss}
        className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

export function ForceGraphControls({
  helpOpen,
  labelMode,
  scale,
  onToggleHelp,
  onToggleLabelMode,
  onZoomOut,
  onZoomIn,
  onResetView,
}: {
  helpOpen: boolean;
  labelMode: 'auto' | 'all';
  scale: number;
  onToggleHelp: () => void;
  onToggleLabelMode: () => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetView: () => void;
}) {
  return (
    <>
      <div className="absolute bottom-3 left-3 flex items-center gap-2">
        <button
          type="button"
          onClick={onToggleHelp}
          aria-label="画布操作说明"
          aria-expanded={helpOpen}
          title="滚轮缩放 · 拖拽画布或节点 · 点击连线查看情景证据"
          className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 px-2 py-1 text-[11px] text-[var(--text-muted)] backdrop-blur transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <HelpCircle className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">操作说明</span>
        </button>
        {helpOpen && (
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 py-1 text-[11px] text-[var(--text-secondary)] shadow-sm backdrop-blur">
            滚轮缩放 · 拖拽画布或节点 · 点击连线查看情景证据
          </div>
        )}
      </div>

      <div className="absolute bottom-3 right-3 flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 p-1 text-[11px] backdrop-blur">
        <button
          type="button"
          onClick={onToggleLabelMode}
          title="切换边标签显示模式（自动模式在节点密集时默认隐藏未选中边标签）"
          aria-label="切换边标签显示模式"
          className={`flex items-center gap-1 rounded px-2 py-1 transition ${
            labelMode === 'all'
              ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
          }`}
        >
          <Tag className="h-3 w-3" /> {labelMode === 'auto' ? '标签:自动' : '标签:全显'}
        </button>
        <span className="h-3.5 w-px bg-[var(--border-subtle)]" />
        <button
          type="button"
          onClick={onZoomOut}
          title="缩小"
          aria-label="缩小画布"
          className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[38px] text-center font-mono-num text-[var(--text-muted)]">
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          onClick={onZoomIn}
          title="放大"
          aria-label="放大画布"
          className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onResetView}
          title="复位视图"
          aria-label="复位视图"
          className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
      </div>
    </>
  );
}
