// 一次性重建索引口径：按当前 segmentForIndex 重新生成 episodes.summary_segmented 与
// semantic_memories.content_segmented，再重建两张 FTS 影子表。
//
// 什么时候要跑：分词口径变了（例如日期/时间字面量追加无分隔 token，2026-12-07 -> d20261207）
// 而库里已有数据。不跑的话老行的 token 还是旧口径，新旧混排，日期类查询只对新行生效。
//
// 用法：
//   node scripts/rebuild-segmented.mjs --db <path/to/memory.db> [--apply]
//   node scripts/rebuild-segmented.mjs --home <gray home> [--apply]
//
// 默认只预览（会变的行数、token 增量、样例），加 --apply 才写入。
// 写入只改 *_segmented 两列，FTS 由既有触发器同步；随后对两张表跑一次 rebuild + integrity-check。
//
// 灰度流程（AGENTS.md）：停宿主 → npm run build → deploy-gray.cmd -Only memory
//   → 备份 memory.db → 本脚本预览 → --apply → 启动宿主。
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { segmentForIndex } from '../dist/common/text.js';

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    home: { type: 'string' },
    apply: { type: 'boolean', default: false },
  },
});

function resolveTargets() {
  if (values.db) {
    if (!existsSync(values.db)) throw new Error(`找不到库：${values.db}`);
    return [values.db];
  }
  if (!values.home) throw new Error('需要 --db <memory.db> 或 --home <gray home>');
  const bots = join(values.home, 'memory', 'bots');
  if (!existsSync(bots)) throw new Error(`找不到 bots 目录：${bots}`);
  const targets = [];
  for (const platform of readdirSync(bots, { withFileTypes: true })) {
    if (!platform.isDirectory()) continue;
    for (const self of readdirSync(join(bots, platform.name), { withFileTypes: true })) {
      if (!self.isDirectory()) continue;
      const file = join(bots, platform.name, self.name, 'memory.db');
      if (existsSync(file)) targets.push(file);
    }
  }
  if (targets.length === 0) throw new Error(`${bots} 下没有 memory.db`);
  return targets;
}

const tokensOf = (segmented) => segmented.split(' ').filter(Boolean).length;

function plan(rows, build) {
  const changed = [];
  let before = 0;
  let after = 0;
  for (const row of rows) {
    const next = build(row);
    before += tokensOf(row.segmented);
    after += tokensOf(next);
    if (next !== row.segmented) changed.push({ rowid: row.rowid, from: row.segmented, to: next });
  }
  return { changed, before, after };
}

function summarize(label, result, total) {
  const { changed, before, after } = result;
  const delta = after - before;
  const pct = before === 0 ? '0.0' : ((delta / before) * 100).toFixed(1);
  console.log(
    `  ${label}: ${total} 行，${changed.length} 行会变；token ${before} -> ${after}（${delta >= 0 ? '+' : ''}${delta}，${pct}%）`,
  );
  for (const sample of changed.slice(0, 2)) {
    console.log(`    例 rowid=${sample.rowid}`);
    console.log(`      旧: ${sample.from.slice(0, 120)}`);
    console.log(`      新: ${sample.to.slice(0, 120)}`);
  }
}

function rebuildOne(file) {
  console.log(`\n库：${file}`);
  const db = new Database(file, { readonly: !values.apply });
  try {
    const episodes = db.prepare(
      'SELECT rowid, topic, summary, summary_segmented AS segmented FROM episodes WHERE deleted = 0',
    ).all();
    const semantics = db.prepare(
      'SELECT rowid, content, content_segmented AS segmented FROM semantic_memories WHERE deleted = 0',
    ).all();

    const episodePlan = plan(episodes, (row) => segmentForIndex(`${row.topic} ${row.summary}`));
    const semanticPlan = plan(semantics, (row) => segmentForIndex(row.content));
    summarize('episodes', episodePlan, episodes.length);
    summarize('semantic_memories', semanticPlan, semantics.length);

    if (!values.apply) {
      const pending = episodePlan.changed.length + semanticPlan.changed.length;
      console.log(pending === 0 ? '  已经是最新口径，无需重建。' : '  预览结束：未写入。加 --apply 执行。');
      return;
    }

    const updateEpisode = db.prepare('UPDATE episodes SET summary_segmented = ? WHERE rowid = ?');
    const updateSemantic = db.prepare('UPDATE semantic_memories SET content_segmented = ? WHERE rowid = ?');
    db.transaction(() => {
      for (const row of episodePlan.changed) updateEpisode.run(row.to, row.rowid);
      for (const row of semanticPlan.changed) updateSemantic.run(row.to, row.rowid);
    })();
    db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')");
    db.exec("INSERT INTO semantic_fts(semantic_fts) VALUES('rebuild')");
    db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('integrity-check')");
    db.exec("INSERT INTO semantic_fts(semantic_fts) VALUES('integrity-check')");

    const count = (sql) => db.prepare(sql).pluck().get();
    console.log(
      `  已写入 ${episodePlan.changed.length + semanticPlan.changed.length} 行；`
      + `episodes_fts ${count('SELECT count(*) FROM episodes_fts')}/${count('SELECT count(*) FROM episodes WHERE deleted = 0')}，`
      + `semantic_fts ${count('SELECT count(*) FROM semantic_fts')}/${count("SELECT count(*) FROM semantic_memories WHERE deleted = 0 AND status = 'confirmed'")}；`
      + 'integrity-check 通过。',
    );
  } finally {
    db.close();
  }
}

for (const file of resolveTargets()) rebuildOne(file);
