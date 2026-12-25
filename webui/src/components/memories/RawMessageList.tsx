import { useState } from 'react';
import { ChevronDown, ChevronUp, RotateCcw } from 'lucide-react';
import type { RawMessageItem } from '../../types.ts';
import { formatTime, sanitizeDisplayText } from '../../utils/format.ts';
import { Badge } from '../Badge.tsx';
import { EmptyState } from '../ui/index.ts';

function isLongRawPayload(content: string): boolean {
  if (!content) return false;
  return content.length > 220 || content.split('\n').length > 3;
}

export function RawMessageList({
  items,
  loading,
}: {
  items: RawMessageItem[];
  loading: boolean;
}) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className={`space-y-2 transition-opacity ${loading ? 'opacity-65' : ''}`}>
      {items.map((msg, idx) => {
        const key = `${msg.messageId}-${idx}`;
        const collapsible = !msg.recalled && isLongRawPayload(msg.content);
        const expanded = expandedKeys.has(key);
        const name = sanitizeDisplayText(msg.displayName) || msg.userId;
        return (
          <div key={key} className="panel-card px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral">{msg.scope === 'group' ? `群 ${msg.chatId}` : `私聊 ${msg.chatId}`}</Badge>
                <span className="font-semibold text-[var(--text-primary)]">{name}</span>
                <span className="font-mono-num text-[var(--text-muted)]">({msg.userId})</span>
                {msg.isSelf && <Badge tone="primary">Bot 回复</Badge>}
                {msg.recalled && (
                  <Badge tone="danger">
                    <RotateCcw className="h-3 w-3" /> 撤回墓碑
                  </Badge>
                )}
                {(msg.imageCount ?? 0) > 0 && <Badge tone="episodic">图片 {msg.imageCount}</Badge>}
              </div>
              <span className="font-mono-num text-[var(--text-muted)]">{formatTime(msg.timestamp)}</span>
            </div>
            <div
              className={`mt-1.5 ${
                msg.recalled
                  ? 'italic text-[var(--text-muted)]'
                  : `whitespace-pre-wrap break-words text-[var(--text-secondary)] ${
                      collapsible && !expanded ? 'line-clamp-3' : ''
                    }`
              }`}
            >
              {msg.recalled ? '[平台已撤回，原文与图片已清除]' : msg.content}
            </div>
            {collapsible && (
              <button
                type="button"
                onClick={() => toggleExpand(key)}
                className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-primary)] hover:underline"
              >
                {expanded ? (
                  <>
                    收起原文 <ChevronUp className="h-3 w-3" />
                  </>
                ) : (
                  <>
                    展开原文（{msg.content.length} 字符） <ChevronDown className="h-3 w-3" />
                  </>
                )}
              </button>
            )}
          </div>
        );
      })}
      {items.length === 0 && <EmptyState text="暂无原始冷存消息" />}
    </div>
  );
}
