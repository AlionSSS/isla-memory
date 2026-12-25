/**
 * Authoritative Admin HTTP DTO contract shared between Core admin-ops / admin-routes
 * and WebUI (`webui/src/types.ts`).
 *
 * Imports only `../types.js` (zero Node/DOM/native dependencies) so `webui/tsconfig.json`
 * can import it via `import type` cleanly, while backend functions and routes annotate their
 * return values against these exact interfaces for bidirectional compile-time verification.
 */

import type {
  BotRegistration as CoreBotRegistration,
  EpisodeOutcome,
  EpisodeRecord,
  EpisodeScopeType,
  ForgetResult,
  GroupTopology,
  MemoryScopeType,
  OneBotConnectionMode,
  RawEventType,
  ResolvedBotIdentity,
  Scope,
  SearchMemoryItem,
  SemanticCategory,
  SemanticFacet,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SemanticOrigin,
  SemanticRecord,
  SemanticStatus,
  SemanticTemporalType,
  UserProfileSubCategory,
} from '../types.js';

export type {
  EpisodeOutcome,
  EpisodeRecord,
  EpisodeScopeType,
  GroupTopology,
  MemoryScopeType,
  OneBotConnectionMode,
  RawEventType,
  ResolvedBotIdentity,
  Scope,
  SearchMemoryItem,
  SemanticCategory,
  SemanticFacet,
  SemanticGraphNodeType,
  SemanticGraphRelationType,
  SemanticOrigin,
  SemanticRecord,
  SemanticStatus,
  SemanticTemporalType,
  UserProfileSubCategory,
};

export type BotRef = ResolvedBotIdentity;

export interface DiskBotSummary {
  readonly botId: string;
  /** Null for a memory directory left on disk by a robot that is no longer registered. */
  readonly platform: string | null;
  readonly accountId: string | null;
  readonly registered: boolean;
  /** Social nickname (`botName`) the robot renders itself with; null when never set. */
  readonly botName: string | null;
  readonly state: 'running' | 'idle';
  readonly lastActiveAt: number | null;
  readonly dbBytes: number;
  readonly dbUpdatedAt: number;
  readonly lockedExternally: boolean;
}

export interface SecretMask {
  readonly configured: boolean;
  readonly hint: string | null;
}

export interface BotOneBotConfigView {
  readonly mode: OneBotConnectionMode;
  readonly url: string;
  readonly accessToken: string;
  readonly accessTokenMask: SecretMask;
  readonly heartbeatTimeoutMs: number;
}

export interface BotRegistrationView extends Omit<CoreBotRegistration, 'onebot'> {
  readonly onebot?: BotOneBotConfigView;
}

export type OneBotConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'disconnected';

export interface OneBotRuntimeStatus {
  readonly botId: string;
  readonly mode: OneBotConnectionMode;
  readonly status: OneBotConnectionStatus;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
  readonly connectedAt: number | null;
}

export interface BotOneBotResponse {
  readonly botId: string;
  readonly platform: string;
  readonly accountId: string;
  readonly onebot: BotOneBotConfigView;
  readonly status: OneBotRuntimeStatus;
  readonly reversePath: string;
}

export interface ChatSummary {
  readonly scope: Scope;
  readonly chatId: string;
  readonly title: string | null;
  readonly rawCount: number;
  readonly lastMessageAt: number;
  readonly episodeCount: number;
  readonly semanticCount: number;
  readonly tentativeCount: number;
  readonly collectEnabled: boolean;
  readonly lastExtractAt: number;
  readonly skippedCount: number;
  readonly pendingRawRows: number;
  readonly lastReflectedAt: number;
}

export interface SubjectSummary {
  readonly userId: string;
  readonly displayName: string;
  readonly semanticCount: number;
  readonly tentativeCount: number;
  readonly paused: boolean;
  readonly dmSyncEnabled: boolean;
}

export interface EpisodeItem extends EpisodeRecord {
  readonly chatTitle?: string | null;
}

export interface SemanticItem extends SemanticRecord {
  readonly chatTitle?: string | null;
}

export interface RawMessageItem {
  readonly scope?: Scope;
  readonly chatId?: string;
  readonly messageId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly content: string;
  readonly isSelf: boolean;
  readonly timestamp: number;
  readonly senderRole?: string | null;
  readonly replyToId?: string | null;
  readonly eventType?: RawEventType;
  readonly noticeEvent?: string | null;
  readonly recalled: boolean;
  readonly imageCount?: number;
}

export interface ContextMessageItem extends RawMessageItem {
  readonly linkedEpisode?: { readonly id: string; readonly topic: string } | null;
}

export type EvidenceInspection =
  | {
      readonly kind: 'episode';
      readonly episode: EpisodeItem;
      readonly rawMessages: readonly RawMessageItem[];
      readonly contextMessages?: readonly ContextMessageItem[];
      readonly derivedSemantics: readonly SemanticItem[];
    }
  | {
      readonly kind: 'semantic';
      readonly semantic: SemanticItem;
      readonly supportingEpisodes: readonly EpisodeItem[];
      readonly rawMessages: readonly RawMessageItem[];
      readonly versionChain: {
        readonly predecessors: readonly SemanticItem[];
        readonly successors: readonly SemanticItem[];
      };
    };

export interface WorkerStatus {
  readonly running: boolean;
  readonly stopped: boolean;
  readonly retries: ReadonlyArray<{ readonly key: string; readonly attempts: number; readonly after: number }>;
}

export interface BotOverviewResponse {
  readonly bot: BotRef;
  readonly storage: {
    readonly dbBytes: number;
    readonly walBytes: number;
    readonly retention: { readonly rowCount: number; readonly expiredThrough: number };
  };
  readonly counts: {
    readonly rawEpisodes: { readonly total: number; readonly recalled: number };
    readonly episodes: {
      readonly total: number;
      readonly pendingSemantic: number;
      readonly lowSalience: number;
      readonly edited: number;
    };
    readonly semantics: {
      readonly confirmed: number;
      readonly tentative: number;
      readonly superseded: number;
      readonly expired: number;
      readonly edited: number;
      readonly manual: number;
    };
    readonly graphs: {
      readonly semanticNodes: number;
      readonly semanticEdgesConfirmed: number;
      readonly semanticEdgesTentative: number;
      readonly interactionNodes: number;
      readonly interactionEdges: number;
    };
  };
  readonly quota: { readonly usedToday: number; readonly dailyMax: number };
  readonly extraction: {
    readonly totalSkipped: number;
    readonly lastExtractAt: number;
    readonly pendingRawRows: number;
    readonly workers: {
      readonly episode: WorkerStatus;
      readonly semantic: WorkerStatus;
      readonly reflection: WorkerStatus;
    };
  };
  readonly vectors: {
    readonly activeGeneration: number | null;
    readonly pendingGeneration: number | null;
    readonly activeFingerprint: string | null;
    readonly pendingFingerprint: string | null;
    readonly working: boolean;
    readonly failures: number;
    readonly sourceSeq: number;
    readonly journalSeq: number;
    readonly journalActive: boolean;
    readonly annCheckpoint: number;
    readonly totalEntries: number;
    readonly usearch: {
      readonly loadMs: number | null;
      readonly firstScanMs: number | null;
      readonly loadFailed: boolean;
    };
    readonly ann: {
      readonly enabled: boolean;
      readonly degraded: boolean;
      readonly consecutiveFailures: number;
      readonly activeFile?: string | undefined;
      readonly recoveryReason?: string | undefined;
    };
    readonly overlayPressure: {
      readonly baseSequence: number;
      readonly deltaKeys: number;
      readonly journalEntries: number;
    } | null;
    readonly shouldDeferDerivedWrites: boolean;
  };
}

export interface SemanticGraphResponse {
  readonly nodes: ReadonlyArray<{
    readonly id: string;
    readonly scopeType: EpisodeScopeType;
    readonly chatId: string;
    readonly nodeType: SemanticGraphNodeType;
    readonly canonicalKey: string;
    readonly name: string;
    readonly degree: number;
  }>;
  readonly edges: ReadonlyArray<{
    readonly id: string;
    readonly scopeType: EpisodeScopeType;
    readonly chatId: string;
    readonly sourceNodeId: string;
    readonly targetNodeId: string;
    readonly relationType: SemanticGraphRelationType;
    readonly label: string;
    readonly status: SemanticStatus;
    readonly evidenceCount: number;
    readonly lastSupportedAt: number;
    readonly sourceEpisodeIds: readonly string[];
  }>;
  readonly totalNodes: number;
  readonly totalEdges: number;
  readonly truncated: boolean;
}

export type GroupTopologyResponse = Pick<
  GroupTopology,
  'members' | 'communities' | 'edges' | 'modularity' | 'truncated'
>;

export interface DiagnosticRecallResponse {
  readonly items: readonly SearchMemoryItem[];
  readonly diagnostics: {
    readonly retrievalMode: 'hybrid' | 'fts';
    readonly vectorRoute: string;
    readonly vectorCandidateCount: number;
    readonly vectorGeneration: number | null;
    readonly annReason: string | null;
    readonly rerankerUsed: boolean;
    readonly anchorGateTriggered: boolean;
    readonly chatReadable: boolean;
    readonly breakdowns: ReadonlyArray<{
      readonly id: string;
      readonly type: 'episodic' | 'semantic';
      readonly ftsBestRank: number | null;
      readonly ftsRrfScore: number;
      readonly vectorBestRank: number | null;
      readonly vectorBestCosine: number | null;
      readonly vectorRrfScore: number;
      readonly rrfScore: number;
      readonly cooccurrenceBoost: number;
      readonly recencyFactor: number;
      readonly salienceFactor: number;
      readonly stage1Score: number;
      readonly rerankScore: number | null;
      readonly finalScore: number;
      readonly matchedKeywordCount: number;
    }>;
    readonly filteredCandidates: ReadonlyArray<{
      readonly id: string;
      readonly type: 'semantic';
      readonly category: SemanticCategory;
      readonly subCategory: UserProfileSubCategory | null;
      readonly scopeType: MemoryScopeType;
      readonly chatId: string;
      readonly status: string;
      readonly content: string;
      readonly reason: string;
    }>;
  };
}

export interface UserProfileScopeGroup {
  readonly groupId: string;
  readonly name: string | null;
  readonly itemCount: number;
  readonly lastSupportedAt: number;
}

export interface UserProfileDmSync {
  readonly groupId: string;
  readonly enabled: boolean;
  readonly updatedAt: number;
}

export interface UserProfileScopeGrant {
  readonly id: string;
  readonly sourceScopeType: 'dm' | 'group_member';
  readonly sourceGroupId: string | null;
  readonly subCategory: '*' | UserProfileSubCategory;
  readonly targetGroupId: string;
  readonly createdAt?: number;
}

export interface UserProfileExclusion {
  readonly semanticId: string;
  readonly targetGroupId: string;
  readonly content: string;
  readonly createdAt?: number;
}

export interface UserProfileOverview {
  readonly userId: string;
  readonly displayName: string;
  readonly paused: boolean;
  readonly items: readonly SemanticItem[];
  readonly groupScopes: readonly UserProfileScopeGroup[];
  readonly dmSync: readonly UserProfileDmSync[];
  readonly scopeGrants: readonly UserProfileScopeGrant[];
  readonly exclusions: readonly UserProfileExclusion[];
}

export interface GroupContextMember {
  readonly userId: string;
  readonly displayName: string;
  readonly updatedAt: number;
  readonly profileCount: number;
}

export interface GroupContextOverview {
  readonly groupId: string;
  readonly title: string | null;
  readonly collectEnabled: boolean;
  readonly items: readonly SemanticItem[];
  readonly members: readonly GroupContextMember[];
}

export interface PipelineCursor {
  readonly scope: Scope;
  readonly chatId: string;
  readonly title: string | null;
  readonly lastExtractedRowid: number;
  readonly lastExtractAt: number;
  readonly skippedCount: number;
  readonly pendingRawRows: number;
  readonly pendingEpisodes: number;
  readonly lastReflectedAt: number;
  readonly lastReflectedEpisodeRowid: number;
}

export interface PipelineResponse {
  readonly quota: { readonly usedToday: number; readonly dailyMax: number };
  readonly workers: {
    readonly episode: WorkerStatus;
    readonly semantic: WorkerStatus;
    readonly reflection: WorkerStatus;
    readonly vectors: {
      readonly activeGeneration: number | null;
      readonly pendingGeneration: number | null;
      readonly working: boolean;
      readonly failures: number;
    };
    readonly ann: {
      readonly enabled: boolean;
      readonly degraded: boolean;
      readonly activeFile?: string | undefined;
      readonly recoveryReason?: string | undefined;
    } | null;
  };
  readonly cursors: readonly PipelineCursor[];
}

export interface OnnxEmbeddingModelOption {
  readonly id: string;
  readonly label: string;
  readonly dimensions: number;
  readonly pooling: 'cls' | 'mean';
  readonly modelDir: string;
  readonly downloaded: boolean;
}

export interface ModelDownloadState {
  readonly id: string;
  readonly status: 'downloading' | 'done' | 'error';
  readonly file: string | null;
  readonly received: number;
  readonly total: number;
  readonly error?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface OnboardingStatus {
  readonly hasRobot: boolean;
  readonly hasOneBotConfigured: boolean;
  readonly hasExtractorLlm: boolean;
  readonly hasHostToken: boolean;
}

export interface BotsOverviewListResponse {
  readonly dataDir: string;
  readonly bots: readonly DiskBotSummary[];
  readonly robots: readonly BotRegistrationView[];
  readonly onebotStatuses: readonly OneBotRuntimeStatus[];
  readonly onboarding: OnboardingStatus;
}

export interface ConfigResponse {
  readonly globalFile: Record<string, unknown>;
  readonly onnxPackageAvailable?: boolean;
  readonly onnxModels?: readonly OnnxEmbeddingModelOption[];
  readonly bot?: BotRef;
  readonly botFileOverride?: Record<string, unknown>;
  readonly effectiveConfig?: Record<string, unknown>;
  readonly inheritedConfig?: Record<string, unknown>;
}

export type ForgetPreviewResult = ForgetResult;

export interface HostTokenRecord {
  readonly id: string;
  readonly name: string;
  readonly token: string;
  readonly botIds: '*' | readonly string[];
  readonly createdAt: string;
  readonly disabledAt: string | null;
}

export interface HostTokensResponse {
  readonly tokens: readonly HostTokenRecord[];
}
