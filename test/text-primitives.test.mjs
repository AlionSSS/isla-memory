import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aliasMentioned,
  containsKeyword,
  evidenceTerms,
  foldDedupe,
  foldKey,
  foldText,
  mentionForms,
} from '../dist/common/text.js';

test('三种折叠语义各自保留，没有被合并成一种', () => {
  assert.equal(foldText('  Blue   Lira '), '  blue   lira ');
  assert.equal(foldKey('  Blue   Lira '), 'blue lira');
  // 尾标点前还有空白时不去标点，说明“去标点 → trim”的顺序保持不变
  assert.equal(foldDedupe('  每天早上   跑步！！ '), '每天早上 跑步!!');
  assert.equal(foldDedupe('每天早上   跑步！！'), '每天早上 跑步');
  assert.equal(foldKey('你好！！'), '你好!!');
  assert.equal(foldDedupe('你好！！'), '你好');
});

test('查询去重键折叠全半角与空白且不去尾标点', () => {
  assert.equal(foldKey('Blue  Lira'), foldKey(' blue lira '));
  assert.equal(foldKey('Blue  Lira'), foldKey('BLUE LIRA'));
  assert.equal(foldKey('全角ＡＢＣ'), foldKey('全角abc'));
  assert.notEqual(foldKey('晚安'), foldKey('晚安！'));
});

test('提及匹配仍在折叠后按整名命中', () => {
  assert.deepEqual(mentionForms('Blue Lira'), ['blue lira']);
  assert.deepEqual(mentionForms('Blue\u200BLira'), ['bluelira']);
  assert.deepEqual(mentionForms(' Ｂｌｕｅ '), []);
  assert.equal(aliasMentioned('他说 blue lira', 'Blue Lira'), true);
  assert.equal(aliasMentioned('他说 BLUELIRA 今天很忙', 'blue\u200blira'), true);
  assert.equal(aliasMentioned('他说 Blue Li', 'Blue Lira'), false);
});

test('关键词包含判断沿用同一种折叠', () => {
  assert.equal(containsKeyword('BLUE LIRA 在这里', 'blue lira'), 1);
  assert.equal(containsKeyword('ＢＬＵＥ', 'blue'), 1);
  assert.equal(containsKeyword('blue', 'blue'), 1);
  assert.equal(containsKeyword('blue', ''), 0);
  assert.equal(containsKeyword('blue', 'green'), 0);
  assert.equal(containsKeyword(undefined, 'blue'), 0);
});

test('evidenceTerms 过滤核心疑问词与对话停用词，保留实词', () => {
  const terms = evidenceTerms('我今天和昨天在哪里买的咖啡？What did you do yesterday for coffee?');
  for (const dropped of ['我', '今天', '昨天', '哪里', '的', 'what', 'did', 'you', 'do', 'yesterday', 'for']) {
    assert.ok(!terms.has(dropped), `evidenceTerms 应过滤停用词 ${dropped}`);
  }
  assert.ok(terms.has('咖啡'));
  assert.ok(terms.has('coffee'));
});
