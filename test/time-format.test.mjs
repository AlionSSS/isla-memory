import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeConfig } from '../dist/config/config.js';
import { formatInstant, formatLocalDate, parseCalendarDate, parseFactValidUntil } from '../dist/common/time-format.js';

const shanghai = 'Asia/Shanghai';
const at = Date.UTC(2025, 11, 5, 11, 52, 0);

test('prompt instants carry the local offset and weekday', () => {
  assert.equal(formatInstant(at, shanghai), '2025-12-05T19:52:00+08:00 Friday');
  // The offset is recomputed per instant, so both sides of a DST switch stay correct.
  assert.equal(formatInstant(Date.UTC(2025, 6, 1, 16, 0, 0), 'America/New_York'), '2025-07-01T12:00:00-04:00 Tuesday');
  assert.equal(formatInstant(Date.UTC(2025, 11, 5, 16, 0, 0), 'America/New_York'), '2025-12-05T11:00:00-05:00 Friday');
});

test('a date-only bound means the end of that local day', () => {
  assert.equal(parseFactValidUntil('2025-12-07', shanghai), Date.UTC(2025, 11, 7, 15, 59, 59, 999));
  assert.equal(parseFactValidUntil('2025-12-07 Sunday', 'UTC'), Date.UTC(2025, 11, 7, 23, 59, 59, 999));
  assert.equal(parseFactValidUntil('2025-12-07 周日', shanghai), Date.UTC(2025, 11, 7, 15, 59, 59, 999));
});

test('an explicit offset wins over the configured zone', () => {
  assert.equal(parseFactValidUntil('2025-12-07T22:00:00+08:00', 'UTC'), Date.UTC(2025, 11, 7, 14, 0, 0));
  assert.equal(parseFactValidUntil('2025-12-07T22:00:00Z', shanghai), Date.UTC(2025, 11, 7, 22, 0, 0));
  assert.equal(parseFactValidUntil('2025-12-07T22:00', shanghai), Date.UTC(2025, 11, 7, 14, 0, 0));
});

test('malformed or missing bounds degrade to null instead of failing the batch', () => {
  assert.equal(parseFactValidUntil(null, shanghai), null);
  assert.equal(parseFactValidUntil('tomorrow', shanghai), null);
  assert.equal(parseFactValidUntil('2025-02-30', shanghai), null);
  assert.equal(parseFactValidUntil('1899-01-01', shanghai), null);
  assert.equal(parseFactValidUntil(0, shanghai), null);
  assert.equal(formatLocalDate(at, shanghai), '2025-12-05');
  assert.equal(parseCalendarDate('2025-12-05'), '2025-12-05');
  assert.equal(parseCalendarDate('2025-02-29'), null);
});

test('timeZone is validated and defaults to Asia/Shanghai', () => {
  const config = mergeConfig({}, {});
  assert.equal(config.timeZone, 'Asia/Shanghai');
  assert.equal(mergeConfig({}, { timeZone: 'America/New_York' }).timeZone, 'America/New_York');
  assert.throws(() => mergeConfig({}, { timeZone: 'Mars/Olympus' }), TypeError);
  assert.throws(() => mergeConfig({}, { timeZone: '' }), TypeError);
});
