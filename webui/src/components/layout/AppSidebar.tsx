import {
  Activity,
  Brain,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  type LucideIcon,
  Moon,
  Settings,
  Share2,
  Sun,
  UserCheck,
  X,
} from 'lucide-react';
import { useRef } from 'react';
import type { NavSection } from '../../types.ts';
import { BrandMark, Button, trapFocusInContainer, useOverlayLayer } from '../ui/index.ts';

export const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: LucideIcon }> = [
  { id: 'overview', label: '系统总览', icon: LayoutDashboard },
  { id: 'memories', label: '记忆浏览器', icon: Brain },
  { id: 'profiles', label: '认知画像', icon: UserCheck },
  { id: 'graph', label: '关系图谱', icon: Share2 },
  { id: 'recall', label: '召回调试台', icon: FlaskConical },
  { id: 'pipeline', label: '提炼进度', icon: Activity },
  { id: 'settings', label: '配置中心', icon: Settings },
];

export function AppSidebar({
  nav,
  theme,
  sidebarCollapsed,
  mobileNavOpen,
  loggingOut,
  onToggleCollapse,
  onCloseMobileNav,
  onNavigate,
  onToggleTheme,
  onRequestLogout,
}: {
  nav: NavSection;
  theme: 'dark' | 'light';
  sidebarCollapsed: boolean;
  mobileNavOpen: boolean;
  loggingOut: boolean;
  onToggleCollapse: () => void;
  onCloseMobileNav: () => void;
  onNavigate: (section: NavSection) => void;
  onToggleTheme: () => void;
  onRequestLogout: () => void;
}) {
  const asideRef = useRef<HTMLElement | null>(null);
  useOverlayLayer(mobileNavOpen, onCloseMobileNav, asideRef);

  const showSidebarLabels = mobileNavOpen || !sidebarCollapsed;

  return (
    <>
      {mobileNavOpen && (
        <div
          aria-hidden="true"
          className="fixed inset-0 z-30 bg-black/50 backdrop-blur-[1px] md:hidden"
          onClick={onCloseMobileNav}
        />
      )}

      <aside
        ref={asideRef}
        aria-label="主导航栏"
        onKeyDown={(e) => {
          if (mobileNavOpen) trapFocusInContainer(e, asideRef.current);
        }}
        className={`fixed inset-y-0 left-0 z-40 flex shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-[transform,width] duration-200 ease-out md:relative md:z-20 md:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0 w-64 shadow-[var(--shadow-elevated)]' : '-translate-x-full md:shadow-none'
        } ${sidebarCollapsed ? 'md:w-[76px]' : 'md:w-64 xl:w-[272px]'}`}
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
          aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
          aria-expanded={!sidebarCollapsed}
          className="absolute -right-3.5 top-[18px] z-30 hidden h-7 w-7 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-sm transition hover:border-[var(--accent-primary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-primary)] md:flex"
        >
          {sidebarCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
        </button>

        <div
          title={!showSidebarLabels ? 'Isla Memory · 记忆控制台' : undefined}
          className={`flex h-16 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] ${
            !showSidebarLabels ? 'justify-center px-2' : 'gap-3 px-4'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3">
            <BrandMark className="h-9 w-9 shrink-0" />
            {showSidebarLabels && (
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold leading-tight tracking-tight">Isla Memory</div>
                <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">记忆控制台</div>
              </div>
            )}
          </div>
          {mobileNavOpen && (
            <Button
              variant="ghost"
              size="icon"
              className="md:hidden"
              aria-label="关闭导航菜单"
              onClick={onCloseMobileNav}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>

        <nav
          aria-label="工作区模块"
          className={`flex-1 space-y-1.5 overflow-y-auto py-4 ${!showSidebarLabels ? 'px-2.5' : 'px-3'}`}
        >
          {NAV_ITEMS.map((item) => {
            const active = nav === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onNavigate(item.id);
                  onCloseMobileNav();
                }}
                title={!showSidebarLabels ? item.label : undefined}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                className={`flex w-full items-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
                  !showSidebarLabels ? 'justify-center p-2.5' : 'gap-3 px-3.5 py-2.5 text-sm font-medium'
                } ${
                  active
                    ? 'bg-[var(--accent-primary-soft)] font-semibold text-[var(--accent-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon className={!showSidebarLabels ? 'h-5 w-5 shrink-0' : 'h-[18px] w-[18px] shrink-0'} />
                {showSidebarLabels && <span className="truncate">{item.label}</span>}
              </button>
            );
          })}
        </nav>

        <div className={`space-y-1 border-t border-[var(--border-subtle)] ${!showSidebarLabels ? 'p-2.5' : 'p-3'}`}>
          <button
            type="button"
            onClick={onToggleTheme}
            title={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            aria-label={theme === 'dark' ? '切换浅色主题' : '切换深色主题'}
            className={`flex w-full items-center rounded-xl text-[13px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] ${
              !showSidebarLabels ? 'justify-center p-2.5' : 'gap-3 px-3.5 py-2.5'
            }`}
          >
            {theme === 'dark' ? (
              <Sun className={!showSidebarLabels ? 'h-5 w-5 shrink-0' : 'h-[18px] w-[18px] shrink-0'} />
            ) : (
              <Moon className={!showSidebarLabels ? 'h-5 w-5 shrink-0' : 'h-[18px] w-[18px] shrink-0'} />
            )}
            {showSidebarLabels && (
              <span className="truncate">{theme === 'dark' ? '切换浅色主题' : '切换深色主题'}</span>
            )}
          </button>
          <button
            type="button"
            disabled={loggingOut}
            onClick={onRequestLogout}
            title="退出登录"
            aria-label="退出登录"
            className={`flex w-full items-center rounded-xl text-[13px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--accent-danger-soft)] hover:text-[var(--accent-danger)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-danger)] disabled:opacity-50 ${
              !showSidebarLabels ? 'justify-center p-2.5' : 'gap-3 px-3.5 py-2.5'
            }`}
          >
            <LogOut className={!showSidebarLabels ? 'h-5 w-5 shrink-0' : 'h-[18px] w-[18px] shrink-0'} />
            {showSidebarLabels && <span className="truncate">{loggingOut ? '退出中...' : '退出登录'}</span>}
          </button>
        </div>
      </aside>
    </>
  );
}
