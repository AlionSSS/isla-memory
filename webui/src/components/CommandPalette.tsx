import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, MessageSquare, User, Compass, ArrowRight } from 'lucide-react';
import type { ChatSummary, NavSection, SubjectSummary } from '../types.ts';
import { buildCommandItems, filterCommandItems, type CommandItem } from '../utils/commandFilter.ts';
import { trapFocusInContainer, useOverlayLayer } from './ui/index.ts';

export function CommandPalette({
  open,
  chats,
  subjects,
  onClose,
  onNavigate,
  onOpenChatMemories,
  onOpenProfile,
}: {
  open: boolean;
  chats: ChatSummary[];
  subjects: SubjectSummary[];
  onClose: () => void;
  onNavigate: (section: NavSection) => void;
  onOpenChatMemories: (chatId: string) => void;
  onOpenProfile: (kind: 'user' | 'group', id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useOverlayLayer(open, onClose, dialogRef);

  useEffect(() => {
    if (open) setQuery('');
  }, [open]);

  const allItems = useMemo<CommandItem[]>(
    () =>
      buildCommandItems(chats, subjects, {
        onNavigate,
        onOpenChatMemories,
        onOpenProfile,
      }),
    [chats, subjects, onNavigate, onOpenChatMemories, onOpenProfile],
  );

  const items = useMemo<CommandItem[]>(() => filterCommandItems(allItems, query), [allItems, query]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-[2px]" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="快速跳转命令面板"
        tabIndex={-1}
        onKeyDown={(e) => trapFocusInContainer(e, dialogRef.current)}
        className="panel-card w-full max-w-lg overflow-hidden shadow-[var(--shadow-elevated)] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--accent-primary)]" />
          <input
            autoFocus
            aria-label="搜索页面、群 ID、用户 ID 或昵称"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && items[0]) {
                items[0].action();
                onClose();
              }
            }}
            placeholder="搜索页面、群 ID、用户 ID 或昵称…"
            className="w-full bg-transparent text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          <kbd className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono-num text-[11px] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[26rem] overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">没有匹配的页面或主体</div>
          ) : (
            (() => {
              const groups: Array<{ name: string; rows: typeof items }> = [];
              for (const item of items) {
                const last = groups[groups.length - 1];
                if (last && last.name === item.group) last.rows.push(item);
                else groups.push({ name: item.group, rows: [item] });
              }
              return groups.map((group, gIdx) => (
                <div key={group.name} className={gIdx > 0 ? 'mt-2 border-t border-[var(--border-subtle)] pt-2' : ''}>
                  <div className="px-3 pb-1 pt-0.5 text-[10px] font-semibold tracking-wider text-[var(--text-muted)]">
                    {group.name}
                  </div>
                  {group.rows.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        item.action();
                        onClose();
                      }}
                      className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left transition hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        {item.group === '工作区跳转' ? (
                          <Compass className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />
                        ) : item.group === '个体画像直达' ? (
                          <User className="h-4 w-4 shrink-0 text-[var(--accent-tentative)]" />
                        ) : (
                          <MessageSquare className="h-4 w-4 shrink-0 text-[var(--accent-episodic)]" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-[var(--text-primary)]">{item.label}</div>
                          {item.subLabel && <div className="truncate text-[11px] text-[var(--text-muted)]">{item.subLabel}</div>}
                        </div>
                      </div>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    </button>
                  ))}
                </div>
              ));
            })()
          )}
        </div>
      </div>
    </div>
  );
}
