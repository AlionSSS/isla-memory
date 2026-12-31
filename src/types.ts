export type Scope = 'private' | 'group';
export type OneBotId = string | number;
export type SenderRole = 'owner' | 'admin' | 'member';
export type RawEventType = 'msg' | 'notice';
export type NoticeEventType = 'group_ban' | 'group_increase' | 'group_decrease' | 'group_admin' | 'essence' | 'poke';
export type InteractionSignalType = 'at' | 'reply' | 'natural_address' | 'ping_pong' | 'poke';
export type MemoryScopeType = 'dm' | 'group_member' | 'group';
export type EpisodeScopeType = 'dm' | 'group';
export type EpisodeOutcome = 'resolved' | 'ongoing' | 'open_question' | 'casual';
export type SemanticCategory = 'user_profile' | 'group_context' | 'domain_fact';
export type UserProfileSubCategory = 'identity' | 'personal_fact' | 'preference';
export type SemanticFacet =
  | 'real_name'
  | 'alias'
  | 'group_role'
  | 'gender'
  | 'occupation'
  | 'location'
  | 'timezone'
  | 'birthday'
  | 'external_account'
  | 'comm_style'
  | 'routine'
  | 'group_purpose'
  | 'group_rule'
  | 'group_vibe';
export type SemanticStatus = 'confirmed' | 'tentative' | 'superseded' | 'expired';
export type SemanticOrigin = 'auto' | 'manual';
export type SemanticTemporalType = 'permanent' | 'transient';
export type SemanticCertainty = 'explicit' | 'inferred';
export type SemanticGraphNodeType = 'User' | 'Group' | 'Entity' | 'Role';
export type SemanticGraphRelationType =
  | 'RELATED_TO'
  | 'REPORTS_TO'
  | 'COLLABORATES_WITH'
  | 'HAS_ROLE'
  | 'OWNS'
  | 'PARTICIPATES_IN'
  | 'DEPENDS_ON'
  | 'PART_OF';

export interface SemanticRecord {
  readonly id: string;
  readonly scopeType: MemoryScopeType;
  readonly chatId: string;
  readonly subjectId: string | null;
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly facet: SemanticFacet | null;
  readonly content: string;
  readonly status: SemanticStatus;
  readonly origin: SemanticOrigin;
  readonly temporalType: SemanticTemporalType;
  readonly validUntil: number | null;
  readonly evidenceCount: number;
  readonly lastEvidenceDay: string | null;
  readonly tentativeExpiresAt: number | null;
  readonly predecessorId: string | null;
  readonly supersededBy: string | null;
  readonly recallCount: number;
  readonly createdAt: number;
  readonly lastSupportedAt: number;
  readonly editedAt: number | null;
  readonly updatedAt: number;
}

export interface ReflectionConfig {
  /** Whether periodic global reflection is enabled (default true). */
  readonly enabled?: boolean;
  /** Interval in days between global reflection passes per active chat (default 7, range 1..90). */
  readonly intervalDays?: number;
  /** Maximum episodes processed per reflection chunk for busy chats (default 100, range 10..500). */
  readonly maxEpisodesPerChunk?: number;
  /** Background poll interval in ms to check due chats (default 60_000, range 1_000..86_400_000). */
  readonly pollIntervalMs?: number;
}

export interface EpisodeRecord {
  readonly id: string;
  readonly scopeType: EpisodeScopeType;
  readonly chatId: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: EpisodeOutcome;
  readonly salienceScore: number;
  readonly semanticProcessed: boolean;
  readonly editedAt: number | null;
  readonly createdAt: number;
}

/** Social-platform account that routes to a robot; supplied by the trusted host, never by chat text. */
export interface BotIdentity {
  readonly platform: string;
  readonly accountId: string;
}

/** A registered robot together with the social account currently bound to it. */
export interface ResolvedBotIdentity {
  readonly botId: string;
  readonly platform: string;
  readonly accountId: string;
}

export type OneBotConnectionMode = 'disabled' | 'forward' | 'reverse';

export interface BotOneBotConfig {
  readonly mode: OneBotConnectionMode;
  /** Forward WS URL (required when `mode === 'forward'`). */
  readonly url?: string;
  /** Shared secret for Authorization Bearer / `?access_token=` auth. */
  readonly accessToken?: string;
  /** Heartbeat watchdog timeout in ms (default 60000, range 1000..3600000). */
  readonly heartbeatTimeoutMs?: number;
}

/** Durable robot registration; `botId` is immutable and names the memory directory. */
export interface BotRegistration {
  readonly botId: string;
  readonly platform: string;
  readonly accountId: string;
  /** Social nickname the robot renders itself with; absent until an operator sets one. */
  readonly botName?: string;
  readonly createdAt: number;
  /** Optional built-in OneBot v11 WebSocket ingestion configuration for this robot. */
  readonly onebot?: BotOneBotConfig;
}
export type AccessRole = 'user' | 'group_admin' | 'bot_owner';
export type AccessCapability = 'read_memory' | 'read_raw_episode' | 'write_governance';

/** Supplied by the trusted host, never by tool arguments or chat text. */
export interface AccessGrant {
  readonly requesterId: string;
  readonly role: AccessRole;
  readonly capabilities: readonly AccessCapability[];
  readonly messageType: Scope;
  readonly chatId: string;
}

declare const accessContextBrand: unique symbol;
export interface AccessContext extends AccessGrant {
  readonly bot: ResolvedBotIdentity;
  readonly [accessContextBrand]: never;
}

/** Host-controlled collection switches. Per-robot admission lists live in `ingestion`. */
export interface CollectionPolicy {
  readonly allowExternalCloudModels?: boolean;
}

export type IngestionListMode = 'allowlist' | 'blocklist';

export interface IngestionPolicy {
  /** Master switch for this robot's inbound collection (default true). */
  readonly enabled?: boolean;
  /** Group chat admission mode (default 'blocklist', empty list allows all). */
  readonly groupMode?: IngestionListMode;
  readonly groupIds?: readonly string[];
  /** Private chat admission mode (default 'blocklist', empty list allows all). */
  readonly privateMode?: IngestionListMode;
  readonly privateIds?: readonly string[];
}

export interface MemoryCoreConfig {
  readonly collection?: CollectionPolicy;
  readonly ingestion?: IngestionPolicy;
  readonly sqliteSynchronous?: 'NORMAL' | 'FULL';
  readonly outboundSource?: 'host_hook' | 'message_sent';
  readonly extractorLlm?: ExtractorConfig;
  /** Optional dedicated LLM override for Stage 1 episodic segmentation; falls back to `extractorLlm`. */
  readonly episodeLlm?: ExtractorConfig;
  /** Optional dedicated LLM override for Stage 2 real-time semantic extraction/resolution; falls back to `extractorLlm`. */
  readonly semanticLlm?: ExtractorConfig;
  /** Optional dedicated LLM override for Stage 2 periodic global reflection; falls back to `extractorLlm`. */
  readonly reflectionLlm?: ExtractorConfig;
  /** Periodic global reflection scheduling and chunking settings. */
  readonly reflection?: ReflectionConfig;
  readonly embedding?: EmbeddingConfig;
  readonly reranker?: RerankerConfig;
  readonly triggers?: ExtractionTriggers;
  /**
   * IANA time zone used to render prompt timestamps and to interpret date-only validity bounds
   * (default `Asia/Shanghai`). Storage stays in Unix milliseconds.
   */
  readonly timeZone?: string;
  /**
   * Display name of this bot's own account. Renders `@` mentions of it and fills the
   * `displayName` of messages it sends, so extraction never labels it by the numeric id.
   */
  readonly botName?: string;
  readonly episodeRetention?: EpisodeRetentionConfig;
  /** Let extraction see the images a batch carried. Off by default: images leave for the model too. */
  readonly extractionImages?: ExtractionImageConfig;
  readonly retrieval?: {
    readonly rrfK?: number;
    readonly annIndex?: 'disabled' | 'enabled';
  };
}

/** Rolling retention of raw episodes, applied per bot database. */
export interface EpisodeRetentionConfig {
  /** Maximum age in days (default 90, range 1..3650). */
  readonly maxDays?: number;
  /** Maximum retained rows across all chats of one bot (default 50_000, range 100..10_000_000). */
  readonly maxRowsPerBot?: number;
}

/**
 * Images carried into extraction. Disabled by default: with the switch off nothing is downloaded,
 * stored or sent, and episodes keep the `[image]` marker their text already had.
 */
export interface ExtractionImageConfig {
  /** Download and keep a local copy of each inbound image, then send batch images to the extractor. */
  readonly enabled?: boolean;
  /** Images per extraction request, newest first (default 4, range 1..8). */
  readonly maxPerBatch?: number;
}

/** One stored image handed to the extractor alongside the message that carried it. */
export interface ExtractorImage {
  /** Message ID the image belongs to; the model cites this ID when a memory relies on the image. */
  readonly messageId: string;
  readonly mediaType: ExtractorMediaType;
  readonly sha256: string;
  readonly data: Uint8Array;
}

export type ExtractorMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export type ExtractorConfig =
  | { readonly mode: 'disabled' }
  | {
      readonly mode: 'openai_compatible';
      readonly baseUrl: string;
      readonly model: string;
      readonly apiKey?: string;
      /** Sampling temperature (range 0..2); omitted whenever `reasoningEffort` is not `'none'`. */
      readonly temperature?: number;
      /** Provider reasoning budget; `'none'` keeps the plain chat-completion call. */
      readonly reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
      /** `'flex'` requests the provider's cheaper tier and falls back to the default tier when unsupported. */
      readonly serviceTier?: 'auto' | 'flex';
      /** Request `response_format: json_schema` with the strict extraction schema instead of `json_object`. */
      readonly useStrictJsonSchema?: boolean;
    };

export interface ExtractorRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly jsonMode: true;
  /** Strict JSON schema for this request; HTTP adapters use it only when `useStrictJsonSchema` is on. */
  readonly jsonSchema?: Record<string, unknown>;
  /** Stored batch images to attach, in conversation order; absent when the feature is off. */
  readonly images?: readonly ExtractorImage[];
  readonly signal: AbortSignal;
}

export type EmbeddingConfig =
  | { readonly mode: 'disabled' }
  | {
      /** OpenAI-compatible endpoint, including Ollama's local /v1 API. */
      readonly mode: 'cloud';
      readonly baseUrl: string;
      readonly model: string;
      readonly dimensions: number;
      readonly apiKey?: string;
      readonly sendDimensionsParam?: boolean;
      readonly requestTimeoutMs?: number;
    }
  | {
      /**
       * Declarative local ONNX embedding. Core loads the optional
       * `@isla-memory/embedding-onnx` package lazily on first use; the host only supplies
       * serializable settings and never instantiates a provider itself.
       */
      readonly mode: 'onnx';
      /** Directory holding `tokenizer.json` and the ONNX weights (or `onnx/` beneath it). */
      readonly modelDir: string;
      readonly dimensions: 512 | 1024;
      readonly pooling?: 'cls' | 'mean';
      readonly maxSequenceLength?: number;
      /** Explicit weight file, overriding the package's default lookup inside `modelDir`. */
      readonly modelPath?: string;
    }
  | {
      /** Custom embedding provider, such as an optional local ONNX package. */
      readonly mode: 'custom_provider';
      readonly fingerprint: string;
      readonly dimensions: number;
      /** Only declare local if neither texts nor embeddings leave this machine. */
      readonly destination: 'local' | 'external';
      readonly requestTimeoutMs?: number;
      readonly embedBatch: (
        texts: readonly string[],
        signal: AbortSignal,
      ) => Promise<readonly (Float32Array | readonly number[])[]>;
      readonly dispose?: () => Promise<void> | void;
    };

export interface RerankerCandidate {
  readonly id: string;
  readonly content: string;
  readonly baseScore: number;
}

export interface RerankerRequest {
  readonly queries: readonly string[];
  readonly candidates: readonly RerankerCandidate[];
  readonly topK: number;
  readonly signal: AbortSignal;
}

export interface RerankerResultItem {
  readonly id: string;
  readonly score: number;
}

export interface IReranker {
  /** Only declare local if neither queries nor candidate contents leave this machine. */
  readonly destination: 'local' | 'external';
  /** Stage-1 candidate pool depth forwarded to the reranker (default 20, 1..100). */
  readonly candidateLimit?: number;
  /** Per-request timeout in ms (default 5000). */
  readonly requestTimeoutMs?: number;
  readonly rerank: (params: RerankerRequest) => Promise<readonly RerankerResultItem[]>;
  readonly dispose?: () => Promise<void> | void;
}

export type RerankerConfig =
  | { readonly mode: 'disabled' }
  | IReranker;

export interface ExtractionTriggers {
  readonly pollIntervalMs?: number;
  readonly recallGracePeriodMs?: number;
  /** Read-only overlap rows carried from the tail of the previous batch (default 5). */
  readonly extractOverlapMessages?: number;
  /** DM message threshold to trigger Stage 1 segmentation (default 20). */
  readonly privateTurnThreshold?: number;
  /** Group message threshold to trigger Stage 1 segmentation (default 50). */
  readonly groupMsgThreshold?: number;
  /** DM idle timeout in ms to trigger Stage 1 segmentation (default 900_000 = 15 min). */
  readonly privateIdleTimeoutMs?: number;
  /** Group idle timeout in ms to trigger Stage 1 segmentation (default 720_000 = 12 min). */
  readonly groupIdleTimeoutMs?: number;
  /** Minimum cooldown between consecutive group batches in ms (default 180_000 = 3 min). */
  readonly minGroupExtractCooldownMs?: number;
  /** Maximum new messages per DM batch (default 40). */
  readonly privateMaxBatchMessages?: number;
  /** Maximum new messages per group batch (default 80). */
  readonly groupMaxBatchMessages?: number;
  /** Per-request timeout in ms for one extraction LLM call (default 300_000, range 1..2_147_483_647). */
  readonly requestTimeoutMs?: number;
  /** Maximum background extraction LLM calls per calendar day; `0` disables the cap (default 0). */
  readonly dailyMaxLlmCalls?: number;
}

export interface RegistryOptions {
  /** Canonical key: the immutable `botId`. */
  readonly botConfigOverrides?: Readonly<Record<string, MemoryCoreConfig>>;
  readonly idleBotEvictMs?: number;
}

export interface OneBotV11Segment {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface OneBotV11Event {
  /** Social platform the account lives on; the host injects it because OneBot v11 carries none. */
  readonly platform: string;
  readonly self_id: OneBotId;
  readonly post_type: string;
  readonly message_type?: Scope;
  readonly sub_type?: string;
  readonly notice_type?: string;
  readonly time: number;
  readonly message_id?: OneBotId;
  readonly user_id?: OneBotId;
  readonly group_id?: OneBotId;
  /** Group display name when the gateway sends one; stored only for profile scope labels. */
  readonly group_name?: string;
  readonly target_id?: OneBotId;
  readonly operator_id?: OneBotId;
  readonly sender_id?: OneBotId;
  readonly duration?: number;
  readonly sender?: {
    readonly user_id?: OneBotId;
    readonly nickname?: string;
    readonly card?: string;
    readonly role?: string;
  };
  readonly message?: readonly OneBotV11Segment[] | string;
}

/** One confirmation from the host send hook, with a timestamp in Unix milliseconds. */
export interface BotReplyInput {
  readonly messageType: Scope;
  readonly chatId: string;
  readonly messageId: string;
  readonly botName?: string;
  readonly content: string;
  readonly timestamp: number;
}

/** References observed by a trusted host in this turn, never accepted from model arguments. */
export type ReplySource = { readonly kind: 'raw' | 'episode' | 'semantic' | 'semantic_edge' | 'graph'; readonly id: string };

export interface TrackedBotReply {
  addSources(sources: readonly ReplySource[]): void;
  confirm(reply: BotReplyInput): Promise<PersistResult>;
}

export interface PersistResult {
  readonly persisted: boolean;
  readonly duplicate?: true;
  readonly invalidatesTurns?: true;
}

export interface RawEpisode {
  readonly rowid: number;
  readonly messageId: string;
  readonly scope: Scope;
  readonly chatId: string;
  readonly userId: string;
  readonly displayName: string;
  readonly content: string;
  readonly isSelf: boolean;
  readonly timestamp: number;
  readonly senderRole?: SenderRole | null;
  readonly replyToId?: string | null;
  readonly eventType?: RawEventType;
  readonly noticeEvent?: NoticeEventType | null;
}

export interface FetchRecentEpisodesOptions {
  readonly targetUserId?: string;
  readonly targetUserName?: string;
  readonly limit?: number;
  readonly beforeTimestamp?: number;
}

export interface UserProfileItemView {
  readonly id: string;
  /**
   * Where the item came from. Omitted when the read covers exactly one profile scope (this DM, or
   * one named group): the caller asked for that scope, so restating it on every item is noise.
   */
  readonly source?: string;
  readonly facet?: SemanticFacet;
  readonly content: string;
  readonly lastSupportedAt: number;
}

export interface UserProfileRelationView {
  readonly relation: SemanticGraphRelationType;
  readonly label: string;
  readonly target: string;
  /** Omitted on single-scope reads, same rule as {@link UserProfileItemView.source}. */
  readonly source?: string;
}

export interface UserProfileView {
  readonly userId: string;
  readonly name: string;
  readonly identity: readonly UserProfileItemView[];
  readonly personalFacts: readonly UserProfileItemView[];
  readonly preferences: readonly UserProfileItemView[];
  readonly relations: readonly UserProfileRelationView[];
}

export interface GetUserProfileOptions {
  readonly userIds?: readonly string[];
  /**
   * Profile scope for the read. Omitted means the current scene only.
   * - `'current'`: this DM's own profile, or this group's own profile.
   * - `'all'`: every scope visible here (DM: private + Group->DM synced groups). DM only.
   * - `{ groupId }`: one specific group's profile. DM only, still subject to sync and exclusions.
   */
  readonly scopes?: 'current' | 'all' | { readonly groupId: string };
}

/** One group that holds visible profile items for the subject, used to name queryable scopes. */
export interface GroupProfileScope {
  readonly groupId: string;
  readonly name: string | null;
  readonly itemCount: number;
  readonly lastSupportedAt: number;
}

export interface GetUserProfileResult {
  readonly profiles: readonly UserProfileView[];
  readonly sources: readonly ReplySource[];
  /** Groups holding this user's profile items; DM only, ordered by item count. */
  readonly groupScopes?: readonly GroupProfileScope[];
}

export interface GroupContextItem {
  readonly id: string;
  readonly facet?: SemanticFacet;
  readonly content: string;
  readonly updated: string;
  readonly lastSupportedAt: number;
}

export type SessionContext =
  | {
      readonly scene: 'dm';
      readonly userProfile: UserProfileView | null;
      /** Groups holding further items for this user; only summarised, never injected wholesale. */
      readonly groupScopes: readonly GroupProfileScope[];
      readonly sources: readonly ReplySource[];
    }
  | {
      readonly scene: 'group';
      readonly groupContext: readonly GroupContextItem[];
      readonly sources: readonly ReplySource[];
    };

export interface SearchMemoryDateRange {
  readonly startDate?: string;
  readonly endDate?: string;
}

export interface SearchMemoryOptions {
  readonly keywords: readonly string[];
  readonly memoryTypes?: readonly ('episodic' | 'semantic')[];
  readonly categories?: readonly SemanticCategory[];
  readonly dateRange?: SearchMemoryDateRange;
  readonly limit?: number;
  readonly retrievalMode?: 'hybrid' | 'fts';
  readonly evidenceGate?: {
    readonly minVectorCosine: number;
    /**
     * Weighted share of the query terms an FTS candidate must cover; defaults to 0.7 when omitted.
     * The required weight is capped at the historical two-point floor so that sentence-length
     * keyword lists still admit partial matches.
     */
    readonly minLexicalCoverage?: number;
  };
  readonly signal?: AbortSignal;
}

export type SearchMemoryItem =
  | {
      readonly id: string;
      readonly type: 'episodic';
      readonly date: string;
      readonly dateEnd?: string;
      readonly source: string;
      readonly topic: string;
      readonly content: string;
      readonly score: number;
    }
  | {
      readonly id: string;
      readonly type: 'semantic';
      readonly category: SemanticCategory;
      readonly subCategory?: UserProfileSubCategory;
      readonly updated: string;
      readonly source: string;
      readonly content: string;
      readonly score: number;
    };

export interface SearchMemoryResult {
  readonly items: readonly SearchMemoryItem[];
  readonly sources: readonly ReplySource[];
}

export interface InspectSocialContextOptions {
  readonly userId?: string;
  readonly entity?: string;
  readonly maxHops?: 1 | 2;
  readonly limit?: number;
}

export interface SocialSemanticRelation {
  readonly from: string;
  readonly relation: SemanticGraphRelationType;
  readonly label: string;
  readonly to: string;
}

export interface SocialInteractionView {
  readonly userId: string;
  readonly displayName: string;
  readonly score: number;
  readonly signals: Record<InteractionSignalType, number>;
  readonly lastInteractionAt: string;
}

export interface SocialContextResult {
  readonly semanticRelations: readonly SocialSemanticRelation[];
  readonly interactions: readonly SocialInteractionView[];
  readonly note: string;
  readonly sources: readonly ReplySource[];
  readonly truncated: boolean;
}

export interface PrepareTurnContextOptions {
  readonly mode: 'turn_profile' | 'auto_recall';
  /** Only the trusted host supplies these original message segments for a persisted inbound turn. */
  readonly turn?: { readonly messageId: string; readonly message: NonNullable<OneBotV11Event['message']> };
  readonly budgetMs?: number;
  readonly recallLimit?: number;
  readonly signal?: AbortSignal;
}

export interface PreparedTurnContext {
  readonly profiles: readonly UserProfileView[];
  readonly memoryCandidates: readonly SearchMemoryItem[];
  readonly sources: readonly ReplySource[];
  readonly participantProfilesTruncated: boolean;
}

export interface ManagedUserProfile {
  readonly id: string;
  readonly scopeType: 'dm' | 'group_member';
  readonly chatId: string;
  readonly subCategory: UserProfileSubCategory;
  readonly content: string;
  readonly origin: SemanticOrigin;
  readonly lastSupportedAt: number;
  readonly editedAt: number | null;
  readonly exclusions: readonly string[];
}

export interface ScopeGrantView {
  readonly id: string;
  readonly ownerUserId: string;
  readonly sourceScopeType: 'dm' | 'group_member';
  readonly sourceGroupId: string | null;
  readonly subCategory: '*' | UserProfileSubCategory;
  readonly targetGroupId: string;
  readonly createdAt: number;
}

export interface GroupDmSyncOverview {
  readonly defaultEnabled: boolean;
  readonly overrides: readonly {
    readonly groupId: string;
    readonly enabled: boolean;
    readonly updatedAt: number;
  }[];
}

export type MemorySourceInspection =
  | {
      readonly kind: 'episode';
      readonly episode: EpisodeRecord;
      readonly rawMessages: readonly RawEpisode[];
    }
  | {
      readonly kind: 'semantic';
      readonly semantic: SemanticRecord;
      readonly supportingEpisodes: readonly EpisodeRecord[];
      readonly rawMessages?: readonly RawEpisode[];
    };

export interface ForgetResult {
  readonly redactedEpisodesCount: number;
  readonly deletedMemoriesCount: number;
  readonly deletedEpisodesCount: number;
  readonly deletedSemanticCount: number;
  readonly deletedSemanticEdgesCount: number;
  readonly invalidatedEdgesCount: number;
  readonly clearedPersonaUserIds: string[];
}

export interface ExtractionHealth {
  readonly pendingRows: number;
  readonly skippedCount: number;
  readonly lastExtractAt: number;
  readonly pendingEpisodes: number;
  readonly tentativeSemantics: number;
}

export interface IMemoryAdminAPI {
  listMyProfiles(ctx: AccessContext, options?: {
    readonly offset?: number;
    readonly limit?: number;
    readonly scopeType?: 'dm' | 'group_member';
    readonly groupId?: string;
  }): Promise<{ items: ManagedUserProfile[]; hasMore: boolean }>;
  addManualProfile(ctx: AccessContext, input: {
    readonly subCategory: UserProfileSubCategory;
    readonly content: string;
    readonly groupId?: string;
  }): Promise<ManagedUserProfile>;
  updateManualProfile(ctx: AccessContext, semanticId: string, content: string): Promise<{ updated: boolean }>;
  removeProfile(ctx: AccessContext, semanticId: string): Promise<{ removed: boolean }>;
  setGroupDmSync(ctx: AccessContext, params: { readonly groupId: string; readonly enabled: boolean }): Promise<void>;
  listGroupDmSync(ctx: AccessContext): Promise<GroupDmSyncOverview>;
  addScopeGrant(ctx: AccessContext, input: {
    readonly sourceScopeType: 'dm' | 'group_member';
    readonly sourceGroupId?: string;
    readonly subCategory: '*' | UserProfileSubCategory;
    readonly targetGroupId: string;
  }): Promise<ScopeGrantView>;
  removeScopeGrant(ctx: AccessContext, grantId: string): Promise<{ removed: boolean }>;
  listScopeGrants(ctx: AccessContext): Promise<ScopeGrantView[]>;
  excludeSemantic(ctx: AccessContext, params: { readonly semanticId: string; readonly targetGroupId: string }): Promise<{ updated: boolean }>;
  removeSemanticExclusion(ctx: AccessContext, params: { readonly semanticId: string; readonly targetGroupId: string }): Promise<{ removed: boolean }>;
  inspectMemorySource(ctx: AccessContext, targetId: string, options?: { readonly includeRaw?: boolean }): Promise<MemorySourceInspection | null>;
  setUserOptOut(ctx: AccessContext, paused: boolean): Promise<void>;
  forgetMemoriesByKeyword(ctx: AccessContext, params: { keyword: string; targetUserId?: string }): Promise<ForgetResult>;
  setGroupPolicy(ctx: AccessContext, params: { collectEnabled?: boolean }): Promise<void>;
  getExtractionHealth(ctx: AccessContext): Promise<ExtractionHealth>;
}

export interface GroupInteraction {
  readonly userId: string;
  readonly displayName: string;
  readonly score: number;
  readonly signals: Record<InteractionSignalType, number>;
  readonly lastInteractionAt: number;
}

export interface GroupInteractions {
  readonly interactions: readonly GroupInteraction[];
  readonly sources: readonly ReplySource[];
  readonly truncated: boolean;
}

export interface GroupTopologyOptions {
  /** Maximum returned members ranked by PageRank (default 32, range 1..128). */
  readonly maxMembers?: number;
  /** Maximum recent interaction edges scanned for the group subgraph (default 400, range 1..1024). */
  readonly maxEvidence?: number;
}

export interface GroupTopologyMember {
  readonly userId: string;
  readonly displayName: string;
  readonly communityId: string;
  readonly pageRank: number;
  readonly weightedDegree: number;
  readonly degree: number;
  readonly lastInteractionAt: number;
}

export interface GroupTopologyCommunity {
  readonly id: string;
  readonly memberIds: readonly string[];
  readonly totalPageRank: number;
  readonly internalWeight: number;
  readonly totalWeight: number;
  readonly cohesion: number;
}

export interface GroupTopologyEdge {
  readonly sourceUserId: string;
  readonly targetUserId: string;
  readonly weight: number;
  readonly signals: Record<InteractionSignalType, number>;
  readonly lastInteractionAt: number;
}

export interface GroupTopology {
  readonly members: readonly GroupTopologyMember[];
  readonly communities: readonly GroupTopologyCommunity[];
  readonly edges: readonly GroupTopologyEdge[];
  readonly modularity: number;
  readonly sources: readonly ReplySource[];
  readonly truncated: boolean;
}

export interface TriggerEventInput {
  readonly chat: { readonly chatId: string; readonly chatType: Scope };
  readonly requesterId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly senderRole?: SenderRole;
  readonly groupName?: string;
  readonly timestamp: number;
  readonly messagePayload: NonNullable<OneBotV11Event['message']>;
}

export type TriggerIngestResult =
  | { readonly status: 'persisted' }
  | { readonly status: 'duplicate_live' }
  | { readonly status: 'recalled' }
  | { readonly status: 'blocked' }
  | { readonly status: 'filtered' };

export interface IMemoryCoreEngine {
  readonly bot: ResolvedBotIdentity;
  readonly admin: IMemoryAdminAPI;
  handleOneBotEvent(event: OneBotV11Event): Promise<PersistResult>;
  ingestTriggerEvent(input: TriggerEventInput): Promise<TriggerIngestResult>;
  recordBotReply(reply: BotReplyInput): Promise<PersistResult>;
  beginTrackedReply(ctx: AccessContext, sourceMessageId: string, options?: {
    /** Number of distinct protocol message IDs accepted for this output (default 1, maximum 16). */
    readonly maxReceipts?: number;
  }): TrackedBotReply;
  fetchRecentEpisodes(ctx: AccessContext, options?: FetchRecentEpisodesOptions): Promise<RawEpisode[]>;
  fetchEpisodesByIds(ctx: AccessContext, messageIds: readonly string[]): Promise<RawEpisode[]>;
  getSessionContext(ctx: AccessContext): Promise<SessionContext>;
  prepareTurnContext(ctx: AccessContext, options: PrepareTurnContextOptions): Promise<PreparedTurnContext>;
  searchMemory(ctx: AccessContext, options: SearchMemoryOptions): Promise<SearchMemoryResult>;
  getUserProfile(ctx: AccessContext, options?: GetUserProfileOptions): Promise<GetUserProfileResult>;
  inspectSocialContext(ctx: AccessContext, options?: InspectSocialContextOptions): Promise<SocialContextResult>;
  getGroupInteractions(ctx: AccessContext): Promise<GroupInteractions>;
  getGroupTopology(ctx: AccessContext, options?: GroupTopologyOptions): Promise<GroupTopology>;
  updateConfig(ctx: AccessContext, config: MemoryCoreConfig): Promise<void>;
  shutdown(): Promise<void>;
}
