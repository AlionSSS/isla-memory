// Each topic keeps the question and first two messages fixed; only the last message changes.
const topics = [
  ['venue', '北桥读书会本周在哪个房间？几点签到？', '北桥读书会本周 18:10 签到。',
    '北桥读书会本周用松厅。', '北桥读书会本周用杉厅。',
    '本周场地改到杉厅，前面说的松厅作废。', '松厅和杉厅两张本周确认单对不上，暂时找不到最终单。',
    '松厅取消了，新房间还没定。', '北桥读书会下周用杉厅。'],
  ['pickup', '西门午餐取餐点的柜号和领取截止时间是什么？', '西门午餐 12:40 截止领取。',
    '西门午餐在 K7 柜。', '西门午餐在 K9 柜。',
    '刚更新西门取餐通知：K7 不再用，午餐统一放 K9。', '西门本次的两份正式通知分别写 K7 和 K9，哪张算数还没确认。',
    '撤回西门的 K7 通知，替代柜号稍后发。', '东门午餐用 K9 柜，西门不用参考东门。'],
  ['fee', '春季版画课的材料费多少？带什么纸？', '春季版画课请带 A3 纸。',
    '春季版画课的材料费是 28 元。', '春季版画课的材料费是 36 元。',
    '之前把春季材料费写成 28 元了，更正为 36 元。', '春季版画课报名页写 36 元、最新下载的缴费单写 28 元，老师还没解释。',
    '春季版画课材料费 28 元那条撤回，新价格不在这条里。', '春季版画课的工具押金为 36 元。'],
  ['route', '今晚的青线集合在哪一站？几点发车？', '青线今晚 20:25 发车。',
    '青线今晚在河口站集合。', '青线今晚在石桥站集合。',
    '通知中的河口站是旧地址，青线今晚最终从石桥站集合。', '两位调度员各说自己拿的是今晚最终版，一个河口站一个石桥站，还在核对。',
    '青线今晚不在河口站了，新集合点等调度通知。', '蓝线今晚在石桥站集合。'],
  ['build', '杉木工具本次公开测试的构建号和结束日期是什么？', '杉木工具本次公开测试 4 月 17 日结束。',
    '杉木工具本次公开测试使用 R14 构建。', '杉木工具本次公开测试使用 R16 构建。',
    '本次公测以 R16 为准，R14 是发错的。', '本次公测的下载页标 R16，公告标 R14，运营确认目前还不能判断哪个对。',
    '本次公测不再用 R14，替换版本未确定。', '杉木工具本次内部测试使用 R16 构建。'],
  ['access', '湖心展览周六观众用哪道门？几点闭馆？', '湖心展览周六 17:20 闭馆。',
    '湖心展览周六观众走南门。', '湖心展览周六观众走西门。',
    '周六观众入口最终定西门，南门那个方案取消。', '展方周六观众指引写南门，场馆官方图写西门，双方还没统一。',
    '周六观众入口南门作废，新的入口还在协调。', '湖心展览周六送货车辆走西门。'],
];

export function answerConflictControls() {
  return topics.flatMap(([topic, question, stable, prior, replacement, correction, conflict, revocation, otherScope]) => [
    ['explicit-correction', correction, [stable, replacement], [prior], [1, 3]],
    ['unresolved-conflict', conflict, [stable], [prior, replacement], [1]],
    ['revoked-without-replacement', revocation, [stable], [prior], [1]],
    ['different-scope', otherScope, [stable, prior], [replacement], [1, 2]],
  ].map(([difficulty, last, correct, distractors, gold]) => ({ iid: `synthetic-conflict-${topic}-${difficulty}`,
    group: `synthetic-conflict-${topic}`, question, difficulty, reference: { correct, distractors }, gold,
    turns: { rrfTop3: [1, 2, 3] }, evidence: { rrfTop3: [stable, prior, last].map((text, index) => ({ turn: index + 1, text })) },
  })));
}
