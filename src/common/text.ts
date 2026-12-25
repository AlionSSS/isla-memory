const EVIDENCE_STOPWORDS: ReadonlySet<string> = new Set([
  '的', '了', '吗', '呢', '啊', '是', '有', '在', '谁', '什么', '怎么', '哪个', '哪里', '哪儿', '何时', '请问',
  'a', 'an', 'the', 'is', 'are', 'what', 'where', 'when', 'who', 'did', 'does',
  '多少', '这个', '那个',
  '还是', '一样', '之前', '上次', '昨天', '今天', '明天', '还', '可以',
  '我', '你', '他', '她', '我们', '你们', '他们', '大家', '那里', '好',
  'was', 'were', 'be', 'to', 'of', 'for', 'at', 'in', 'on', 'it', 'this', 'that', 'do', 'how', 'can',
  'i', 'you', 'he', 'she', 'we', 'they', 'not', 'or', 'and', 'same', 'last', 'yesterday', 'today', 'tomorrow',
]);

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });

function words(text: string): string[] {
  return Array.from(segmenter.segment(text.normalize('NFKC')), (part) => part.isWordLike ? part.segment : '')
    .filter(Boolean);
}

/**
 * Date and time literals, matched in this order so a longer span wins: `2026-12-07`, then
 * `15:22-15:31`, then `12-07`. Month and day are range-checked so time ranges and numeric
 * ranges (`3-5`) never read as dates.
 */
const literalPattern =
  /\d{4}-(?:\d{1,2})-(?:\d{1,2})|(?:[01]?\d|2[0-3]):[0-5]\d(?:-(?:[01]?\d|2[0-3]):[0-5]\d)?|(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])/gu;

/**
 * Separator-free tokens for date/time literals. FTS5's `unicode61` treats `-` and `:` as
 * separators, so `2026-12-07` would only ever index as `2026|12|07` and a query for the whole
 * date would degrade into `"2026" OR "12" OR "07"`. Keeping both the fragments and these tokens
 * lets a whole-date query match exactly while partial mentions still hit.
 */
function literalTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const [literal] of text.matchAll(literalPattern)) {
    if (literal.includes(':')) {
      for (const clock of literal.split('-')) {
        const [hour = '0', minute = '00'] = clock.split(':');
        tokens.push(`t${hour.padStart(2, '0')}${minute}`);
      }
      continue;
    }
    const [first = '', second = '', third = ''] = literal.split('-');
    const isFullDate = literal.split('-').length === 3;
    const year = isFullDate ? first : '';
    const month = isFullDate ? second : first;
    const day = isFullDate ? third : second;
    const monthDay = `d${month.padStart(2, '0')}${day.padStart(2, '0')}`;
    if (year) tokens.push(`d${year}${monthDay.slice(1)}`, monthDay);
    else tokens.push(monthDay);
  }
  return tokens;
}

/** Index tokens: ICU words plus the separator-free date/time literals above. */
function tokens(text: string): string[] {
  return [...words(text), ...literalTokens(text.normalize('NFKC'))];
}

export function segmentForIndex(text: string): string {
  return tokens(text).join(' ');
}

export function evidenceTerms(text: string, limit?: number): Set<string> {
  const terms = [...new Set(tokens(text))].slice(0, limit).map(word => word.toLowerCase());
  return new Set(terms.filter(term => !EVIDENCE_STOPWORDS.has(term)));
}

/** Evidence weight by token length: one character 0.5, two characters 1, three or more 1.5. */
export function termWeight(term: string): number {
  const length = [...term].length;
  return length <= 1 ? 0.5 : length === 2 ? 1 : 1.5;
}

/** Total evidence weight of a query term set. */
export function evidenceWeight(queryTerms: ReadonlySet<string>): number {
  let total = 0;
  for (const term of queryTerms) total += termWeight(term);
  return total;
}

/** Weighted sum of the query terms that `text` covers. */
export function evidenceOverlap(queryTerms: ReadonlySet<string>, text: string): number {
  if (queryTerms.size === 0) return 0;
  const present = new Set(tokens(text).map(word => word.toLowerCase()));
  let covered = 0;
  for (const term of queryTerms) {
    if (present.has(term)) covered += termWeight(term);
  }
  return covered;
}

export function validateQuery(text: unknown): asserts text is string {
  if (typeof text !== 'string' || text.length > 2_000) throw new TypeError('Expected a query of at most 2000 characters');
}

export function ftsQuery(text: unknown): string {
  validateQuery(text);
  return [...new Set(tokens(text))].slice(0, 32).map((word) => `"${word.replaceAll('"', '""')}"`).join(' OR ');
}

export function requiredText(text: unknown, max: number, field: string): string {
  if (typeof text !== 'string' || text.length > max || text.includes('\0') || !text.trim()) {
    throw new TypeError(`${field} must be nonempty text of at most ${max} characters`);
  }
  return text.trim();
}

/** NFKC + lowercase: the fold behind nickname aliases and keyword containment. */
export function foldText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** Invisible decorations display cards may carry: format chars and hangul fillers. */
const invisible = /[\p{C}\u115F\u1160\u2028\u2029]/gu;

/** Fold text the way a plain-text mention looks: NFKC + lowercase + no invisible decorations. */
export function foldMention(text: string): string {
  return foldText(text).replace(invisible, '');
}

/** Whether a folded string may be matched as somebody's mention. */
function mentionKey(key: string): boolean {
  return key.length >= 2 && key.length <= 64 && /\p{L}/u.test(key) && key === key.trim();
}

/** Prefix emitted by Stage 2 for compact `alias` / `real_name` facets, stripped before mention matching. */
const nameFacetPrefix = /^(?:称呼|昵称|外号|姓名|本名)[:：]\s*/u;

/** Strips a leading `称呼：`/`本名：` style prefix from an `alias` or `real_name` semantic content. */
export function stripNameFacetPrefix(content: string): string {
  return content.trim().replace(nameFacetPrefix, '').trim();
}

/**
 * Forms of `name` a plain-text mention may use: just the folded whole. Invisible
 * card decorations are stripped first, so a card such as `poi◌~喵` matches
 * however its decorations were typed. Short handles (`poi`) are separate
 * nickname items the profile learns over time — never fragments of one name,
 * so `blue lira` cannot drag in `Blue Li`.
 */
export function mentionForms(name: string): string[] {
  const whole = foldMention(name);
  return mentionKey(whole) ? [whole] : [];
}

/** Whether `text` mentions `name` by one of its whole forms (both folded here). */
export function aliasMentioned(text: string, name: string): boolean {
  const haystack = foldMention(text);
  return mentionForms(name).some(alias => haystack.includes(alias));
}

/** `foldText` with trimmed and collapsed whitespace: the key that dedupes query text. */
export function foldKey(text: string): string {
  return foldText(text).trim().replace(/\s+/gu, ' ');
}

const trailingPunctuation = /[.。!！?？,，;；:：、"'“”‘’]+$/u;

/** `foldText` with collapsed whitespace, stripped trailing punctuation, then trimmed: the profile dedupe key. */
export function foldDedupe(text: string): string {
  return foldText(text).replace(/\s+/gu, ' ').replace(trailingPunctuation, '').trim();
}

export function containsKeyword(value: unknown, keyword: unknown): number {
  return Number(typeof value === 'string' && typeof keyword === 'string' && keyword !== '' && foldText(value).includes(foldText(keyword)));
}

export function resultLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError('limit must be 1..100');
  return limit;
}
