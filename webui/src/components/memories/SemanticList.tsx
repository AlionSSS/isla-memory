import { Check, Eye, Lock, Pencil } from 'lucide-react';
import type { SemanticItem } from '../../types.ts';
import { categoryLabel, facetLabel, formatTime, scopeLabel, statusLabel, statusTone } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import { Button, EmptyState } from '../ui/index.ts';

export function SemanticList({
  items,
  loading,
  pendingIds,
  onOpenEvidence,
  onEdit,
  onResolve,
}: {
  items: SemanticItem[];
  loading: boolean;
  pendingIds: ReadonlySet<string>;
  onOpenEvidence: (id: string) => void;
  onEdit: (semantic: SemanticItem) => void;
  onResolve: (id: string, decision: 'confirm' | 'expire') => void;
}) {
  return (
    <div className={`space-y-2.5 transition-opacity ${loading ? 'opacity-65' : ''}`}>
      {items.map((sem) => {
        const resolving = pendingIds.has(`resolve:${sem.id}`);
        return (
          <div key={sem.id} className="panel-card p-4 transition hover:border-[var(--border-strong)]">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="primary">{categoryLabel(sem.category, sem.subCategory)}</Badge>
                {sem.facet && <Badge tone="signal">{facetLabel(sem.facet)}</Badge>}
                <Badge tone={statusTone(sem.status)}>
                  {statusLabel(sem.status)}
                </Badge>
                <Badge tone="neutral">{scopeLabel(sem.scopeType)} · {sem.chatTitle ?? sem.chatId}</Badge>
                {sem.subjectId && <Badge tone="neutral">主体 {sem.subjectId}</Badge>}
                {sem.editedAt && (
                  <Badge tone="episodic">
                    <Lock className="h-3 w-3" /> 锁定
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="secondary" size="xs" onClick={() => onOpenEvidence(sem.id)}>
                  <Eye className="h-3 w-3" /> 证据链
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  className="text-[var(--accent-primary)] hover:border-[var(--accent-primary)]/45 hover:bg-[var(--accent-primary-soft)]"
                  onClick={() => onEdit(sem)}
                >
                  <Pencil className="h-3 w-3" /> 编辑
                </Button>
                {sem.status === 'tentative' && (
                  <>
                    <Button
                      variant="success"
                      size="xs"
                      loading={resolving}
                      onClick={() => onResolve(sem.id, 'confirm')}
                    >
                      <Check className="h-3 w-3" /> {resolving ? '处理中...' : '转正'}
                    </Button>
                    <Button
                      variant="danger"
                      size="xs"
                      loading={resolving}
                      onClick={() => onResolve(sem.id, 'expire')}
                    >
                      {resolving ? '处理中...' : '淘汰'}
                    </Button>
                  </>
                )}
              </div>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-primary)]">{sem.content}</p>
            <div className="mt-2 flex flex-wrap gap-4 font-mono-num text-[11px] text-[var(--text-muted)]">
              <span>最近支持 {formatTime(sem.lastSupportedAt)}</span>
              <span>入库 {formatTime(sem.createdAt)}</span>
              <span>印证 {sem.evidenceCount} · 召回 {sem.recallCount}</span>
              {sem.supersededBy && <span className="text-[var(--accent-tentative)]">已被替代</span>}
            </div>
          </div>
        );
      })}
      {items.length === 0 && <EmptyState text="当前筛选条件下没有语义记忆" />}
    </div>
  );
}
