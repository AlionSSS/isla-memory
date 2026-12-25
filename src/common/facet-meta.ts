import type { SemanticCategory, SemanticFacet, UserProfileSubCategory } from '../types.js';

export type FacetCardinality = 'single' | 'multi';

export interface FacetMeta {
  readonly category: Exclude<SemanticCategory, 'domain_fact'>;
  readonly subCategory: UserProfileSubCategory | null;
  readonly cardinality: FacetCardinality;
  /** Display / retention priority: 0 (highest) .. 2; `null` facet falls back to 3. */
  readonly priority: 0 | 1 | 2;
  /** Whether a `transient` semantic memory is allowed to keep this facet. */
  readonly transientAllowed: boolean;
  /** Restricted to `group_member` scope only (never `dm`). */
  readonly groupOnly?: true;
}

/**
 * Single source of truth for the 14 functional single-choice semantic facets.
 * Purely descriptive long-tail facts and all `domain_fact` rows stay `facet = null`.
 */
export const FACET_META = {
  real_name:        { category: 'user_profile',  subCategory: 'identity',      cardinality: 'single', priority: 0, transientAllowed: false },
  alias:            { category: 'user_profile',  subCategory: 'identity',      cardinality: 'multi',  priority: 0, transientAllowed: false },
  group_role:       { category: 'user_profile',  subCategory: 'identity',      cardinality: 'multi',  priority: 0, transientAllowed: false, groupOnly: true },
  gender:           { category: 'user_profile',  subCategory: 'identity',      cardinality: 'single', priority: 1, transientAllowed: false },
  occupation:       { category: 'user_profile',  subCategory: 'identity',      cardinality: 'single', priority: 1, transientAllowed: false },
  location:         { category: 'user_profile',  subCategory: 'personal_fact', cardinality: 'single', priority: 1, transientAllowed: false },
  timezone:         { category: 'user_profile',  subCategory: 'personal_fact', cardinality: 'single', priority: 1, transientAllowed: false },
  birthday:         { category: 'user_profile',  subCategory: 'personal_fact', cardinality: 'single', priority: 2, transientAllowed: false },
  external_account: { category: 'user_profile',  subCategory: 'personal_fact', cardinality: 'multi',  priority: 2, transientAllowed: false },
  comm_style:       { category: 'user_profile',  subCategory: 'preference',    cardinality: 'multi',  priority: 0, transientAllowed: false },
  routine:          { category: 'user_profile',  subCategory: 'preference',    cardinality: 'single', priority: 2, transientAllowed: true },
  group_purpose:    { category: 'group_context', subCategory: null,            cardinality: 'single', priority: 0, transientAllowed: false },
  group_rule:       { category: 'group_context', subCategory: null,            cardinality: 'multi',  priority: 0, transientAllowed: false },
  group_vibe:       { category: 'group_context', subCategory: null,            cardinality: 'single', priority: 1, transientAllowed: false },
} as const satisfies Record<SemanticFacet, FacetMeta>;

export const SEMANTIC_FACETS: readonly SemanticFacet[] = Object.keys(FACET_META) as SemanticFacet[];

const SEMANTIC_FACET_SET: ReadonlySet<string> = new Set(SEMANTIC_FACETS);

export function isSemanticFacet(value: unknown): value is SemanticFacet {
  return typeof value === 'string' && SEMANTIC_FACET_SET.has(value);
}
