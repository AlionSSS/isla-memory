import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import type {
  BotOverviewResponse,
  BotRegistration,
  ChatSummary,
  DiskBotSummary,
  NavSection,
  OnboardingStatus,
  OneBotRuntimeStatus,
  SubjectSummary,
} from '../types.ts';
import { createDefaultProfilesState, type UrlAppState } from '../utils/urlState.ts';
import { useApiQuery } from './useApiQuery.ts';

export function useBots({
  authenticated,
  nav,
  urlStateRef,
  commitUrlState,
  onError,
}: {
  authenticated: boolean;
  nav: NavSection;
  urlStateRef: RefObject<UrlAppState>;
  commitUrlState: (
    updater: UrlAppState | ((prev: UrlAppState) => UrlAppState),
    options?: { replace?: boolean; nextEvidenceStack?: string[] },
  ) => void;
  onError?: (message: string) => void;
}) {
  const [bots, setBots] = useState<DiskBotSummary[]>([]);
  const botsRef = useRef(bots);
  botsRef.current = bots;
  const [robots, setRobots] = useState<BotRegistration[]>([]);
  const [onebotStatuses, setOnebotStatuses] = useState<OneBotRuntimeStatus[]>([]);
  const [onboarding, setOnboarding] = useState<OnboardingStatus | null>(null);
  const [botsLoading, setBotsLoading] = useState(false);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [selectedBot, setSelectedBot] = useState<DiskBotSummary | null>(null);
  const selectedBotRef = useRef(selectedBot);
  selectedBotRef.current = selectedBot;
  const [memoryRevision, setMemoryRevision] = useState(0);

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const syncSelectedBot = useCallback((bot: DiskBotSummary | null) => {
    selectedBotRef.current = bot;
    setSelectedBot(bot);
  }, []);

  const refreshBots = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent === true;
      if (!silent) {
        setBotsLoading(true);
        setBotsError(null);
      }
      try {
        const res = await apiFetch<{
          bots: DiskBotSummary[];
          robots?: BotRegistration[];
          onebotStatuses?: OneBotRuntimeStatus[];
          onboarding?: OnboardingStatus;
        }>('/bots');
        setBots(res.bots);
        setRobots(res.robots ?? []);
        setOnebotStatuses(res.onebotStatuses ?? []);
        setOnboarding(res.onboarding ?? null);
        botsRef.current = res.bots;
        const urlBotKey = urlStateRef.current.bot;
        const prevSelected = selectedBotRef.current;
        let picked: DiskBotSummary | null = null;
        if (urlBotKey) {
          picked = res.bots.find((b) => b.botId === urlBotKey) ?? null;
        }
        if (!picked && prevSelected) {
          picked = res.bots.find((b) => b.botId === prevSelected.botId) ?? null;
        }
        if (!picked) {
          picked = res.bots[0] ?? null;
        }
        setSelectedBot(picked);

        const resolvedKey = picked?.botId ?? null;
        if (resolvedKey && urlBotKey !== resolvedKey) {
          const invalidOldBot = Boolean(urlBotKey);
          commitUrlState(
            (prev) =>
              invalidOldBot
                ? {
                    ...prev,
                    bot: resolvedKey,
                    evidence: null,
                    memories: { ...prev.memories, chat: '', offset: 0 },
                    profiles: createDefaultProfilesState(),
                    graph: { ...prev.graph, chat: '', center: null, gid: '' },
                  }
                : { ...prev, bot: resolvedKey },
            invalidOldBot ? { replace: true, nextEvidenceStack: [] } : { replace: true },
          );
        } else if (!resolvedKey && urlBotKey && res.bots.length === 0) {
          commitUrlState((prev) => ({ ...prev, bot: null, evidence: null }), { replace: true, nextEvidenceStack: [] });
        }
      } catch (err) {
        const msg = getErrorMessage(err, '读取机器人列表失败');
        if (!silent) {
          setBotsError(msg);
          onErrorRef.current?.(msg);
        }
      } finally {
        if (!silent) setBotsLoading(false);
      }
    },
    [urlStateRef, commitUrlState],
  );

  useEffect(() => {
    if (authenticated) {
      void refreshBots();
    } else {
      setBots([]);
      setRobots([]);
      setOnebotStatuses([]);
      setOnboarding(null);
      setSelectedBot(null);
    }
  }, [authenticated, refreshBots]);

  const botContextKey = authenticated && selectedBot ? selectedBot.botId : null;
  const overviewQuery = useApiQuery<BotOverviewResponse>(
    botContextKey,
    async (signal) => {
      const bot = selectedBot!;
      return apiFetch<BotOverviewResponse>(botApiPath(bot, '/overview'), { signal });
    },
    {
      keepPreviousData: false,
      onError: (err) => {
        onErrorRef.current?.(`读取机器人指标失败: ${getErrorMessage(err)}`);
      },
    },
  );
  const botContextQuery = useApiQuery<{
    chats: ChatSummary[];
    subjects: SubjectSummary[];
  }>(
    botContextKey,
    async (signal) => {
      const bot = selectedBot!;
      const [chatsRes, subjectsRes] = await Promise.all([
        apiFetch<{ items: ChatSummary[] }>(botApiPath(bot, '/chats'), { signal }),
        apiFetch<{ items: SubjectSummary[] }>(botApiPath(bot, '/subjects'), { signal }),
      ]);
      return {
        chats: chatsRes.items,
        subjects: subjectsRes.items,
      };
    },
    {
      keepPreviousData: false,
      onError: (err) => {
        onErrorRef.current?.(`读取机器人上下文失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const reloadOverviewIfIdleRef = useRef(overviewQuery.reloadIfIdle);
  reloadOverviewIfIdleRef.current = overviewQuery.reloadIfIdle;
  const reloadBotContextIfIdleRef = useRef(botContextQuery.reloadIfIdle);
  reloadBotContextIfIdleRef.current = botContextQuery.reloadIfIdle;

  const prevNavRef = useRef(nav);
  useEffect(() => {
    const prevNav = prevNavRef.current;
    prevNavRef.current = nav;
    if (authenticated && nav === 'overview' && prevNav !== 'overview') {
      void refreshBots({ silent: true });
      void reloadOverviewIfIdleRef.current({ silent: true });
    }
  }, [authenticated, nav, refreshBots]);

  useEffect(() => {
    if (!authenticated || nav !== 'overview') return;
    const timer = window.setInterval(() => {
      void refreshBots({ silent: true });
      void reloadOverviewIfIdleRef.current({ silent: true });
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [authenticated, nav, refreshBots]);

  const reloadOverview = overviewQuery.reload;
  const reloadBotContext = useCallback(async () => {
    await Promise.all([overviewQuery.reload(), botContextQuery.reload()]);
  }, [overviewQuery.reload, botContextQuery.reload]);

  const handleMemoryMutated = useCallback(() => {
    setMemoryRevision((v) => v + 1);
    void reloadOverviewIfIdleRef.current({ silent: true });
    void reloadBotContextIfIdleRef.current();
  }, []);

  return {
    bots,
    botsRef,
    robots,
    onebotStatuses,
    onboarding,
    botsLoading,
    botsError,
    selectedBot,
    syncSelectedBot,
    refreshBots,
    overview: overviewQuery.data ?? null,
    chats: botContextQuery.data?.chats ?? [],
    subjects: botContextQuery.data?.subjects ?? [],
    overviewLoading: overviewQuery.loading,
    overviewError: overviewQuery.error,
    botContextLoaded: Boolean(botContextQuery.data),
    reloadOverview,
    reloadBotContext,
    memoryRevision,
    handleMemoryMutated,
  };
}
