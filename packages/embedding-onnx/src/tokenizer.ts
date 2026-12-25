import { readFile } from 'node:fs/promises';
import type { OnnxTokenizer, TokenizedBatch } from './types.js';

type NormalizerFn = (text: string) => string;

interface RawNormalizer {
  readonly type?: string;
  readonly normalizers?: readonly RawNormalizer[];
  readonly lowercase?: boolean;
  readonly strip_accents?: boolean | null;
  readonly clean_text?: boolean;
  readonly handle_chinese_chars?: boolean;
  readonly left?: boolean;
  readonly right?: boolean;
  readonly pattern?: { readonly String?: string; readonly Regex?: string };
  readonly content?: string;
}

interface RawAddedToken {
  readonly id?: number;
  readonly content?: string;
  readonly special?: boolean;
}

interface RawPostProcessor {
  readonly type?: string;
  readonly cls?: readonly [string, number];
  readonly sep?: readonly [string, number];
  readonly single?: readonly Readonly<Record<string, unknown>>[];
  readonly special_tokens?: Readonly<Record<string, { readonly ids?: readonly number[] }>>;
  readonly processors?: readonly RawPostProcessor[];
}

interface RawTokenizerJson {
  readonly normalizer?: RawNormalizer | null;
  readonly pre_tokenizer?: Readonly<Record<string, unknown>> | null;
  readonly post_processor?: RawPostProcessor | null;
  readonly padding?: { readonly pad_id?: number; readonly pad_token?: string } | null;
  readonly added_tokens?: readonly RawAddedToken[];
  readonly model?: {
    readonly type?: string;
    readonly unk_id?: number;
    readonly unk_token?: string;
    readonly continuing_subword_prefix?: string;
    readonly max_input_chars_per_word?: number;
    readonly vocab?: unknown;
  };
}

function stripCombiningMarks(text: string): string {
  return text.normalize('NFD').replace(/\p{Mn}/gu, '');
}

function cleanControlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code === 0 || code === 0xfffd) continue;
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      out += ' ';
      continue;
    }
    if ((code < 0x20 || (code >= 0x7f && code <= 0x9f)) && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      continue;
    }
    out += ch;
  }
  return out;
}

function buildNormalizer(raw: RawNormalizer | null | undefined): NormalizerFn {
  if (!raw || typeof raw !== 'object') return (text) => text;
  switch (raw.type) {
    case 'Sequence': {
      const fns = (raw.normalizers ?? []).map((item) => buildNormalizer(item));
      return (text) => {
        let out = text;
        for (const fn of fns) out = fn(out);
        return out;
      };
    }
    case 'NFC':
      return (text) => text.normalize('NFC');
    case 'NFD':
      return (text) => text.normalize('NFD');
    case 'NFKC':
    case 'Precompiled':
      return (text) => text.normalize('NFKC');
    case 'NFKD':
      return (text) => text.normalize('NFKD');
    case 'Lowercase':
      return (text) => text.toLowerCase();
    case 'StripAccents':
      return stripCombiningMarks;
    case 'Strip': {
      const left = raw.left !== false;
      const right = raw.right !== false;
      return (text) => {
        if (left && right) return text.trim();
        if (left) return text.trimStart();
        if (right) return text.trimEnd();
        return text;
      };
    }
    case 'BertNormalizer': {
      const clean = raw.clean_text !== false;
      const lower = raw.lowercase !== false;
      const stripAccents = raw.strip_accents ?? lower;
      return (text) => {
        let out = clean ? cleanControlChars(text) : text;
        if (lower) out = out.toLowerCase();
        if (stripAccents) out = stripCombiningMarks(out);
        return out;
      };
    }
    case 'Replace': {
      const replacement = typeof raw.content === 'string' ? raw.content : '';
      if (typeof raw.pattern?.String === 'string') {
        const needle = raw.pattern.String;
        return (text) => (needle ? text.split(needle).join(replacement) : text);
      }
      if (typeof raw.pattern?.Regex === 'string') {
        try {
          const regex = new RegExp(raw.pattern.Regex, 'gu');
          return (text) => text.replace(regex, replacement);
        } catch {
          return (text) => text;
        }
      }
      return (text) => text;
    }
    default:
      return (text) => text;
  }
}

function findPostProcessorTokens(
  processor: RawPostProcessor | null | undefined,
  tokenToId: ReadonlyMap<string, number>,
): { bosId?: number; eosId?: number } {
  if (!processor || typeof processor !== 'object') return {};
  if (processor.type === 'Sequence' && Array.isArray(processor.processors)) {
    for (const child of processor.processors) {
      const resolved = findPostProcessorTokens(child, tokenToId);
      if (resolved.bosId !== undefined || resolved.eosId !== undefined) return resolved;
    }
    return {};
  }
  if (Array.isArray(processor.cls) && Array.isArray(processor.sep)) {
    const bosId = typeof processor.cls[1] === 'number' ? processor.cls[1] : tokenToId.get(processor.cls[0]);
    const eosId = typeof processor.sep[1] === 'number' ? processor.sep[1] : tokenToId.get(processor.sep[0]);
    return {
      ...(bosId === undefined ? {} : { bosId }),
      ...(eosId === undefined ? {} : { eosId }),
    };
  }
  if (processor.type === 'TemplateProcessing' && Array.isArray(processor.single)) {
    let seqSeen = false;
    let bosId: number | undefined;
    let eosId: number | undefined;
    for (const item of processor.single) {
      if ('Sequence' in item) {
        seqSeen = true;
        continue;
      }
      const spec = item.SpecialToken as { readonly id?: string } | undefined;
      if (!spec?.id) continue;
      const fromMap = processor.special_tokens?.[spec.id]?.ids?.[0];
      const resolvedId = typeof fromMap === 'number' ? fromMap : tokenToId.get(spec.id);
      if (resolvedId === undefined) continue;
      if (!seqSeen && bosId === undefined) bosId = resolvedId;
      else if (seqSeen && eosId === undefined) eosId = resolvedId;
    }
    return {
      ...(bosId === undefined ? {} : { bosId }),
      ...(eosId === undefined ? {} : { eosId }),
    };
  }
  return {};
}

function buildTokenLookup(
  baseLookup: ReadonlyMap<string, number>,
  addedTokens: readonly RawAddedToken[] | undefined,
): Map<string, number> {
  const map = new Map(baseLookup);
  for (const item of addedTokens ?? []) {
    if (typeof item?.content === 'string' && typeof item.id === 'number') {
      map.set(item.content, item.id);
    }
  }
  return map;
}

function resolveSpecialIds(raw: RawTokenizerJson, lookup: ReadonlyMap<string, number>) {
  const fromPost = findPostProcessorTokens(raw.post_processor, lookup);
  const bosId = fromPost.bosId ?? lookup.get('<s>') ?? lookup.get('[CLS]');
  const eosId = fromPost.eosId ?? lookup.get('</s>') ?? lookup.get('[SEP]');
  const padId =
    (typeof raw.padding?.pad_id === 'number' ? raw.padding.pad_id : undefined) ??
    (raw.padding?.pad_token ? lookup.get(raw.padding.pad_token) : undefined) ??
    lookup.get('<pad>') ??
    lookup.get('[PAD]') ??
    0;
  const unkId =
    (typeof raw.model?.unk_id === 'number' ? raw.model.unk_id : undefined) ??
    (raw.model?.unk_token ? lookup.get(raw.model.unk_token) : undefined) ??
    lookup.get('<unk>') ??
    lookup.get('[UNK]') ??
    0;
  return { bosId, eosId, padId, unkId };
}

function resolveMetaspaceReplacement(pre: Readonly<Record<string, unknown>> | null | undefined): {
  replacement: string;
  prepend: boolean;
} {
  const defaultMeta = { replacement: '\u2581', prepend: true };
  if (!pre || typeof pre !== 'object') return defaultMeta;
  if (pre.type === 'Metaspace') {
    const replacement = typeof pre.replacement === 'string' && pre.replacement ? pre.replacement : '\u2581';
    const prepend = pre.prepend_scheme !== 'never' && pre.add_prefix_space !== false;
    return { replacement, prepend };
  }
  if (pre.type === 'Sequence' && Array.isArray(pre.pretokenizers)) {
    for (const child of pre.pretokenizers) {
      if (child && typeof child === 'object' && (child as { type?: string }).type === 'Metaspace') {
        return resolveMetaspaceReplacement(child as Readonly<Record<string, unknown>>);
      }
    }
  }
  return defaultMeta;
}

function finalizeSequence(
  ids: readonly number[],
  bosId: number | undefined,
  eosId: number | undefined,
  maxSequenceLength: number,
): number[] {
  const overhead = (bosId !== undefined ? 1 : 0) + (eosId !== undefined ? 1 : 0);
  const budget = Math.max(0, maxSequenceLength - overhead);
  const sliced = ids.slice(0, budget);
  const out: number[] = [];
  if (bosId !== undefined && out.length < maxSequenceLength) out.push(bosId);
  out.push(...sliced);
  if (eosId !== undefined && out.length < maxSequenceLength) out.push(eosId);
  return out.slice(0, maxSequenceLength);
}

function createUnigramTokenizer(raw: RawTokenizerJson, normalizer: NormalizerFn): OnnxTokenizer {
  const rawVocab = raw.model?.vocab;
  if (!Array.isArray(rawVocab) || rawVocab.length === 0) {
    throw new TypeError('Unigram tokenizer.json requires a non-empty array model.vocab');
  }
  const pieceMap = new Map<string, { readonly id: number; readonly score: number }>();
  const tokenToId = new Map<string, number>();
  let maxPieceChars = 1;
  for (let id = 0; id < rawVocab.length; id++) {
    const entry = rawVocab[id];
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number') {
      throw new TypeError(`Invalid Unigram vocab entry at index ${id}`);
    }
    const piece = entry[0];
    tokenToId.set(piece, id);
    pieceMap.set(piece, { id, score: entry[1] });
    const charLen = Array.from(piece).length;
    if (charLen > maxPieceChars) maxPieceChars = charLen;
  }

  const lookup = buildTokenLookup(tokenToId, raw.added_tokens);
  const special = resolveSpecialIds(raw, lookup);
  const metaspace = resolveMetaspaceReplacement(raw.pre_tokenizer);

  const encodeText = (input: string): number[] => {
    const normalized = normalizer(input);
    const trimmed = normalized.trim();
    if (!trimmed) return [];
    const prepared = `${metaspace.prepend ? metaspace.replacement : ''}${trimmed.replace(/\s+/g, metaspace.replacement)}`;
    const chars = Array.from(prepared);
    const n = chars.length;
    const bestScore = new Float64Array(n + 1);
    const prevIdx = new Int32Array(n + 1);
    const chosenId = new Int32Array(n + 1);
    bestScore.fill(-Infinity);
    bestScore[0] = 0;

    for (let start = 0; start < n; start++) {
      const base = bestScore[start]!;
      if (base === -Infinity) continue;
      let substr = '';
      const limit = Math.min(n, start + maxPieceChars);
      let matchedAny = false;
      for (let end = start + 1; end <= limit; end++) {
        substr += chars[end - 1]!;
        const entry = pieceMap.get(substr);
        if (!entry) continue;
        matchedAny = true;
        const candidate = base + entry.score;
        if (candidate > bestScore[end]!) {
          bestScore[end] = candidate;
          prevIdx[end] = start;
          chosenId[end] = entry.id;
        }
      }
      if (!matchedAny) {
        const candidate = base - 100;
        if (candidate > bestScore[start + 1]!) {
          bestScore[start + 1] = candidate;
          prevIdx[start + 1] = start;
          chosenId[start + 1] = special.unkId;
        }
      }
    }

    const reversed: number[] = [];
    for (let cursor = n; cursor > 0; cursor = prevIdx[cursor]!) {
      reversed.push(chosenId[cursor]!);
    }
    reversed.reverse();
    return reversed;
  };

  return buildBatchTokenizer(encodeText, special);
}

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2ebef) ||
    (code >= 0x2f800 && code <= 0x2fa1f)
  );
}

function isPunctuation(ch: string, code: number): boolean {
  if ((code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126)) {
    return true;
  }
  return /\p{P}/u.test(ch);
}

function splitBertBasicTokens(text: string): string[] {
  const words: string[] = [];
  let current = '';
  const flush = () => {
    if (current) {
      words.push(current);
      current = '';
    }
  };
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (/\s/u.test(ch)) {
      flush();
    } else if (isCjkCodePoint(code) || isPunctuation(ch, code)) {
      flush();
      words.push(ch);
    } else {
      current += ch;
    }
  }
  flush();
  return words;
}

function createWordPieceTokenizer(raw: RawTokenizerJson, normalizer: NormalizerFn): OnnxTokenizer {
  const rawVocab = raw.model?.vocab;
  if (!rawVocab || typeof rawVocab !== 'object' || Array.isArray(rawVocab)) {
    throw new TypeError('WordPiece tokenizer.json requires an object model.vocab');
  }
  const tokenToId = new Map<string, number>();
  for (const [token, id] of Object.entries(rawVocab as Record<string, unknown>)) {
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      throw new TypeError(`Invalid WordPiece token ID for "${token}"`);
    }
    tokenToId.set(token, id);
  }
  const lookup = buildTokenLookup(tokenToId, raw.added_tokens);
  const special = resolveSpecialIds(raw, lookup);
  const prefix = raw.model?.continuing_subword_prefix ?? '##';
  const maxChars = raw.model?.max_input_chars_per_word ?? 100;

  const encodeText = (input: string): number[] => {
    const normalized = normalizer(input);
    const words = splitBertBasicTokens(normalized);
    const output: number[] = [];
    for (const word of words) {
      const chars = Array.from(word);
      if (chars.length === 0) continue;
      if (chars.length > maxChars) {
        output.push(special.unkId);
        continue;
      }
      let start = 0;
      let bad = false;
      const subIds: number[] = [];
      while (start < chars.length) {
        let end = chars.length;
        let foundId: number | undefined;
        while (start < end) {
          const slice = chars.slice(start, end).join('');
          const piece = start > 0 ? `${prefix}${slice}` : slice;
          const id = lookup.get(piece);
          if (id !== undefined) {
            foundId = id;
            break;
          }
          end--;
        }
        if (foundId === undefined) {
          bad = true;
          break;
        }
        subIds.push(foundId);
        start = end;
      }
      if (bad) output.push(special.unkId);
      else output.push(...subIds);
    }
    return output;
  };

  return buildBatchTokenizer(encodeText, special);
}

function buildBatchTokenizer(
  encodeText: (input: string) => number[],
  special: { readonly bosId: number | undefined; readonly eosId: number | undefined; readonly padId: number },
): OnnxTokenizer {
  return {
    tokenizeBatch(texts: readonly string[], maxSequenceLength: number): TokenizedBatch {
      if (!Number.isInteger(maxSequenceLength) || maxSequenceLength < 1) {
        throw new RangeError('maxSequenceLength must be a positive integer');
      }
      const encoded = texts.map((text) => finalizeSequence(encodeText(text), special.bosId, special.eosId, maxSequenceLength));
      const seqLen = Math.max(1, encoded.reduce((max, row) => Math.max(max, row.length), 0));
      const batchSize = encoded.length;
      const inputIds = new Array<number>(batchSize * seqLen).fill(special.padId);
      const attentionMask = new Array<number>(batchSize * seqLen).fill(0);
      const tokenTypeIds = new Array<number>(batchSize * seqLen).fill(0);

      for (let rowIdx = 0; rowIdx < batchSize; rowIdx++) {
        const row = encoded[rowIdx]!;
        const offset = rowIdx * seqLen;
        for (let col = 0; col < row.length; col++) {
          inputIds[offset + col] = row[col]!;
          attentionMask[offset + col] = 1;
        }
      }
      return { batchSize, seqLen, inputIds, attentionMask, tokenTypeIds };
    },
  };
}

export function parseHuggingFaceTokenizer(raw: unknown): OnnxTokenizer {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Invalid tokenizer.json payload');
  }
  const parsed = raw as RawTokenizerJson;
  const normalizer = buildNormalizer(parsed.normalizer);
  const modelType = parsed.model?.type;
  if (modelType === 'Unigram') return createUnigramTokenizer(parsed, normalizer);
  if (modelType === 'WordPiece') return createWordPieceTokenizer(parsed, normalizer);
  throw new TypeError(
    `Unsupported tokenizer.json model.type "${String(modelType)}" (supported: Unigram, WordPiece; pass custom options.tokenizer for others)`,
  );
}

export async function loadHuggingFaceTokenizer(tokenizerPath: string): Promise<OnnxTokenizer> {
  const jsonText = await readFile(tokenizerPath, 'utf8');
  return parseHuggingFaceTokenizer(JSON.parse(jsonText));
}
