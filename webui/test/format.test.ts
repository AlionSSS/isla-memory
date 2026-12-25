import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  categoryLabel,
  facetLabel,
  formatBytes,
  formatNumber,
  formatRelative,
  formatTime,
  outcomeLabel,
  scopeLabel,
  statusLabel,
  statusTone,
} from '../src/utils/format.ts';

test('formatBytes handles edge cases and unit scaling', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(Number.NaN), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(1024 * 1024 * 120), '120 MB');
});

test('formatNumber formats finite values and falls back safely', () => {
  assert.equal(formatNumber(3.14159, 2), '3.14');
  assert.equal(formatNumber(null, 2, '—'), '—');
  assert.equal(formatNumber(undefined, 1, 'N/A'), 'N/A');
  assert.equal(formatNumber(Number.POSITIVE_INFINITY, 2, '—'), '—');
});

test('formatTime and formatRelative handle timestamps cleanly', () => {
  assert.equal(formatTime(null), '—');
  assert.equal(formatTime(0), '—');
  assert.match(formatTime(1_700_000_000_000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(formatRelative(null), '从未');
  assert.match(formatRelative(Date.now() - 10_000), /^\d+s 前$/);
  assert.match(formatRelative(Date.now() + 30_000), /^\d+s 后$/);
});

test('domain label formatters map known codes and preserve unknowns', () => {
  assert.equal(scopeLabel('dm'), '私聊记忆');
  assert.equal(scopeLabel('group_member'), '群内个人记忆');
  assert.equal(scopeLabel('group'), '群共享上下文');
  assert.equal(scopeLabel('custom'), 'custom');

  assert.equal(categoryLabel('user_profile', 'identity'), '个体画像 · 身份属性');
  assert.equal(categoryLabel('user_profile', 'preference'), '个体画像 · 偏好');
  assert.equal(categoryLabel('group_context'), '群体语境');
  assert.equal(categoryLabel('domain_fact'), '领域事实');

  assert.equal(statusLabel('confirmed'), '已生效');
  assert.equal(statusLabel('tentative'), '观察期');
  assert.equal(statusLabel('superseded'), '已替代');
  assert.equal(statusLabel('expired'), '已过期');
  assert.equal(statusTone('confirmed'), 'success');
  assert.equal(statusTone('tentative'), 'tentative');
  assert.equal(statusTone('superseded'), 'neutral');
  assert.equal(statusTone('expired'), 'neutral');
  assert.equal(outcomeLabel('open_question'), '待定问题');

  assert.equal(facetLabel(null), null);
  assert.equal(facetLabel(undefined), null);
  assert.equal(facetLabel('real_name'), '本名');
  assert.equal(facetLabel('alias'), '称呼');
  assert.equal(facetLabel('group_role'), '群内角色');
  assert.equal(facetLabel('comm_style'), '沟通偏好');
  assert.equal(facetLabel('group_rule'), '群规');
  assert.equal(facetLabel('unknown_facet'), 'unknown_facet');
});
