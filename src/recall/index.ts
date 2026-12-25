import type Database from 'better-sqlite3';
import type { BotAccess } from '../common/access.js';
import type { createSocialGraph } from '../social/social-graph.js';
import type {
  AccessContext,
  GroupInteractions,
  GroupTopology,
  GroupTopologyOptions,
  MemoryCoreConfig,
} from '../types.js';
import type { VectorRetrieval } from '../vectors/index.js';
import { createMemberDisplay } from './member-display.js';
import { createProfileRecall } from './profile-recall.js';
import { createMemorySearch } from './search.js';
import { createSocialRecall } from './social-recall.js';
import { createTurnContext } from './turn-context.js';
import type { RawEpisodeReader } from './turn-context.js';

export type { RawEpisodeReader } from './turn-context.js';

export interface RecallDeps {
  readonly db: Database.Database;
  readonly access: BotAccess;
  readonly getConfig: () => MemoryCoreConfig;
  readonly graph: ReturnType<typeof createSocialGraph>;
  readonly vectorRetrieval: VectorRetrieval;
  readonly rawEpisodes: RawEpisodeReader;
  readonly getClosingSignal: () => AbortSignal;
  readonly getRerankerEpochSignal: () => AbortSignal;
}

export function createRecall(params: RecallDeps) {
  const { db, access, getConfig, graph, vectorRetrieval, rawEpisodes, getClosingSignal, getRerankerEpochSignal } = params;

  const memberDisplay = createMemberDisplay(db, access);
  const profileRecall = createProfileRecall({ db, access, getConfig, memberDisplay });
  const memorySearch = createMemorySearch({
    db,
    access,
    getConfig,
    vectorRetrieval,
    getClosingSignal,
    getRerankerEpochSignal,
  });
  const socialRecall = createSocialRecall({ db, access, getConfig, graph, memberDisplay });
  const turnContext = createTurnContext({
    access,
    rawEpisodes,
    profileRecall,
    searchRanked: memorySearch.searchRanked,
  });

  function getGroupInteractions(ctx: AccessContext): GroupInteractions {
    access.authorize(ctx, 'read_memory');
    if (ctx.messageType !== 'group' || !access.isChatReadable(ctx)) {
      return { interactions: [], sources: [], truncated: false };
    }
    return graph.read(ctx.chatId, ctx.requesterId, Date.now());
  }

  function getGroupTopology(ctx: AccessContext, options: GroupTopologyOptions = {}): GroupTopology {
    access.authorize(ctx, 'read_memory');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Invalid group topology options');
    }
    const maxMembers = options.maxMembers ?? 32;
    const maxEvidence = options.maxEvidence ?? 400;
    if (!Number.isSafeInteger(maxMembers) || maxMembers < 1 || maxMembers > 128) {
      throw new RangeError('maxMembers must be an integer between 1 and 128');
    }
    if (!Number.isSafeInteger(maxEvidence) || maxEvidence < 1 || maxEvidence > 1024) {
      throw new RangeError('maxEvidence must be an integer between 1 and 1024');
    }
    if (ctx.messageType !== 'group' || !access.isChatReadable(ctx)) {
      return { members: [], communities: [], edges: [], modularity: 0, sources: [], truncated: false };
    }
    return graph.readTopology(ctx.chatId, Date.now(), { maxMembers, maxEvidence });
  }

  return {
    getSessionContext: profileRecall.getSessionContext,
    getUserProfile: profileRecall.getUserProfile,
    searchMemory: memorySearch.searchMemory,
    diagnosticSearch: memorySearch.diagnosticSearch,
    inspectSocialContext: socialRecall.inspectSocialContext,
    prepareTurnContext: turnContext.prepareTurnContext,
    getGroupInteractions,
    getGroupTopology,
  };
}
