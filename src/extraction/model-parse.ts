import { FACET_META, isSemanticFacet, SEMANTIC_FACETS, type FacetMeta } from '../common/facet-meta.js';
import { parseFactValidUntil } from '../common/time-format.js';
import type { EpisodePromptSource, MemoryStore } from '../storage/memory-store.js';
import type {
  EpisodeScopeType, SemanticCategory, SemanticCertainty, SemanticFacet,
  SemanticTemporalType, UserProfileSubCategory,
} from '../types.js';

export const SEMANTIC_CATEGORIES = new Set<SemanticCategory>(['user_profile', 'group_context', 'domain_fact']);
export const PROFILE_SUB_CATEGORIES = new Set<UserProfileSubCategory>(['identity', 'personal_fact', 'preference']);

/** Shared JSON schema properties for semantic memory payloads across Stage 2 and Stage 3 models. */
export const SEMANTIC_CORE_SCHEMA_PROPERTIES = {
  category: { type: 'string', enum: ['user_profile', 'group_context', 'domain_fact'] },
  subCategory: { type: ['string', 'null'], enum: ['identity', 'personal_fact', 'preference', null] },
  facet: { type: ['string', 'null'], enum: [...SEMANTIC_FACETS, null] },
  subjectId: { type: ['string', 'null'] },
  temporalType: { type: 'string', enum: ['permanent', 'transient'] },
  validUntil: { type: ['string', 'null'] },
} as const;

export const SEMANTIC_CERTAINTY_SCHEMA_PROPERTY = {
  certainty: { type: 'string', enum: ['explicit', 'inferred'] },
} as const;

export interface EpisodePromptView {
  readonly id: string;
  readonly eventDateStart: string;
  readonly eventDateEnd: string;
  readonly topic: string;
  readonly summary: string;
  readonly outcome: string;
  readonly salienceScore: number;
  readonly participants: readonly { readonly userId: string; readonly name: string }[];
}

export function buildEpisodePromptView(store: MemoryStore, ep: EpisodePromptSource): EpisodePromptView {
  const participantIds = store.listEpisodeParticipants(ep.id);
  const participants = participantIds.map((userId) => ({
    userId,
    name: store.getChatMemberName(ep.scopeType, ep.chatId, userId) ?? userId,
  }));
  return {
    id: ep.id,
    eventDateStart: ep.eventDateStart,
    eventDateEnd: ep.eventDateEnd,
    topic: ep.topic,
    summary: ep.summary,
    outcome: ep.outcome,
    salienceScore: ep.salienceScore,
    participants,
  };
}

export function groundEpisodeUsers(
  store: MemoryStore,
  ep: Pick<EpisodePromptSource, 'id' | 'scopeType' | 'chatId'>,
  botSelfId?: string,
): { readonly participantUsers: Set<string>; readonly chatUsers: Set<string> } {
  const participantUsers = new Set<string>();
  const chatUsers = new Set<string>();
  if (ep.scopeType === 'dm') {
    participantUsers.add(ep.chatId);
    chatUsers.add(ep.chatId);
  } else {
    for (const uid of store.listEpisodeParticipants(ep.id)) {
      participantUsers.add(uid);
      chatUsers.add(uid);
    }
    for (const uid of store.listChatMemberIds('group', ep.chatId)) {
      chatUsers.add(uid);
    }
  }
  if (botSelfId) {
    participantUsers.add(botSelfId);
    chatUsers.add(botSelfId);
  }
  return { participantUsers, chatUsers };
}

/** Trims a string and truncates it by Unicode code points; returns undefined for non-strings or blank values. */
export function trimString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const chars = [...trimmed];
  return chars.length <= maxChars ? trimmed : chars.slice(0, maxChars).join('');
}

/** Parses a deduplicated list of non-empty string IDs, tolerating safe integer numbers emitted by LLMs. */
export function parseStringIdList(value: unknown, maxItems: number, maxChars = 128): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const raw = typeof item === 'number' && Number.isSafeInteger(item) ? String(item) : item;
    const str = trimString(raw, maxChars);
    if (!str || seen.has(str)) continue;
    seen.add(str);
    out.push(str);
    if (out.length >= maxItems) break;
  }
  return out;
}

export interface SemanticCoreFields {
  readonly category: SemanticCategory;
  readonly subCategory: UserProfileSubCategory | null;
  readonly facet: SemanticFacet | null;
  readonly subjectId: string | null;
  readonly certainty: SemanticCertainty;
  readonly temporalType: SemanticTemporalType;
  readonly validUntil: number | null;
}

export interface ParseSemanticCoreOptions {
  /** Scene scope type (`'dm'` or `'group'`), used to guard group-only facets like `group_role`. */
  readonly scopeType?: EpisodeScopeType;
}

/** Validates and normalizes the shared semantic metadata fields used by Stage 2 and Stage 3 model parsers. */
export function parseSemanticCoreFields(
  item: Record<string, unknown>,
  timeZone: string,
  options?: ParseSemanticCoreOptions,
): SemanticCoreFields | undefined {
  let category = item.category as SemanticCategory;
  if (!SEMANTIC_CATEGORIES.has(category)) return undefined;

  const rawFacet = trimString(item.facet, 64);
  let facet: SemanticFacet | null = isSemanticFacet(rawFacet) ? rawFacet : null;

  // Guardrail 2 (scope / domain_fact boundary): degrade out-of-scope facets to null without dropping the item.
  if (facet !== null) {
    const meta: FacetMeta = FACET_META[facet];
    if (
      category === 'domain_fact'
      || (options?.scopeType === 'dm' && (meta.groupOnly || meta.category === 'group_context'))
    ) {
      facet = null;
    }
  }

  let subCategory: UserProfileSubCategory | null = null;
  if (facet !== null) {
    // Guardrail 1 (auto-correction): FACET_META is authoritative for category / subCategory.
    const meta = FACET_META[facet];
    category = meta.category;
    subCategory = meta.subCategory;
  } else if (category === 'user_profile') {
    if (!PROFILE_SUB_CATEGORIES.has(item.subCategory as UserProfileSubCategory)) return undefined;
    subCategory = item.subCategory as UserProfileSubCategory;
  }

  const subjectId = trimString(item.subjectId, 128) ?? null;
  const certainty: SemanticCertainty = item.certainty === 'explicit' ? 'explicit' : 'inferred';
  const temporalType: SemanticTemporalType = item.temporalType === 'transient' ? 'transient' : 'permanent';
  const validUntil = temporalType === 'transient' ? parseFactValidUntil(item.validUntil, timeZone) : null;

  // Guardrail 3 (transient protection): transient states must not carry single-value / non-transient facets.
  if (facet !== null && temporalType === 'transient' && !FACET_META[facet].transientAllowed) {
    facet = null;
  }

  return { category, subCategory, facet, subjectId, certainty, temporalType, validUntil };
}
