import { RefreshCw } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { CommandPalette } from './components/CommandPalette.tsx';
import { LoginScreen } from './components/LoginScreen.tsx';
import { AppHeader } from './components/layout/AppHeader.tsx';
import { AppSidebar } from './components/layout/AppSidebar.tsx';
import { WorkspaceErrorBoundary } from './components/layout/WorkspaceErrorBoundary.tsx';
import { OverviewPage } from './components/OverviewPage.tsx';
import { useToast } from './components/Toast.tsx';
import { Button, EmptyState, Modal } from './components/ui/index.ts';
import { useBots } from './hooks/useBots.ts';
import { useSession } from './hooks/useSession.ts';
import { useUrlNavigation } from './hooks/useUrlNavigation.ts';
import type { DiskBotSummary } from './types.ts';

const MemoriesPage = lazy(() => import('./components/MemoriesPage.tsx').then((m) => ({ default: m.MemoriesPage })));
const ProfilesPage = lazy(() => import('./components/ProfilesPage.tsx').then((m) => ({ default: m.ProfilesPage })));
const GraphPage = lazy(() => import('./components/GraphPage.tsx').then((m) => ({ default: m.GraphPage })));
const RecallPage = lazy(() => import('./components/RecallPage.tsx').then((m) => ({ default: m.RecallPage })));
const PipelinePage = lazy(() => import('./components/PipelinePage.tsx').then((m) => ({ default: m.PipelinePage })));
const SettingsPage = lazy(() => import('./components/SettingsPage.tsx').then((m) => ({ default: m.SettingsPage })));
const EvidenceDrawer = lazy(() =>
  import('./components/EvidenceDrawer.tsx').then((m) => ({ default: m.EvidenceDrawer })),
);

export function App() {
  const toast = useToast();
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light' || attr === 'dark') return attr;
    const saved = window.localStorage.getItem('isla_webui_theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  });
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    return window.localStorage.getItem('isla_webui_sidebar_collapsed') === '1';
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsDirtyRef = useRef(settingsDirty);
  settingsDirtyRef.current = settingsDirty;

  const botsRef = useRef<DiskBotSummary[]>([]);
  const syncSelectedBotRef = useRef<(bot: DiskBotSummary | null) => void>(() => {});
  const handleSyncSelectedBot = useCallback((bot: DiskBotSummary | null) => {
    syncSelectedBotRef.current(bot);
  }, []);

  const showError = useCallback((msg: string) => toast.error(msg), [toast]);
  const { session, sessionError, sessionNotice, loggingOut, checkSession, logout, clearSessionNotice } = useSession({
    onError: showError,
  });

  const urlNav = useUrlNavigation({
    settingsDirty,
    settingsDirtyRef,
    botsRef,
    onSyncSelectedBot: handleSyncSelectedBot,
  });

  const botsState = useBots({
    authenticated: session.authenticated,
    nav: urlNav.nav,
    urlStateRef: urlNav.urlStateRef,
    commitUrlState: urlNav.commitUrlState,
    onError: showError,
  });
  botsRef.current = botsState.bots;
  syncSelectedBotRef.current = botsState.syncSelectedBot;

  const {
    bots,
    robots,
    onebotStatuses,
    onboarding,
    botsLoading,
    botsError,
    selectedBot,
    syncSelectedBot,
    refreshBots,
    overview,
    chats,
    subjects,
    overviewLoading,
    overviewError,
    botContextLoaded,
    reloadOverview,
    reloadBotContext,
    memoryRevision,
    handleMemoryMutated,
  } = botsState;

  const { nav, urlState, evidenceStack, selectBotUrl, confirmLeaveSettings } = urlNav;

  const selectBot = useCallback(
    (bot: DiskBotSummary | null) => {
      syncSelectedBot(bot);
      selectBotUrl(bot);
    },
    [syncSelectedBot, selectBotUrl],
  );

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      window.localStorage.setItem('isla_webui_theme', next);
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    window.localStorage.setItem('isla_webui_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function handleLogout() {
    const ok = await logout();
    if (ok) setLogoutConfirmOpen(false);
  }

  if (!session.checked) {
    if (sessionError) {
      return (
        <div className="flex h-screen items-center justify-center px-4">
          <div className="panel-card w-full max-w-md space-y-4 p-6 text-center text-xs">
            <div className="text-sm font-semibold text-[var(--accent-danger)]">无法初始化工作台</div>
            <div className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-[var(--accent-danger)]">
              {sessionError}
            </div>
            <Button variant="primary" size="md" onClick={() => void checkSession()} className="text-xs">
              <RefreshCw className="h-3.5 w-3.5" /> 重新连接
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-screen items-center justify-center text-xs text-[var(--text-muted)]">初始化工作台...</div>
    );
  }

  if (!session.authenticated) {
    return (
      <LoginScreen
        tokenSource={session.tokenSource}
        setupRequired={session.setupRequired}
        setupAllowed={session.setupAllowed}
        theme={theme}
        notice={sessionNotice}
        onToggleTheme={toggleTheme}
        onAuthenticated={() => {
          clearSessionNotice();
          void checkSession();
        }}
      />
    );
  }

  return (
    <div className="flex h-screen overflow-hidden">
      <AppSidebar
        nav={nav}
        theme={theme}
        sidebarCollapsed={sidebarCollapsed}
        mobileNavOpen={mobileNavOpen}
        loggingOut={loggingOut}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        onCloseMobileNav={() => setMobileNavOpen(false)}
        onNavigate={urlNav.navigateSection}
        onToggleTheme={toggleTheme}
        onRequestLogout={() => setLogoutConfirmOpen(true)}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <AppHeader
          nav={nav}
          bots={bots}
          selectedBot={selectedBot}
          mobileNavOpen={mobileNavOpen}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          onSelectBot={(picked) => {
            if (!confirmLeaveSettings('配置中心有未保存的修改，切换机器人将丢失这些修改，确定继续吗？')) return;
            selectBot(picked);
          }}
          onOpenPalette={() => setPaletteOpen(true)}
        />

        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-5">
          <WorkspaceErrorBoundary resetKey={`${nav}:${selectedBot?.botId ?? ''}`}>
            <Suspense fallback={<EmptyState text="正在加载模块..." />}>
              {nav === 'overview' && (
                <OverviewPage
                  bots={bots}
                  robots={robots}
                  onebotStatuses={onebotStatuses}
                  onboarding={onboarding}
                  botsLoading={botsLoading}
                  botsError={botsError}
                  selectedBot={selectedBot}
                  overview={overview}
                  loading={overviewLoading}
                  overviewError={overviewError}
                  onSelectBot={selectBot}
                  onRefreshBots={refreshBots}
                  onRefreshOverview={reloadOverview}
                  onRetryOverview={() => void reloadBotContext()}
                  onNavigate={urlNav.navigateSection}
                  onOpenSettingsScope={urlNav.openSettingsScope}
                  onOpenBotSettings={urlNav.openBotSettings}
                  onOpenMemories={urlNav.openMemoriesTab}
                />
              )}
              {nav !== 'overview' && nav !== 'settings' && !selectedBot ? (
                <EmptyState text="请先在「系统总览」或顶部上下文栏选择一个机器人实例" />
              ) : null}
              {nav === 'memories' && selectedBot && (
                <MemoriesPage
                  bot={selectedBot}
                  chats={chats}
                  urlParams={urlState.memories}
                  onUrlParamsChange={urlNav.updateMemoriesParams}
                  memoryRevision={memoryRevision}
                  onOpenEvidence={urlNav.openEvidence}
                />
              )}
              {nav === 'profiles' && selectedBot && (
                <ProfilesPage
                  bot={selectedBot}
                  chats={chats}
                  subjects={subjects}
                  contextLoaded={botContextLoaded}
                  urlParams={urlState.profiles}
                  onUrlParamsChange={urlNav.updateProfilesParams}
                  memoryRevision={memoryRevision}
                  onOpenEvidence={urlNav.openEvidence}
                />
              )}
              {nav === 'graph' && selectedBot && (
                <GraphPage
                  bot={selectedBot}
                  chats={chats}
                  chatsLoaded={botContextLoaded}
                  urlParams={urlState.graph}
                  onUrlParamsChange={urlNav.updateGraphParams}
                  onOpenEvidence={urlNav.openEvidence}
                />
              )}
              {nav === 'recall' && selectedBot && (
                <RecallPage bot={selectedBot} chats={chats} onOpenEvidence={urlNav.openEvidence} />
              )}
              {nav === 'pipeline' && selectedBot && <PipelinePage bot={selectedBot} />}
              {nav === 'settings' && (
                <SettingsPage
                  bot={selectedBot}
                  tokenSource={session.tokenSource}
                  urlParams={urlState.settings}
                  onUrlParamsChange={urlNav.updateSettingsParams}
                  onDirtyChange={setSettingsDirty}
                />
              )}
            </Suspense>
          </WorkspaceErrorBoundary>
        </main>
      </div>

      {evidenceStack.length > 0 && (
        <Suspense fallback={null}>
          <EvidenceDrawer
            bot={selectedBot}
            historyStack={evidenceStack}
            onClose={urlNav.closeEvidence}
            onSelectTarget={urlNav.drillEvidence}
            onBack={urlNav.backEvidence}
            onJumpToStack={urlNav.jumpEvidenceStack}
            onMemoryMutated={handleMemoryMutated}
          />
        </Suspense>
      )}

      <CommandPalette
        open={paletteOpen}
        chats={chats}
        subjects={subjects}
        onClose={() => setPaletteOpen(false)}
        onNavigate={urlNav.navigateSection}
        onOpenChatMemories={urlNav.openChatMemories}
        onOpenProfile={urlNav.openProfile}
      />

      <Modal
        open={logoutConfirmOpen}
        title="确认退出登录"
        maxWidthClass="max-w-sm"
        closeDisabled={loggingOut}
        onClose={() => setLogoutConfirmOpen(false)}
        footer={
          <>
            <Button variant="secondary" size="sm" disabled={loggingOut} onClick={() => setLogoutConfirmOpen(false)}>
              取消
            </Button>
            <Button variant="danger-solid" size="sm" loading={loggingOut} onClick={() => void handleLogout()}>
              {loggingOut ? '退出中...' : '退出登录'}
            </Button>
          </>
        }
      >
        <div className="space-y-2 text-xs text-[var(--text-secondary)]">
          <p>退出后需要重新输入访问令牌才能进入工作台。</p>
          {nav === 'settings' && settingsDirty && (
            <p className="rounded-lg bg-[var(--accent-danger-soft)] px-3 py-2 text-[var(--accent-danger)]">
              配置中心有未保存的修改，退出登录将丢失这些修改。
            </p>
          )}
        </div>
      </Modal>
    </div>
  );
}
