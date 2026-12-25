import type { MemoryTab, NavSection } from '../types.ts';

export type ProfileScopeFilter = 'all' | 'dm' | `group:${string}`;

export interface UrlMemoriesState {
  tab: MemoryTab;
  chat: string;
  status: string;
  q: string;
  sort: 'time' | 'created_at';
  edited: boolean;
  recalled: boolean;
  offset: number;
}

export interface UrlProfilesState {
  mode: 'user' | 'group';
  uid: string;
  gid: string;
  scope: ProfileScopeFilter;
}

export interface UrlGraphState {
  layer: 'semantic' | 'interaction';
  view: 'canvas' | 'table';
  chat: string;
  status: string;
  center: string | null;
  hops: 1 | 2;
  gid: string;
}

export interface UrlSettingsState {
  scope: 'global' | 'bot' | 'security';
}

export interface UrlAppState {
  nav: NavSection;
  bot: string | null;
  evidence: string | null;
  memories: UrlMemoriesState;
  profiles: UrlProfilesState;
  graph: UrlGraphState;
  settings: UrlSettingsState;
}

const VALID_NAVS = new Set<NavSection>([
  'overview',
  'memories',
  'profiles',
  'graph',
  'recall',
  'pipeline',
  'settings',
]);

const VALID_MEMORY_TABS = new Set<MemoryTab>(['episodes', 'semantics', 'raw']);
const VALID_SEMANTIC_STATUSES = new Set(['confirmed', 'tentative', 'superseded', 'expired']);
const VALID_GRAPH_STATUSES = new Set(['confirmed', 'tentative']);

export function createDefaultMemoriesState(): UrlMemoriesState {
  return {
    tab: 'episodes',
    chat: '',
    status: '',
    q: '',
    sort: 'time',
    edited: false,
    recalled: true,
    offset: 0,
  };
}

export function createDefaultProfilesState(): UrlProfilesState {
  return {
    mode: 'user',
    uid: '',
    gid: '',
    scope: 'all',
  };
}

export function createDefaultGraphState(): UrlGraphState {
  return {
    layer: 'semantic',
    view: 'canvas',
    chat: '',
    status: 'confirmed',
    center: null,
    hops: 1,
    gid: '',
  };
}

export function createDefaultSettingsState(): UrlSettingsState {
  return {
    scope: 'global',
  };
}

export function createDefaultUrlState(): UrlAppState {
  return {
    nav: 'overview',
    bot: null,
    evidence: null,
    memories: createDefaultMemoriesState(),
    profiles: createDefaultProfilesState(),
    graph: createDefaultGraphState(),
    settings: createDefaultSettingsState(),
  };
}

function parseProfileScope(raw: string | null): ProfileScopeFilter {
  if (raw === 'dm') return 'dm';
  if (raw && raw.startsWith('group:') && raw.length > 'group:'.length) {
    return raw as `group:${string}`;
  }
  return 'all';
}

function parseNonNegativeInt(raw: string | null): number {
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

export function parseUrlState(search: string): UrlAppState {
  const params = new URLSearchParams(search);
  const defaults = createDefaultUrlState();

  const rawNav = params.get('nav') as NavSection | null;
  const nav: NavSection = rawNav && VALID_NAVS.has(rawNav) ? rawNav : 'overview';

  const bot = params.get('bot')?.trim() || null;
  const evidence = params.get('evidence')?.trim() || null;

  const memories = createDefaultMemoriesState();
  if (nav === 'memories') {
    const rawTab = params.get('tab') as MemoryTab | null;
    if (rawTab && VALID_MEMORY_TABS.has(rawTab)) memories.tab = rawTab;
    memories.chat = params.get('chat')?.trim() ?? '';
    const rawStatus = params.get('status')?.trim() ?? '';
    if (memories.tab === 'semantics' && VALID_SEMANTIC_STATUSES.has(rawStatus)) {
      memories.status = rawStatus;
    }
    memories.q = params.get('q') ?? '';
    if (params.get('sort') === 'created_at') memories.sort = 'created_at';
    if (params.get('edited') === '1') memories.edited = true;
    if (params.get('recalled') === '0') memories.recalled = false;
    memories.offset = parseNonNegativeInt(params.get('offset'));
  }

  const profiles = createDefaultProfilesState();
  if (nav === 'profiles') {
    if (params.get('pmode') === 'group') profiles.mode = 'group';
    profiles.uid = params.get('uid')?.trim() ?? '';
    profiles.gid = params.get('gid')?.trim() ?? '';
    profiles.scope = parseProfileScope(params.get('pscope'));
  }

  const graph = createDefaultGraphState();
  if (nav === 'graph') {
    if (params.get('layer') === 'interaction') graph.layer = 'interaction';
    if (params.get('gview') === 'table') graph.view = 'table';
    graph.chat = params.get('chat')?.trim() ?? '';
    const rawGraphStatus = params.get('status')?.trim();
    if (rawGraphStatus === 'all') {
      graph.status = '';
    } else if (rawGraphStatus && VALID_GRAPH_STATUSES.has(rawGraphStatus)) {
      graph.status = rawGraphStatus;
    }
    graph.center = params.get('center')?.trim() || null;
    if (params.get('hops') === '2') graph.hops = 2;
    graph.gid = params.get('gid')?.trim() ?? '';
  }

  const settings = createDefaultSettingsState();
  if (nav === 'settings') {
    const rawScope = params.get('sscope');
    if (rawScope === 'bot' || rawScope === 'security' || rawScope === 'global') {
      settings.scope = rawScope;
    }
  }

  return {
    ...defaults,
    nav,
    bot,
    evidence,
    memories,
    profiles,
    graph,
    settings,
  };
}

export function serializeUrlState(state: UrlAppState): string {
  const params = new URLSearchParams();

  if (state.nav !== 'overview') params.set('nav', state.nav);
  if (state.bot) params.set('bot', state.bot);

  if (state.nav === 'memories') {
    const m = state.memories;
    if (m.tab !== 'episodes') params.set('tab', m.tab);
    if (m.chat) params.set('chat', m.chat);
    if (m.tab === 'semantics' && m.status) params.set('status', m.status);
    if (m.q) params.set('q', m.q);
    if (m.tab !== 'raw' && m.sort !== 'time') params.set('sort', m.sort);
    if (m.tab !== 'raw' && m.edited) params.set('edited', '1');
    if (m.tab === 'raw' && !m.recalled) params.set('recalled', '0');
    if (m.offset > 0) params.set('offset', String(m.offset));
  } else if (state.nav === 'profiles') {
    const p = state.profiles;
    if (p.mode !== 'user') params.set('pmode', p.mode);
    if (p.mode === 'user') {
      if (p.uid) params.set('uid', p.uid);
      if (p.scope !== 'all') params.set('pscope', p.scope);
    } else if (p.gid) {
      params.set('gid', p.gid);
    }
  } else if (state.nav === 'graph') {
    const g = state.graph;
    if (g.layer !== 'semantic') params.set('layer', g.layer);
    if (g.view !== 'canvas') params.set('gview', g.view);
    if (g.layer === 'semantic') {
      if (g.chat) params.set('chat', g.chat);
      if (g.status === '') params.set('status', 'all');
      else if (g.status !== 'confirmed') params.set('status', g.status);
      if (g.center) {
        params.set('center', g.center);
        if (g.hops === 2) params.set('hops', '2');
      }
    } else if (g.gid) {
      params.set('gid', g.gid);
    }
  } else if (state.nav === 'settings') {
    if (state.settings.scope !== 'global') {
      params.set('sscope', state.settings.scope);
    }
  }

  if (state.evidence) params.set('evidence', state.evidence);

  const str = params.toString();
  return str ? `?${str}` : '';
}

export function buildHrefWithSearch(search: string): string {
  return `${window.location.pathname}${search}${window.location.hash}`;
}

function sameShallowObject<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a) as Array<keyof T>;
  const keysB = Object.keys(b) as Array<keyof T>;
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.is(a[k], b[k]));
}

export function sameUrlAppState(a: UrlAppState, b: UrlAppState): boolean {
  if (a === b) return true;
  return (
    a.nav === b.nav &&
    a.bot === b.bot &&
    a.evidence === b.evidence &&
    sameShallowObject(a.memories, b.memories) &&
    sameShallowObject(a.profiles, b.profiles) &&
    sameShallowObject(a.graph, b.graph) &&
    sameShallowObject(a.settings, b.settings)
  );
}

export interface UrlCommitPlan {
  shouldUpdateState: boolean;
  shouldUpdateStack: boolean;
  shouldUpdateHistory: boolean;
  nextSearch: string;
}

export function planUrlStateCommit(params: {
  prev: UrlAppState;
  next: UrlAppState;
  prevStack: string[];
  nextStack: string[];
  currentLocationSearch: string;
}): UrlCommitPlan {
  const { prev, next, prevStack, nextStack, currentLocationSearch } = params;
  const prevSearch = serializeUrlState(prev);
  const nextSearch = serializeUrlState(next);
  const searchChanged = nextSearch !== prevSearch;
  const stackChanged =
    prevStack.length !== nextStack.length || prevStack.some((v, i) => v !== nextStack[i]);
  const stateChanged = !sameUrlAppState(prev, next);
  const shouldUpdateHistory = searchChanged || stackChanged || currentLocationSearch !== nextSearch;
  return {
    shouldUpdateState: stateChanged,
    shouldUpdateStack: stackChanged,
    shouldUpdateHistory,
    nextSearch,
  };
}
