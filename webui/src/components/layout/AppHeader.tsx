import { Menu, Search } from 'lucide-react';
import type { DiskBotSummary, NavSection } from '../../types.ts';
import { Button } from '../ui/index.ts';
import { NAV_ITEMS } from './AppSidebar.tsx';

export function AppHeader({
  nav,
  bots,
  selectedBot,
  mobileNavOpen,
  onOpenMobileNav,
  onSelectBot,
  onOpenPalette,
}: {
  nav: NavSection;
  bots: DiskBotSummary[];
  selectedBot: DiskBotSummary | null;
  mobileNavOpen: boolean;
  onOpenMobileNav: () => void;
  onSelectBot: (bot: DiskBotSummary) => void;
  onOpenPalette: () => void;
}) {
  return (
    <header className="flex h-16 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:gap-3 sm:pl-6 sm:pr-5">
      <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
        <Button
          variant="ghost"
          size="icon"
          className="md:hidden"
          aria-label="打开导航菜单"
          aria-expanded={mobileNavOpen}
          onClick={onOpenMobileNav}
        >
          <Menu className="h-4 w-4" />
        </Button>
        <span className="hidden truncate text-sm font-semibold sm:inline">
          {NAV_ITEMS.find((i) => i.id === nav)?.label}
        </span>
        <span className="hidden text-[var(--border-strong)] sm:inline">/</span>
        <select
          aria-label="切换当前机器人实例"
          value={selectedBot?.botId ?? ''}
          onChange={(e) => {
            const picked = bots.find((b) => b.botId === e.target.value);
            if (!picked || picked.botId === selectedBot?.botId) return;
            onSelectBot(picked);
          }}
          className="hairline-input min-w-0 max-w-[200px] truncate px-2.5 py-1 font-mono-num text-xs sm:max-w-xs"
        >
          {bots.length === 0 ? (
            <option value="">暂无机器人实例</option>
          ) : (
            bots.map((b) => (
              <option key={b.botId} value={b.botId}>
                {b.botId} ({b.state === 'running' ? '运行中' : '休眠'})
              </option>
            ))
          )}
        </select>
      </div>

      <Button
        variant="secondary"
        size="sm"
        aria-label="快速跳转 (Ctrl+K)"
        onClick={onOpenPalette}
        className="text-[var(--text-muted)]"
      >
        <Search className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">快速跳转</span>
        <kbd className="hidden rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono-num text-[11px] sm:inline">
          Ctrl+K
        </kbd>
      </Button>
    </header>
  );
}
