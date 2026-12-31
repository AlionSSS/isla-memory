import type { BotAccess } from '../common/access.js';
import { id } from '../common/identity.js';
import { foldKey } from '../common/text.js';
import { oneBotSegments } from '../protocol/onebot.js';
import { MAX_RETRIEVAL_QUERIES } from './search.js';
import type { createProfileRecall } from './profile-recall.js';
import type {
  AccessContext,
  PrepareTurnContextOptions,
  PreparedTurnContext,
  RawEpisode,
  ReplySource,
  SearchMemoryItem,
  SearchMemoryOptions,
  SearchMemoryResult,
  UserProfileItemView,
  UserProfileView,
} from '../types.js';

export interface RecallTrigger {
  readonly messageId: string;
  readonly replyTo?: string;
  readonly mentionIds?: readonly string[];
  readonly text?: string;
}

export interface RecallResult {
  readonly candidates: readonly SearchMemoryItem[];
  readonly contextIds: readonly string[];
  readonly sources: readonly ReplySource[];
  readonly participantProfiles?: readonly { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[];
  readonly participantProfilesTruncated?: boolean;
}

export interface RawEpisodeReader {
  sweep(): void;
  byIds(ctx: AccessContext, messageIds: readonly string[]): readonly RawEpisode[];
  recent(ctx: AccessContext, limit: number): readonly RawEpisode[];
}

export interface RankedSearchControls {
  readonly weights?: readonly number[];
  readonly anchors?: readonly number[];
}

export type RankedSearch = (
  ctx: AccessContext,
  options: SearchMemoryOptions,
  controls: RankedSearchControls,
) => Promise<SearchMemoryResult>;

export interface TurnContextDeps {
  readonly access: Pick<BotAccess, 'bot' | 'authorize'>;
  readonly rawEpisodes: RawEpisodeReader;
  readonly profileRecall: Pick<ReturnType<typeof createProfileRecall>, 'readUserProfiles' | 'resolveParticipantProfiles'>;
  readonly searchRanked: RankedSearch;
}

const lookupLimit = 48;
const maxAgeMs = 2 * 3_600_000;
/** One query slot is capped so a long message cannot crowd the retrieval budget. */
const queryChars = 100;
/**
 * Query slot weights by recency position: the trigger message is S (1.3), positions 2-3 are A
 * (1.2), 4-6 are B (1.1), 7-10 are C (1.0), and D (0.8) is the fallback for anything older.
 * A quoted message inherits its carrier's weight; an @mention's own message drops one step.
 */
const slotWeights = [1.3, 1.2, 1.1, 1.0, 0.8] as const;

/** 1-based recency position (trigger = 1) to its slot weight. */
function weightAt(position: number): number {
  if (position <= 1) return slotWeights[0];
  if (position <= 3) return slotWeights[1];
  if (position <= 6) return slotWeights[2];
  if (position <= 10) return slotWeights[3];
  return slotWeights[4];
}

/** One tier lower, never below the D fallback. */
function stepDown(weight: number): number {
  const index = slotWeights.indexOf(weight as (typeof slotWeights)[number]);
  return slotWeights[index < 0 ? slotWeights.length - 1 : Math.min(index + 1, slotWeights.length - 1)]!;
}
export const recallEvidenceGate = Object.freeze({ minVectorCosine: 0.50, minLexicalCoverage: 0.70 });
export const DEFAULT_RECALL_LIMIT = 5;
export const MAX_RECALL_LIMIT = 15;
const baseCandidateLimit = 10;
const baseInjectionChars = 1_800;
const charsPerRecallItem = 360;
const candidateChars = 600;
const personaCardChars = 600;
const personaTotalChars = 1_800;
const standalone = /^(?:你好|您好|大家好|早安|早上好|中午好|下午好|晚上好|晚安|再见|谢谢|感谢|收到|好的|好呀|嗯+|哈哈+|hi|hello|thanks|ok)$/iu;
const placeholders = /\[(?:image|face|mface|record|video|file|forward)\]/giu;

function useful(text: string): string {
  const stripped = text.replace(placeholders, '').trim();
  const plain = stripped.replace(/^[\p{P}\p{Z}\p{S}\p{M}\p{Cf}\s]+|[\p{P}\p{Z}\p{S}\p{M}\p{Cf}\s]+$/gu, '');
  return /[\p{L}\p{N}]/u.test(plain) && !standalone.test(plain) ? stripped : '';
}

const leadingTags = /^(?:(?:\[reply:[^\]\r\n]{1,300}\]|@[^()\r\n]{1,100}\(\d+\)|@(?:all|Bot)(?![A-Za-z0-9_])|@\d+)\s*)+/u;
const replyTag = /\[reply:([^\]\s]{1,300})(?:\s[^\]]{0,100})?\]/u;
const mentionTag = /@[^()\r\n\s]{1,100}\((\d{1,20})\)|@(\d{1,20})(?![A-Za-z0-9_])/gu;

/** Message body without its leading reply/@ tags and placeholders, capped at `max`. */
function bodyText(content: string, max: number): string {
  return useful(content.replace(leadingTags, '')).slice(0, max).trim();
}

/** A query slot: 100 characters; greeting-only and placeholder-only messages are dropped. */
const queryText = (content: string) => bodyText(content, queryChars);

function selectCandidates(
  items: readonly SearchMemoryItem[],
  limit: number,
  charBudget: number,
): SearchMemoryItem[] {
  const selected: SearchMemoryItem[] = [];
  const seen = new Set<string>();
  let remaining = charBudget;
  for (const item of items) {
    if (item.content.length > candidateChars) continue;
    const key = foldKey(item.content);
    if (!key || seen.has(key) || item.content.length > remaining) continue;
    seen.add(key);
    remaining -= item.content.length;
    selected.push(item);
    if (selected.length === limit) break;
  }
  return selected;
}

function turnTrigger(
  selfId: string,
  ctx: AccessContext,
  turn: NonNullable<PrepareTurnContextOptions['turn']>,
): RecallTrigger {
  const messageId = id(turn.messageId, 'messageId');
  const segments = oneBotSegments(turn.message);
  if (!Array.isArray(segments)) throw new TypeError('Expected a OneBot message');
  const mentionIds = new Set<string>();
  let replyTo: string | undefined;
  let text = '';
  for (const segment of segments) {
    if (
      !segment || typeof segment.type !== 'string' || !segment.data
      || typeof segment.data !== 'object' || Array.isArray(segment.data)
    ) {
      throw new TypeError('Invalid OneBot message segment');
    }
    switch (segment.type) {
      case 'text':
        if (typeof segment.data.text !== 'string') throw new TypeError('Invalid OneBot text segment');
        text += segment.data.text.slice(0, 2000 - text.length);
        break;
      case 'at': {
        const target = id(segment.data.qq, 'at.qq');
        if (target !== 'all' && target !== selfId && target !== ctx.requesterId) mentionIds.add(target);
        break;
      }
      case 'reply':
        replyTo ??= id(segment.data.id, 'reply.id');
        break;
    }
  }
  return { messageId, text, mentionIds: [...mentionIds], ...(replyTo === undefined ? {} : { replyTo }) };
}

function budgetProfiles(
  entries: readonly { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[],
): { readonly profiles: UserProfileView[]; readonly sources: ReplySource[]; readonly truncated: boolean } {
  const profiles: UserProfileView[] = [];
  const sources: ReplySource[] = [];
  let remaining = personaTotalChars;
  let truncated = false;

  for (const { profile, sources: entrySources } of entries) {
    const hasInjectable = profile.identity.length > 0 || profile.preferences.length > 0;
    if (!hasInjectable) continue;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    let budget = personaCardChars;

    const takeItems = (list: readonly UserProfileItemView[]): UserProfileItemView[] => {
      const kept: UserProfileItemView[] = [];
      for (const item of list) {
        if (item.content.length > budget || item.content.length > remaining) {
          truncated = true;
          break;
        }
        budget -= item.content.length;
        remaining -= item.content.length;
        kept.push(item);
      }
      return kept;
    };

    // Group dynamic turn context only injects stable identity + communication preferences;
    // detailed personal_facts and 1-hop relations are fetched on demand via `get_user_profile`.
    const identity = takeItems(profile.identity);
    const preferences = takeItems(profile.preferences);

    if (identity.length === 0 && preferences.length === 0) {
      truncated = true;
      continue;
    }
    const keptIds = new Set([...identity, ...preferences].map((item) => item.id));
    profiles.push({
      userId: profile.userId,
      name: profile.name,
      identity,
      personalFacts: [],
      preferences,
      relations: [],
    });
    for (const src of entrySources) {
      if (src.kind === 'semantic' && keptIds.has(src.id)) sources.push(src);
    }
  }
  return { profiles, sources, truncated };
}

/** One message in the newest-to-oldest scan that seeds the query plan. */
interface ScannedMessage {
  readonly row?: RawEpisode;
  readonly messageId: string;
  readonly userId: string;
  readonly isSelf: boolean;
  readonly content: string;
  readonly quotes: readonly string[];
  readonly mentions: readonly string[];
  /** 1-based recency position; the trigger message is 1. */
  readonly position: number;
}

/**
 * Substitute for a quoted greeting/placeholder: the quoted author's newest usable message that
 * predates the quote. Only the scanned range is available here, so a quote older than the scan
 * cannot walk any further back.
 */
function quoteFallback(
  scanned: readonly ScannedMessage[],
  quoted: RawEpisode,
): { readonly source: ScannedMessage; readonly text: string } | undefined {
  for (const candidate of scanned) {
    if (!candidate.row || candidate.isSelf || candidate.userId !== quoted.userId) continue;
    if (candidate.row.rowid >= quoted.rowid || candidate.row.timestamp > quoted.timestamp) continue;
    const text = queryText(candidate.content);
    if (text) return { source: candidate, text };
  }
  return undefined;
}

export function createTurnContext(deps: TurnContextDeps) {
  const { access, rawEpisodes, profileRecall, searchRanked } = deps;
  const selfId = access.bot.accountId;

  async function runContextualRecall(
    ctx: AccessContext,
    trigger: RecallTrigger,
    options: {
      readonly mode: 'turn_profile' | 'auto_recall';
      readonly budgetMs: number;
      readonly recallLimit: number;
      readonly lifecycle: AbortSignal;
    },
  ): Promise<RecallResult> {
    const empty: RecallResult = { candidates: [], contextIds: [], sources: [] };
    const question = useful(trigger.text ?? '');
    if (!question && ctx.messageType !== 'group') return empty;
    const signal = AbortSignal.any([options.lifecycle, AbortSignal.timeout(options.budgetMs)]);
    const slotLimit = MAX_RETRIEVAL_QUERIES;

    try {
      signal.throwIfAborted();
      rawEpisodes.sweep();
      const requested = trigger.replyTo ? [trigger.messageId, trigger.replyTo] : [trigger.messageId];
      const direct = rawEpisodes.byIds(ctx, requested);
      const current = direct.find((row) => row.messageId === trigger.messageId && row.userId === ctx.requesterId && !row.isSelf);
      if (!current) return empty;

      const earlier = (row: RawEpisode) => row.rowid < current.rowid && row.timestamp <= current.timestamp;
      const recent = rawEpisodes.recent(ctx, lookupLimit);
      const inAge = recent.filter((row) => earlier(row) && current.timestamp - row.timestamp <= maxAgeMs);

      const scanned: ScannedMessage[] = [{
        messageId: current.messageId,
        userId: current.userId,
        isSelf: false,
        content: trigger.text ?? '',
        quotes: trigger.replyTo === undefined ? [] : [trigger.replyTo],
        mentions: trigger.mentionIds ?? [],
        position: 1,
      }];
      for (const row of inAge) {
        scanned.push({
          row,
          messageId: row.messageId,
          userId: row.userId,
          isSelf: row.isSelf,
          content: row.content,
          quotes: [replyTag.exec(row.content)?.[1]].filter((target): target is string => target !== undefined),
          mentions: Array.from(row.content.matchAll(mentionTag), (match) => match[1] ?? match[2] ?? '')
            .filter((target, index, all) => target !== ''
              && target !== 'all' && target !== selfId && all.indexOf(target) === index),
          position: scanned.length + 1,
        });
      }

      // Quoted messages stay eligible however old they are: only persistence decides.
      const quoteRows = new Map<string, RawEpisode>();
      for (const row of direct) if (row.messageId !== current.messageId) quoteRows.set(row.messageId, row);
      const missingQuotes = [...new Set(scanned.flatMap((entry) => entry.quotes))]
        .filter((messageId) => !quoteRows.has(messageId));
      if (missingQuotes.length > 0) {
        for (const row of rawEpisodes.byIds(ctx, missingQuotes)) quoteRows.set(row.messageId, row);
      }
      signal.throwIfAborted();

      const parts = new Map<string, { text: string; weight: number; explicit: boolean; row?: RawEpisode }>();
      const addQuery = (text: string, weight: number, explicit: boolean, row?: RawEpisode) => {
        const key = foldKey(text);
        if (!key || parts.has(key) || parts.size >= slotLimit) return;
        parts.set(key, { text, weight, explicit, ...(row ? { row } : {}) });
      };

      // Scan newest to oldest: a message contributes its own text, then whatever it quotes, then
      // the newest usable message of everyone it @s. Quoted text inherits the carrier's weight; an
      // @mention drops one tier. Slots fill in that order, so the first 10 clues win.
      for (const entry of scanned) {
        if (parts.size >= slotLimit) break;
        const weight = weightAt(entry.position);
        const explicit = entry.position === 1;
        const own = queryText(entry.content);
        if (own) addQuery(own, weight, explicit, entry.row);

        const quotedAuthors = new Set<string>();
        for (const quotedId of entry.quotes) {
          const quoted = quoteRows.get(quotedId);
          if (!quoted) continue;
          quotedAuthors.add(quoted.userId);
          const text = queryText(quoted.content);
          if (text) {
            addQuery(text, weight, explicit, quoted);
            continue;
          }
          const fallback = quoteFallback(scanned, quoted);
          // The substitute is an inference of the same kind as an @ target's message, so it drops a
          // tier: only the quoted message itself is first-class evidence.
          if (fallback) addQuery(fallback.text, stepDown(weight), explicit, fallback.source.row);
        }

        for (const targetId of entry.mentions) {
          if (targetId === selfId || quotedAuthors.has(targetId)) continue;
          // Greetings and placeholders never take a slot, so an @ keeps walking back to the
          // person's newest message that actually says something.
          for (const source of scanned) {
            if (source.position <= entry.position || source.isSelf || source.userId !== targetId) continue;
            const text = queryText(source.content);
            if (!text) continue;
            addQuery(text, stepDown(weight), explicit, source.row);
            break;
          }
        }
      }

      const selectedParts = [...parts.values()];
      const keywords = selectedParts.map((part) => part.text);
      const weights = selectedParts.map((part) => part.weight);
      const anchors = selectedParts.flatMap((part, index) => (part.explicit ? [index] : []));
      const origins = selectedParts.flatMap((part) => (part.row ? [part.row] : []));
      const contextIds = [...new Set(origins.map((row) => row.messageId))];

      signal.throwIfAborted();
      let searchItems: readonly SearchMemoryItem[] = [];
      let searchSources: readonly ReplySource[] = [];
      const candidateLimit = Math.max(baseCandidateLimit, options.recallLimit * 2);
      const injectionChars = Math.max(baseInjectionChars, options.recallLimit * charsPerRecallItem);
      if (options.mode === 'auto_recall' && question && keywords.length > 0) {
        const res = await searchRanked(ctx, {
          keywords,
          memoryTypes: ['episodic', 'semantic'],
          categories: ['domain_fact'],
          limit: candidateLimit,
          evidenceGate: recallEvidenceGate,
          signal,
        }, { weights, anchors });
        searchItems = res.items;
        searchSources = res.sources;
      }

      signal.throwIfAborted();
      const liveIds = [current.messageId, ...contextIds];
      const live = new Set(rawEpisodes.byIds(ctx, liveIds).map((row) => row.messageId));
      signal.throwIfAborted();
      if (liveIds.some((messageId) => !live.has(messageId))) return empty;

      let participantProfiles: readonly { readonly profile: UserProfileView; readonly sources: readonly ReplySource[] }[] | undefined;
      let participantProfilesTruncated = false;
      if (ctx.messageType === 'group') {
        const userIds = [
          ...new Set([...origins.filter((row) => !row.isSelf).map((row) => row.userId), ...(trigger.mentionIds ?? [])]),
        ].slice(0, 64);
        const contextTexts = origins.map((row) => bodyText(row.content, 1000)).filter(Boolean);
        const participants = profileRecall.resolveParticipantProfiles(ctx, {
          userIds,
          messageText: question.slice(0, 2000),
          contextTexts,
        });
        participantProfiles = participants.profiles;
        participantProfilesTruncated = participants.truncated;
      }

      const candidates = selectCandidates(searchItems, options.recallLimit, injectionChars);
      const keptIds = new Set(candidates.map((c) => c.id));
      const filteredSources = searchSources.filter((src) => keptIds.has(src.id));

      return {
        candidates,
        contextIds,
        sources: filteredSources,
        ...(participantProfiles ? { participantProfiles } : {}),
        ...(participantProfilesTruncated ? { participantProfilesTruncated: true } : {}),
      };
    } catch (error) {
      if (signal.aborted) return empty;
      throw error;
    }
  }

  async function prepareTurnContext(
    ctx: AccessContext,
    { mode, turn, budgetMs = 2_500, recallLimit = DEFAULT_RECALL_LIMIT, signal }: PrepareTurnContextOptions,
  ): Promise<PreparedTurnContext> {
    access.authorize(ctx, 'read_memory');
    if (turn !== undefined) access.authorize(ctx, 'read_raw_episode');
    if (
      (mode !== 'turn_profile' && mode !== 'auto_recall')
      || !Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 30_000
      || !Number.isSafeInteger(recallLimit) || recallLimit < 1 || recallLimit > MAX_RECALL_LIMIT
    ) {
      throw new TypeError('Invalid turn context options');
    }
    signal?.throwIfAborted();

    // DM `turn_profile`: counterparty profile is already injected via `getSessionContext`, return empty.
    if (ctx.messageType === 'private' && mode === 'turn_profile') {
      return {
        profiles: [],
        memoryCandidates: [],
        sources: [],
        participantProfilesTruncated: false,
      };
    }

    const result = turn
      ? await runContextualRecall(ctx, turnTrigger(selfId, ctx, turn), {
          mode,
          budgetMs,
          recallLimit,
          lifecycle: signal ?? new AbortController().signal,
        })
      : undefined;
    signal?.throwIfAborted();

    let profiles: UserProfileView[] = [];
    let profileSources: ReplySource[] = [];
    let profileTruncated = false;
    if (ctx.messageType === 'group') {
      const requester = profileRecall.readUserProfiles(ctx, [ctx.requesterId], { allowEmpty: false }).entries;
      const budgeted = budgetProfiles([...requester, ...(result?.participantProfiles ?? [])]);
      profiles = budgeted.profiles;
      profileSources = budgeted.sources;
      profileTruncated = budgeted.truncated;
    }

    const memoryCandidates = result?.candidates ?? [];
    const sourceMap = new Map<string, ReplySource>();
    for (const src of [...profileSources, ...(result?.sources ?? [])]) {
      sourceMap.set(`${src.kind}:${src.id}`, src);
    }
    const keptProfileIds = new Set(profiles.map((p) => p.userId));
    const keptParticipant = result?.participantProfiles?.some((entry) => keptProfileIds.has(entry.profile.userId)) ?? false;
    if (result && (memoryCandidates.length > 0 || keptParticipant)) {
      for (const msgId of result.contextIds) {
        sourceMap.set(`raw:${msgId}`, { kind: 'raw', id: msgId });
      }
    }

    return {
      profiles,
      memoryCandidates,
      sources: [...sourceMap.values()],
      participantProfilesTruncated: Boolean(result?.participantProfilesTruncated || profileTruncated),
    };
  }

  return { prepareTurnContext };
}
