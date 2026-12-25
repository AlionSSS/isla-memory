import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import type { DiskBotSummary, MemoryTab, NavSection } from '../types.ts';
import {
  buildHrefWithSearch,
  createDefaultMemoriesState,
  createDefaultProfilesState,
  parseUrlState,
  planUrlStateCommit,
  serializeUrlState,
  type UrlAppState,
  type UrlGraphState,
  type UrlMemoriesState,
  type UrlProfilesState,
  type UrlSettingsState,
} from '../utils/urlState.ts';

function readInitialEvidenceStack(initialUrl: UrlAppState): string[] {
  const historyState = window.history.state as { evidenceStack?: unknown } | null;
  if (
    historyState &&
    Array.isArray(historyState.evidenceStack) &&
    historyState.evidenceStack.every((v): v is string => typeof v === 'string' && v.length > 0)
  ) {
    const stack = historyState.evidenceStack;
    if (!initialUrl.evidence && stack.length === 0) return [];
    if (initialUrl.evidence && stack[stack.length - 1] === initialUrl.evidence) return stack;
  }
  return initialUrl.evidence ? [initialUrl.evidence] : [];
}

export function useUrlNavigation({
  settingsDirty,
  settingsDirtyRef,
  botsRef,
  onSyncSelectedBot,
}: {
  settingsDirty: boolean;
  settingsDirtyRef: RefObject<boolean>;
  botsRef: RefObject<DiskBotSummary[]>;
  onSyncSelectedBot: (bot: DiskBotSummary | null) => void;
}) {
  const [urlState, setUrlState] = useState<UrlAppState>(() => parseUrlState(window.location.search));
  const [evidenceStack, setEvidenceStack] = useState<string[]>(() =>
    readInitialEvidenceStack(parseUrlState(window.location.search)),
  );
  const urlStateRef = useRef(urlState);
  urlStateRef.current = urlState;
  const evidenceStackRef = useRef(evidenceStack);
  evidenceStackRef.current = evidenceStack;
  const onSyncSelectedBotRef = useRef(onSyncSelectedBot);
  onSyncSelectedBotRef.current = onSyncSelectedBot;

  const nav = urlState.nav;

  const commitUrlState = useCallback(
    (
      updater: UrlAppState | ((prev: UrlAppState) => UrlAppState),
      options?: { replace?: boolean; nextEvidenceStack?: string[] },
    ) => {
      const prev = urlStateRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      const prevStack = evidenceStackRef.current;
      const nextStack =
        options?.nextEvidenceStack ??
        (next.evidence ? (prevStack[prevStack.length - 1] === next.evidence ? prevStack : [next.evidence]) : []);

      const plan = planUrlStateCommit({
        prev,
        next,
        prevStack,
        nextStack,
        currentLocationSearch: window.location.search,
      });
      if (!plan.shouldUpdateState && !plan.shouldUpdateStack && !plan.shouldUpdateHistory) return;

      urlStateRef.current = next;
      evidenceStackRef.current = nextStack;
      if (plan.shouldUpdateState) setUrlState(next);
      if (plan.shouldUpdateStack) setEvidenceStack(nextStack);

      if (plan.shouldUpdateHistory) {
        const method = options?.replace ? 'replaceState' : 'pushState';
        window.history[method]({ evidenceStack: nextStack }, '', buildHrefWithSearch(plan.nextSearch));
      }
    },
    [],
  );

  useEffect(() => {
    const onPopState = (e: PopStateEvent) => {
      const next = parseUrlState(window.location.search);
      const curr = urlStateRef.current;
      const leavesSettings =
        curr.nav === 'settings' &&
        settingsDirtyRef.current &&
        (next.nav !== 'settings' || next.bot !== curr.bot || next.settings.scope !== curr.settings.scope);

      if (leavesSettings && !window.confirm('配置中心有未保存的修改，离开或切换将丢失这些修改，确定继续吗？')) {
        window.history.pushState(
          { evidenceStack: evidenceStackRef.current },
          '',
          buildHrefWithSearch(serializeUrlState(curr)),
        );
        return;
      }

      const rawState = e.state as { evidenceStack?: unknown } | null;
      let nextStack: string[] = next.evidence ? [next.evidence] : [];
      if (
        rawState &&
        Array.isArray(rawState.evidenceStack) &&
        rawState.evidenceStack.every((v): v is string => typeof v === 'string' && v.length > 0)
      ) {
        const candidate = rawState.evidenceStack;
        if (
          (!next.evidence && candidate.length === 0) ||
          (next.evidence && candidate[candidate.length - 1] === next.evidence)
        ) {
          nextStack = candidate;
        }
      }

      if (next.bot !== curr.bot) {
        const matched = next.bot ? (botsRef.current.find((b) => b.botId === next.bot) ?? null) : null;
        onSyncSelectedBotRef.current(matched);
      }

      urlStateRef.current = next;
      evidenceStackRef.current = nextStack;
      setUrlState(next);
      setEvidenceStack(nextStack);
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [botsRef, settingsDirtyRef]);

  const confirmLeaveSettings = useCallback(
    (message: string) => {
      if (nav !== 'settings' || !settingsDirty) return true;
      return window.confirm(message);
    },
    [nav, settingsDirty],
  );

  const selectBotUrl = useCallback(
    (bot: DiskBotSummary | null) => {
      const nextKey = bot?.botId ?? null;
      commitUrlState(
        (prev) => {
          if (prev.bot === nextKey) return prev;
          return {
            ...prev,
            bot: nextKey,
            evidence: null,
            memories: { ...prev.memories, chat: '', offset: 0 },
            profiles: createDefaultProfilesState(),
            graph: { ...prev.graph, chat: '', center: null, gid: '' },
          };
        },
        { nextEvidenceStack: [] },
      );
    },
    [commitUrlState],
  );

  const navigateSection = useCallback(
    (section: NavSection) => {
      if (
        section !== nav &&
        !confirmLeaveSettings('配置中心有未保存的修改，离开当前页面将丢失这些修改，确定继续吗？')
      ) {
        return;
      }
      commitUrlState((prev) => ({ ...prev, nav: section }));
    },
    [nav, confirmLeaveSettings, commitUrlState],
  );

  const openMemoriesTab = useCallback(
    (tab: MemoryTab, status?: string) => {
      if (
        nav !== 'memories' &&
        !confirmLeaveSettings('配置中心有未保存的修改，离开当前页面将丢失这些修改，确定继续吗？')
      ) {
        return;
      }
      commitUrlState((prev) => ({
        ...prev,
        nav: 'memories',
        memories: { ...createDefaultMemoriesState(), tab, status: status ?? '' },
      }));
    },
    [nav, confirmLeaveSettings, commitUrlState],
  );

  const updateMemoriesParams = useCallback(
    (patch: Partial<UrlMemoriesState>, options?: { replace?: boolean }) => {
      commitUrlState((prev) => ({ ...prev, memories: { ...prev.memories, ...patch } }), options);
    },
    [commitUrlState],
  );

  const updateProfilesParams = useCallback(
    (patch: Partial<UrlProfilesState>, options?: { replace?: boolean }) => {
      commitUrlState((prev) => ({ ...prev, profiles: { ...prev.profiles, ...patch } }), options);
    },
    [commitUrlState],
  );

  const updateGraphParams = useCallback(
    (patch: Partial<UrlGraphState>, options?: { replace?: boolean }) => {
      commitUrlState((prev) => ({ ...prev, graph: { ...prev.graph, ...patch } }), options);
    },
    [commitUrlState],
  );

  const updateSettingsParams = useCallback(
    (patch: Partial<UrlSettingsState>, options?: { replace?: boolean }) => {
      commitUrlState((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }), options);
    },
    [commitUrlState],
  );

  const openSettingsScope = useCallback(
    (scope: 'global' | 'security') => {
      if (
        nav !== 'settings' &&
        !confirmLeaveSettings('配置中心有未保存的修改，离开当前页面将丢失这些修改，确定继续吗？')
      ) {
        return;
      }
      commitUrlState((prev) => ({
        ...prev,
        nav: 'settings',
        settings: { ...prev.settings, scope },
      }));
    },
    [nav, confirmLeaveSettings, commitUrlState],
  );

  const openBotSettings = useCallback(
    (botId: string) => {
      const matched = botsRef.current.find((b) => b.botId === botId) ?? null;
      if (matched) {
        onSyncSelectedBotRef.current(matched);
      }
      commitUrlState((prev) => ({
        ...prev,
        nav: 'settings',
        bot: matched?.botId ?? prev.bot,
        settings: { ...prev.settings, scope: 'bot' },
      }));
    },
    [botsRef, commitUrlState],
  );

  const openEvidence = useCallback(
    (id: string) => {
      const stack = evidenceStackRef.current;
      if (stack[stack.length - 1] === id && urlStateRef.current.evidence === id) return;
      commitUrlState((prev) => ({ ...prev, evidence: id }), { nextEvidenceStack: [id] });
    },
    [commitUrlState],
  );

  const drillEvidence = useCallback(
    (id: string) => {
      const stack = evidenceStackRef.current;
      if (stack[stack.length - 1] === id) return;
      const nextStack = [...stack, id];
      commitUrlState((prev) => ({ ...prev, evidence: id }), { replace: true, nextEvidenceStack: nextStack });
    },
    [commitUrlState],
  );

  const backEvidence = useCallback(() => {
    const stack = evidenceStackRef.current;
    if (stack.length <= 1) {
      commitUrlState((prev) => ({ ...prev, evidence: null }), { nextEvidenceStack: [] });
      return;
    }
    const nextStack = stack.slice(0, -1);
    const prevId = nextStack[nextStack.length - 1]!;
    commitUrlState((prev) => ({ ...prev, evidence: prevId }), { replace: true, nextEvidenceStack: nextStack });
  }, [commitUrlState]);

  const jumpEvidenceStack = useCallback(
    (index: number) => {
      const stack = evidenceStackRef.current;
      if (index < 0 || index >= stack.length - 1) return;
      const nextStack = stack.slice(0, index + 1);
      const target = nextStack[nextStack.length - 1]!;
      commitUrlState((prev) => ({ ...prev, evidence: target }), { replace: true, nextEvidenceStack: nextStack });
    },
    [commitUrlState],
  );

  const closeEvidence = useCallback(() => {
    if (!urlStateRef.current.evidence && evidenceStackRef.current.length === 0) return;
    commitUrlState((prev) => ({ ...prev, evidence: null }), { nextEvidenceStack: [] });
  }, [commitUrlState]);

  const openChatMemories = useCallback(
    (chatKey: string) => {
      if (
        nav !== 'memories' &&
        !confirmLeaveSettings('配置中心有未保存的修改，离开当前页面将丢失这些修改，确定继续吗？')
      ) {
        return;
      }
      commitUrlState((prev) => ({
        ...prev,
        nav: 'memories',
        memories: { ...createDefaultMemoriesState(), chat: chatKey },
      }));
    },
    [nav, confirmLeaveSettings, commitUrlState],
  );

  const openProfile = useCallback(
    (kind: 'user' | 'group', id: string) => {
      if (
        nav !== 'profiles' &&
        !confirmLeaveSettings('配置中心有未保存的修改，离开当前页面将丢失这些修改，确定继续吗？')
      ) {
        return;
      }
      commitUrlState((prev) => ({
        ...prev,
        nav: 'profiles',
        profiles: {
          ...createDefaultProfilesState(),
          mode: kind,
          uid: kind === 'user' ? id : prev.profiles.uid,
          gid: kind === 'group' ? id : prev.profiles.gid,
        },
      }));
    },
    [nav, confirmLeaveSettings, commitUrlState],
  );

  return {
    urlState,
    urlStateRef,
    nav,
    evidenceStack,
    commitUrlState,
    confirmLeaveSettings,
    selectBotUrl,
    navigateSection,
    openMemoriesTab,
    updateMemoriesParams,
    updateProfilesParams,
    updateGraphParams,
    updateSettingsParams,
    openSettingsScope,
    openBotSettings,
    openEvidence,
    drillEvidence,
    backEvidence,
    jumpEvidenceStack,
    closeEvidence,
    openChatMemories,
    openProfile,
  };
}
