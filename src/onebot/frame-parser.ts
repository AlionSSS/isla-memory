const LARGE_INT_ID_KEYS = new Set([
  'self_id',
  'user_id',
  'group_id',
  'message_id',
  'operator_id',
  'target_id',
  'sender_id',
  'qq',
  'id',
]);

function isWhitespace(ch: number): boolean {
  return ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d;
}

function isDigit(ch: number): boolean {
  return ch >= 0x30 && ch <= 0x39;
}

/**
 * Scans a raw JSON text frame and quotes bare integer values for known OneBot 64-bit ID fields
 * BEFORE `JSON.parse`, preventing IEEE-754 double precision loss without touching string contents.
 */
export function stringifyOneBotIntIds(rawJson: string): string {
  const len = rawJson.length;
  let out = '';
  let lastFlush = 0;
  let i = 0;

  while (i < len) {
    const ch = rawJson.charCodeAt(i);
    if (ch !== 0x22) { // '"'
      i += 1;
      continue;
    }

    // Scan JSON string literal
    const strStart = i;
    i += 1;
    let escaped = false;
    while (i < len) {
      const c = rawJson.charCodeAt(i);
      if (escaped) {
        escaped = false;
      } else if (c === 0x5c) { // '\\'
        escaped = true;
      } else if (c === 0x22) { // '"'
        i += 1;
        break;
      }
      i += 1;
    }
    const strEnd = i;

    // Peek ahead past whitespace to see if this string is an object key (followed by ':')
    let j = strEnd;
    while (j < len && isWhitespace(rawJson.charCodeAt(j))) j += 1;
    if (j >= len || rawJson.charCodeAt(j) !== 0x3a) { // ':'
      continue;
    }

    // Extract key name (all target ID keys are plain ASCII without escapes)
    const key = rawJson.slice(strStart + 1, strEnd - 1);
    if (!LARGE_INT_ID_KEYS.has(key)) continue;

    // Skip ':' and whitespace to locate the property value
    j += 1;
    while (j < len && isWhitespace(rawJson.charCodeAt(j))) j += 1;
    if (j >= len) break;

    const valStart = j;
    const first = rawJson.charCodeAt(j);
    if (first !== 0x2d && !isDigit(first)) continue; // not a number

    if (first === 0x2d) j += 1; // '-'
    const digitsStart = j;
    while (j < len && isDigit(rawJson.charCodeAt(j))) j += 1;
    if (j === digitsStart) continue; // bare '-' without digits

    // If followed by fractional or exponent part, leave untouched as float
    if (j < len) {
      const next = rawJson.charCodeAt(j);
      if (next === 0x2e || next === 0x65 || next === 0x45) { // '.', 'e', 'E'
        continue;
      }
    }

    const valEnd = j;
    out += rawJson.slice(lastFlush, valStart);
    out += `"${rawJson.slice(valStart, valEnd)}"`;
    lastFlush = valEnd;
    i = valEnd;
  }

  if (lastFlush === 0) return rawJson;
  return out + rawJson.slice(lastFlush);
}

/**
 * Parses a raw OneBot v11 WebSocket text frame into a plain object while preserving
 * 64-bit integer ID fields as exact strings.
 */
export function parseOneBotFrame(rawText: string): Record<string, unknown> | undefined {
  if (!rawText.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stringifyOneBotIntIds(rawText));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}
