import { Eye, Lock, Pencil, RefreshCw } from 'lucide-react';
import type { EpisodeItem } from '../../types.ts';
import { formatTime, outcomeLabel, scopeLabel } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import { Button, EmptyState } from '../ui/index.ts';

export function EpisodeList({
  items,
  loading,
  pendingIds,
  onOpenEvidence,
  onEdit,
  onReextract,
}: {
  items: EpisodeItem[];
  loading: boolean;
  pendingIds: ReadonlySet<string>;
  onOpenEvidence: (id: string) => void;
  onEdit: (episode: EpisodeItem) => void;
  onReextract: (episodeId: string) => void;
}) {
  return (
    <div className={`space-y-2.5 transition-opacity ${loading ? 'opacity-65' : ''}`}>
      {items.map((ep) => {
        const reextracting = pendingIds.has(`reextract:${ep.id}`);
        return (
          <div key={ep.id} className="panel-card p-4 transition hover:border-[var(--border-strong)]">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="episodic">显著性 {ep.salienceScore}</Badge>
                <Badge tone="neutral">{scopeLabel(ep.scopeType)} · {ep.chatTitle ?? ep.chatId}</Badge>
                <Badge tone="neutral">{outcomeLabel(ep.outcome)}</Badge>
                <Badge tone={ep.semanticProcessed ? 'success' : 'tentative'}>
                  {ep.semanticProcessed ? '已参与语义提炼' : '待语义提炼'}
                </Badge>
                {ep.editedAt && (
                  <Badge tone="primary">
                    <Lock className="h-3 w-3" /> 人工已订正
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="secondary" size="xs" onClick={() => onOpenEvidence(ep.id)}>
                  <Eye className="h-3 w-3" /> 溯源
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  className="text-[var(--accent-primary)] hover:border-[var(--accent-primary)]/45 hover:bg-[var(--accent-primary-soft)]"
                  onClick={() => onEdit(ep)}
                >
                  <Pencil className="h-3 w-3" /> 订正
                </Button>
                {ep.semanticProcessed && ep.salienceScore >= 3 && (
                  <Button
                    variant="secondary"
                    size="icon"
                    loading={reextracting}
                    onClick={() => onReextract(ep.id)}
                    title="基于此情景重新触发下游语义提炼"
                    aria-label="重新提炼下游语义"
                    className="px-2 py-1 text-[var(--text-muted)] hover:border-[var(--accent-primary)]/40 hover:text-[var(--accent-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${reextracting ? 'animate-spin' : ''}`} />
                  </Button>
                )}
              </div>
            </div>
            <div className="mt-2 text-sm font-semibold text-[var(--text-primary)]">{ep.topic}</div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">{ep.summary}</p>
            <div className="mt-2 flex flex-wrap gap-4 font-mono-num text-[11px] text-[var(--text-muted)]">
              <span>事件日期 {ep.eventDateStart}{ep.eventDateEnd !== ep.eventDateStart ? ` ~ ${ep.eventDateEnd}` : ''}</span>
              <span>入库 {formatTime(ep.createdAt)}</span>
              {ep.editedAt && <span>订正 {formatTime(ep.editedAt)}</span>}
            </div>
          </div>
        );
      })}
      {items.length === 0 && <EmptyState text="当前筛选条件下没有情景记忆" />}
    </div>
  );
}
