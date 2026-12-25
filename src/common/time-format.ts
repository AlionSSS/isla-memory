/**
 * Wall-clock time for the extraction prompt.
 *
 * The model reads Chinese text, so it must see the local date the speakers see, not UTC: a message
 * sent at 00:30 in UTC+8 is already the next day locally, and a UTC rendering would shift every
 * "today"/"this weekend" by one day. Every prompt instant therefore carries its own numeric offset
 * and weekday, while the engine keeps storing plain Unix milliseconds.
 */

import { DEFAULT_TIME_ZONE } from '../config/constraints.js';

export const defaultTimeZone = DEFAULT_TIME_ZONE;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', weekday: 'long',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  formatters.set(timeZone, created);
  return created;
}

/** Validates an IANA time zone and returns it unchanged, so callers can normalize config in place. */
export function checkTimeZone(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) throw new TypeError('Invalid timeZone');
  try {
    formatterFor(value);
  } catch {
    throw new TypeError(`Invalid timeZone: ${value}`);
  }
  return value;
}

interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: string;
}

function partsOf(ms: number, timeZone: string): WallClock {
  const parts = formatterFor(timeZone).formatToParts(ms);
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return {
    year: Number(read('year')),
    month: Number(read('month')),
    day: Number(read('day')),
    hour: Number(read('hour')),
    minute: Number(read('minute')),
    second: Number(read('second')),
    weekday: read('weekday'),
  };
}

/** Minutes the zone is ahead of UTC at this instant; recomputed per instant so DST stays correct. */
function offsetMinutes(ms: number, timeZone: string): number {
  const wall = partsOf(ms, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return Math.round((asUtc - Math.floor(ms / 1_000) * 1_000) / 60_000);
}

const pad = (value: number): string => String(value).padStart(2, '0');

/**
 * Renders `2025-12-05T19:52:00+08:00 Friday`: an ISO 8601 timestamp (parseable on its own) plus a
 * weekday the model can use without calendar arithmetic. Only the prompt sees this shape.
 */
export function formatInstant(ms: number, timeZone: string = defaultTimeZone): string {
  const wall = partsOf(ms, timeZone);
  const offset = offsetMinutes(ms, timeZone);
  const absolute = Math.abs(offset);
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}` +
    `${offset < 0 ? '-' : '+'}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)} ${wall.weekday}`;
}

/** Formats Unix milliseconds into the local calendar date `YYYY-MM-DD` in `timeZone`. */
export function formatLocalDate(ms: number, timeZone: string = defaultTimeZone): string {
  const wall = partsOf(ms, timeZone);
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}`;
}

const dateOnlyPattern = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Validates a calendar date string `YYYY-MM-DD` (including leap-year day counts) and returns it, or `null`. */
export function parseCalendarDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = dateOnlyPattern.exec(trimmed);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  return `${year}-${pad(month)}-${pad(day)}`;
}

const weekdaySuffix = /\s+(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?|(?:周|星期|礼拜)[一二三四五六日天])\s*$/iu;

const isoPattern = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?)?$/u;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Converts a wall-clock reading in `timeZone` to an absolute instant, tolerating DST boundaries. */
function wallClockToUtc(
  year: number, month: number, day: number, hour: number, minute: number, second: number,
  millisecond: number, timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const first = offsetMinutes(wall, timeZone);
  const guess = wall - first * 60_000;
  const second_ = offsetMinutes(guess, timeZone);
  return second_ === first ? guess : wall - second_ * 60_000;
}

/** Converts a validated `YYYY-MM-DD` local calendar date to its inclusive start/end UTC ms in `timeZone`. */
export function localDayStartMs(dateStr: string, timeZone: string = defaultTimeZone): number {
  const [year, month, day] = dateStr.split('-').map(Number);
  return wallClockToUtc(year!, month!, day!, 0, 0, 0, 0, timeZone);
}

export function localDayEndMs(dateStr: string, timeZone: string = defaultTimeZone): number {
  const [year, month, day] = dateStr.split('-').map(Number);
  return wallClockToUtc(year!, month!, day!, 23, 59, 59, 999, timeZone);
}

/**
 * Reads a model-supplied validity bound. Accepts `2025-12-07` (end of that local day), an ISO
 * instant with or without an offset, and a trailing weekday note in English or Chinese. Anything
 * malformed becomes `null` instead of failing the batch: one odd date must not discard good claims.
 */
export function parseFactValidUntil(value: unknown, timeZone: string = defaultTimeZone): number | null {
  if (value === null || value === undefined) return null;
  // Tolerate the previous prompt generation, which asked for Unix milliseconds.
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  const match = isoPattern.exec(value.trim().replace(weekdaySuffix, '').trim());
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;

  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 23;
  const minute = hasTime ? Number(match[5]) : 59;
  const second = hasTime ? Number(match[6] ?? '0') : 59;
  const millisecond = hasTime ? Number((match[7] ?? '0').padEnd(3, '0')) : 999;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const zone = match[8];
  let instant: number;
  if (zone === undefined) {
    instant = wallClockToUtc(year, month, day, hour, minute, second, millisecond, timeZone);
  } else {
    const wall = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
    if (zone === 'Z') {
      instant = wall;
    } else {
      const hours = Number(zone.slice(1, 3));
      const minutes = Number(zone.slice(4, 6));
      if (hours > 23 || minutes > 59) return null;
      instant = wall - (zone.startsWith('-') ? -1 : 1) * (hours * 60 + minutes) * 60_000;
    }
  }
  return Number.isSafeInteger(instant) && instant > 0 ? instant : null;
}
