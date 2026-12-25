# 评测记录

本文件只保留现行阈值、最近实测与已否决方案的结论；历史明细不再保留，需要追溯时从 git 历史取本文件的重构前版本。
先读「当前状态」，不要重复跑已有基准；已否决的方案见末尾「历史结论」。

## 当前状态（截至 2026-12-06）

| 项 | 当前值 | 依据 |
| --- | --- | --- |
| `vectorScanLimit` | **10,000** | ADR-0020：10,000 行原生精确 P95 21.82 ms，20,000 行 43.27 ms 已超检索预算 |
| 上限以内的向量召回 | 原生 `exactSearch`（非门槛路径 `IP`、门槛路径 `Cos`） | 本文件「M5：小规模精确扫描改用原生 exactSearch」 |
| 原生不可用 | 回退 JS 整数全扫，不整条退回 FTS5 | 同上「限制」 |
| 超过上限且 ANN 不可用 | 回退精确扫描（仍与 FTS5 融合） | ADR-0020 及后续默认开启修订 |
| ANN 开关 | `retrieval.annIndex`，默认 `'enabled'`，维度下限 256 | 本文件「M5 主线 B」 |
| ANN 持久化 | 自 schema v11 起 `vector_source_seq` + `vector_index_journal`；当前 schema v27 | ADR-0001、ADR-0002 |
| 多槽与融合 | 多槽按需开启，`rrfK` 默认 60 | 历史结论「M4：多槽与 RRF 本地消融」 |
| 评测门槛 | 余弦 0.50、Top 20 | 本文件「精确向量扫描基线」 |
| M5 主线 A（候选重排与补证） | 已止损，不再调参，问题归 M6 `IReranker` | 历史结论「Stage 2 预注册同预算候选重排对照与止损」 |
| 云端评测 | 仅显式开关加进程环境密钥；默认不联网、不读真实 QQ 数据 | 各节命令 |

## 阅读与维护约定

- 新实测按「一节一次实测」追加到正文；被否决或已并入生产的批次只留一行结论，明细删除。
- 结论句按当时的阈值写下，可能已被后来取代（如 2,999 / 3,000），不要据此改配置。
- 仍保留的入口可直接复跑；依赖仓库外模型或数据集的，先看「复现前置」。已移除的入口在对应小节顶部注明，其数字只作历史记录。
- 2026-12-13 清理：与已删除的 `recall/memory-read`、`retrieveContext` 多槽查询和 `memories` 表绑定的入口全部移除，包括 `eval`、`eval:vector-scan`、`eval:vector-native`、`eval:ann`、`eval:ann:semantic`、`eval:ann:scope`、`eval:ann:evidence`、`eval:ann:smp`、`eval:ann:groupassist*`、`eval:ann:recovery-cost` 以及全部 `drill:ann-*`。仍可跑的是 `test/eval/*.test.mjs`（纯逻辑自测）、`eval:ann:arxiv` 与 `eval:ann:groupassist:annotations:check|annotations:review|counterfactual|rerank`。
- 2026-12-20 清理与基线核对：
  - 移除无引用的孤立脚本 `eval/ann/shadow-search.mjs`，以及依赖已删除 `dist/engine/read-daemon.js` 的演练脚本 `eval/drills/m5-astrbot-group.mjs`、`eval/drills/m5-astrbot-private.mjs`（同步移除 `package.json` 中的 `drill:astrbot-group`、`drill:astrbot-private`）。
  - 修复 `eval/social-graph.mjs` 的机器人身份入参（`{ selfId }` → `{ platform: 'qq', accountId }`）。
  - 现行 schema v27 的最小离线召回回归基线已由 `eval/query-window.mjs` 承担（覆盖 FTS5 与回环 Stub 向量融合，见 [query-window.md](./query-window.md)）；2026-12-20 复跑与文档数字完全一致（FTS5 `auto-recall/5`：6/8 回合查全、7/9 证据命中；混合 `auto-recall/5`：9/12 回合查全、21/24 证据命中），可直接作为后续 M6 `IReranker` 接入前后的离线对照基准。
  - `eval/extraction-overload.mjs`（`npm run eval:overload`）仍绑定旧 schema v10（`memories`、`raw_episodes`、`selfId`、`claims` 与已移除的 `getExtractionHealth`），暂保留作历史记录，请勿在现行主干误跑。

## 本地评测（已于 2026-12-13 移除）

`eval/run.mjs`（`npm run eval`）连同其合成夹具 `eval/fixtures.mjs` 已删除：它依赖已移除的 `retrieveContext` 多槽查询、`memories` 表与旧的 `{ claims }` 提炼契约，且其指标（合成 one-hot 向量下的 answerAccuracy / wrongInjectionRate）已被 `npm run test:eval` 的工具自测覆盖。历史基线（synthetic-v1，9 轮）保留如下，不再复跑：

| arm | answerAccuracy | wrongInjectionRate | vectorHitRounds |
| --- | ---: | ---: | ---: |
| none | 3/9 | 0 | 0 |
| fts | 7/9 | 0.11 | 0 |
| hybrid | 8/9 | 0.11 | 7 |

## 复现前置：本地模型与环境

首次准备需要下载依赖和模型资产；运行评测本身不联网。模型和 Python 环境均放在 Core 仓库之外：

```powershell
npm.cmd ci
$venv = Join-Path $env:LOCALAPPDATA 'isla-memory\semantic-eval-venv'
python -m venv $venv
$env:ISLA_SEMANTIC_PYTHON = Join-Path $venv 'Scripts\python.exe'
& $env:ISLA_SEMANTIC_PYTHON -m pip install numpy==2.2.6 onnxruntime==1.22.1 tokenizers==0.21.4
$env:ISLA_SEMANTIC_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'isla-memory\multilingual-e5-small-761b726'
New-Item -ItemType Directory -Force $env:ISLA_SEMANTIC_MODEL_DIR | Out-Null
$model = 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/761b726dd34fb83930e26aab4e9ac3899aa1fa78'
curl.exe -fLsS "$model/onnx/model_quantized.onnx" -o (Join-Path $env:ISLA_SEMANTIC_MODEL_DIR 'model_quantized.onnx')
curl.exe -fLsS "$model/tokenizer.json" -o (Join-Path $env:ISLA_SEMANTIC_MODEL_DIR 'tokenizer.json')
npm.cmd run eval:ann:groupassist:rerank
```

本轮使用 Python 3.12。编码器在加载前校验两个模型资产的 SHA-256；评测输出汇总和逐题 JSON，不保存向量或私有数据。`eval:ann:groupassist:rerank` 另需 `ISLA_GROUPASSIST_DIR` 指向 GroupAssistBench 数据集；原 `eval:ann:semantic` / `eval:ann:scope` / `eval:ann:smp` / `eval:ann:groupassist` 入口已随旧评测面移除。

## M5 前置：精确向量扫描基线

> 端到端脚本 `eval/vector-scan.mjs`（`npm run eval:vector-scan`）已于 2026-12-13 移除：它依赖已删除的 `retrieveContext` 多槽查询与 `memories` 表，无法在新 schema 上复现原场景。下面的数字是当时的实测记录，保留作历史依据，不再复跑。

评测以临时 SQLite 预置 1,024 维 int8 合成向量，通过当时真实的 `retrieveContext` 路径测试 1 槽和 10 槽（Top 20，余弦门槛 0.50）。每次查询验证词法与向量各自专属的预期命中，并检查是否调用 Embedding。Embedding 响应由进程内替身提供，不连接网络；计时包括查询规划、响应解码与量化、候选筛选、打分、融合和 SQLite 更新，但不包括真实模型或网络延迟、构建索引和数据库冷启动。每组用独立进程，预热 5 次后顺序采样 30 次，报告 P50、P95 和进程峰值 RSS（含运行时、缓存与测试夹具，不是向量独占内存）。

档位自 2026-12-06 起跟随 `vectorScanLimit`（3,000 / 10,000 / 100,000 / 10 万库 1 万可见），每档同时跑原生臂和 `legacy` 臂。`legacy` 用模块解析钩子只对 `memory-read` 隐藏原生加载器，复现改动前的 JS 全扫；`benchmark threshold` 臂则把引擎编码门槛、ANN 路由与读取上限一起抬高，用来测“如果阈值更高”的精确路径。

2026 年 11 月 22 日（schema v10、阈值 2,999、JS 全扫）的历史基线：

| 整库 / 目标群可见 | 精确扫描 P95：1 槽 / 10 槽 | 峰值 RSS：1 槽 / 10 槽 | 当时默认路径 |
| --- | ---: | ---: | --- |
| 2,999 / 2,999 | 94.00 / 119.34 ms | 115 / 151 MiB | 混合精确 |
| 3,000 / 3,000 | 93.60 / 118.96 ms | 116 / 155 MiB | FTS 降级：P95 1.35 / 3.62 ms |
| 10,000 / 10,000 | 294.12 / 297.22 ms | 251 / 296 MiB | FTS 降级：P95 1.39 / 4.08 ms |
| 100,000 / 100,000 | 1,142.53 / 3,480.85 ms | 490 / 642 MiB | FTS 降级：P95 1.44 / 3.95 ms |
| 100,000 / 2,999 | 95.62 / 120.49 ms | 123 / 159 MiB | 混合精确 |

同一会话超过 2,999 条时，当时的生产路径没有发送 Embedding 请求，也没有返回合成向量专属命中。以上是单机、单并发、稀疏词法命中的合成样本，不能外推到真实检索质量或其他硬件；尤其不要用降级延迟代替精确向量延迟。

2026 年 12 月 6 日复跑（schema v22、阈值 10,000、原生精确；Windows x64 / Node `v24.22.3` / i9-9900K；预热 5 次、采样 30 次）：

| 整库 / 目标群可见 | 槽 | 原生 P50 / P95 | legacy JS P50 / P95 | 原生峰值 RSS |
| --- | ---: | ---: | ---: | ---: |
| 3,000 / 3,000 | 1 | 8.41 / 10.92 ms | 21.53 / 93.47 ms | 124 MiB |
| 3,000 / 3,000 | 10 | 16.96 / 19.58 ms | 83.82 / 119.84 ms | 154 MiB |
| 10,000 / 10,000 | 1 | 25.40 / 30.13 ms | 69.83 / 176.52 ms | 207 MiB |
| 10,000 / 10,000 | 10 | 39.42 / 43.86 ms | 271.20 / 288.91 ms | 234 MiB |
| 100,000 / 10,000 | 1 | 26.02 / 30.46 ms | 71.04 / 179.90 ms | 216 MiB |
| 100,000 / 10,000 | 10 | 40.04 / 45.39 ms | 272.87 / 291.47 ms | 235 MiB |
| 100,000 / 100,000 | 1 / 10 | FTS 降级 2.55 / 4.51、4.78 / 5.05 ms | — | 63 / 75 MiB |
| 100,000 / 100,000（benchmark threshold） | 1 / 10 | 385.59 / 393.41、478.09 / 487.87 ms | — | 574 / 683 MiB |

- 门槛 0.50、Top 20 下每个查询只有自身命中，通过筛选的候选不足 20 条。原生臂此前会扩限到上限再回退 JS 全扫，10,000 行 1 槽因此反而慢于 legacy；修正终止条件后单次窗口即返回（详见「扩限上限与全量兜底」）。
- `legacy` 臂的 P95 在 1 槽档明显高于 P50（93.47 vs 21.53 ms），是 GC 与 BLOB 物化的尾部；原生臂 P50/P95 基本贴合。
- 10 万库、1 万可见（大库小可见集）与 1 万行档几乎同价，说明成本取决于可见集，而不是整库大小。
- 扫描层另用 `eval/vector-native.mjs` 复核（见下节）：3,000/10,000 行、1/10 槽共 4 组，两臂 Top-20 有序 `rowid` 完全一致。

## M5：小规模精确扫描改用原生 exactSearch（2026-12-06）

本轮回答两个问题：把「SQLite 取数 + JS 整数点积」换成「SQLite 取数 + USearch `exactSearch`」能省多少，以及精确/近似的切换点应该放在哪里。结论写入 ADR-0020。

Node 绑定没有 Python 的 `exact=True`：`Index.search(vectors, k, threads)` 没有该参数，原生层只导出无状态的 `exactSearch(dataset, queries, dimensions, count, metric, threads)`。因此“统一到 USearch”的做法是维护一块零偏移 int8 矩阵并调用该函数，矩阵与 HNSW 索引按可见向量数二选一，不会同时存在。

##### 方法与夹具

灰度库 `<gray-home>` 的 `memories` 有 527 行，但 `memory_vectors` 为 **0 行**、`active_vector_generation = 0`，即灰度并未启用嵌入。因此向量由本地真实模型重建：取灰度真实记忆与真实原始消息拼成 3,000 条文本，用 `bge-small-zh-v1.5`（512 维量化 ONNX）编码并作为中心，再按“主中心 0.55～1.0 + 次中心混合 + 小噪声”扩展到 10 万条，全部按生产算法量化到 int8。每档规模单独 `VACUUM` 成对应大小的库，避免把大文件页缓存当成小库性能。

- 旧臂：`memory-read.ts:137-151` 原样搬出，一次取完整 `hitColumns` + `vec`，JS 整数点积、排序、切片。
- 新臂：轻量取 `rowid, vec, expires` → 零偏移 int8 矩阵 → `exactSearch(..., MetricKind.IP)` → JS 整数复算、`rowid` 并列、边界扩限 → 只对短名单回查 `hitColumns`。
- 每档 5 次预热 + 20 次采样取 P50/P95；单进程、单线程、页缓存已热；不含查询编码、FTS、RRF 与写回。

##### 精确扫描：旧实现与原生实现

| 可见行数 | 旧路径 P50 / P95 | 原生路径 P50 / P95 | 旧持有量 | 新持有量 | 矩阵 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 3,000 | 15.08 / 15.53 ms | **5.48 / 5.69 ms** | 3.4 MiB | 3.7 MiB | 1.5 MiB |
| 10,000 | 50.38 / 53.13 ms | **18.20 / 21.82 ms** | 11.3 | 12.2 | 4.9 |
| 20,000 | 98.12 / 102.19 ms | **33.98 / 43.27 ms** | 22.6 | 24.5 | 9.8 |
| 30,000 | 152.28 / 175.61 ms | **50.46 / 74.75 ms** | 33.8 | 36.7 | 14.6 |
| 50,000 | 249.63 / 267.57 ms | **92.76 / 102.68 ms** | 56.4 | 61.1 | 24.4 |
| 80,000 | 523.67 / 558.60 ms | **211.96 / 216.24 ms** | 90.2 | 97.7 | 39.1 |
| 100,000 | 661.42 / 686.40 ms | **268.33 / 283.45 ms** | 112.9 | 122.4 | 48.8 |

- 「持有量」是 GC 后 `heapUsed + external` 相对基线的增量，即一次请求期间必须同时存在的结构。相对旧路径只多 **+0.3～+9.5 MiB（≤8%）**：矩阵增加的部分基本被省下的 `content`/`subjectsJson` 字符串抵消。
- 两臂 Top-20 的有序 `rowid` 完全一致：3,000 与 10,000 行两档、1 槽与 10 槽各跑一遍，共 22 组全部相同。依据是 IP 距离为 `1 - dot`，而 512 维 int8 点积上界 8.26M 小于 2²⁴，float32 累加整数精确；等分次序仍由 JS `rowid` 兜底。10 万行档只做了耗时与内存测量，未再逐组比对。
- 换算法后瓶颈转移到取数：10,000 行时 18.2 ms 中 15.7 ms 是 SQL，扫描 0.68 ms；100,000 行时 268 ms 中 230 ms 是 SQL。
- 多槽只做一次取数：10,000 行档每多一槽约增加 0.7 ms（一次原生扫描 + 复算 + 并列处理）。

##### 复跑脚本：`eval/vector-native.mjs`（已于 2026-12-13 移除）

`npm run eval:vector-native -- --size=10000 --slots=10` 曾在扫描层直接对比两臂（同一夹具、同一批查询），不经过引擎、不需要嵌入模型。该脚本导入已删除的 `dist/recall/hit-row.js` 并向 `memories` 表写夹具，已随旧评测面一起删除，下面的数字只作历史记录：

- `legacy`：一次 `SELECT hitColumns + vec`，JS 逐行整数点积、排序、切片。
- `native`：轻量 `SELECT rowid, vec, expires` → 零偏移 int8 矩阵 → `exactSearch(IP)` → JS 整数复算与 `rowid` 并列 → 短名单回查 `hitColumns`。
- 预热 5 次、采样 20 次；`workingMiB` 是矩阵与行集同时在时的探针增量，`matrixMiB` 是矩阵本身。

2026-12-06 实测（1,024 维 sign 向量，默认 `--samples=20`）：

| 行数 | 槽 | legacy P50 / P95 | 原生 P50 / P95 | 工作集 legacy → 原生 | 矩阵 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 3,000 | 1 | 14.24 / 16.28 ms | 6.45 / 8.70 ms | 4.6 → 7.4 MiB | 2.9 MiB |
| 3,000 | 10 | 64.15 / 67.24 ms | 10.37 / 12.83 ms | 4.6 → 7.4 MiB | 2.9 MiB |
| 10,000 | 1 | 59.40 / 66.07 ms | 20.80 / 24.90 ms | 15.2 → 24.5 MiB | 9.8 MiB |
| 10,000 | 10 | 231.54 / 287.78 ms | 28.38 / 33.28 ms | 15.2 → 24.6 MiB | 9.8 MiB |

四组的 Top-20 有序 `rowid` 全部相同，`maxScoreDiff = 0`；额外工作集正好是矩阵大小（1,024 维时 2.9 / 9.8 MiB）。本夹具用 1,024 维，与上一张 512 维真实模型夹具不同，绝对耗时不可直接比较，但两臂的相对关系一致。

##### 取数方式：一次性取回与流式填充

一次性 `all()` 再拷入矩阵时，BLOB 与矩阵同时驻留；`stmt.iterate()` 逐行拷入可把峰值压到矩阵本身，但取数更慢。

| 行数 | 一次取回并拷贝 | 逐行流式填充 | 矩阵 |
| ---: | ---: | ---: | ---: |
| 10,000 | 12.2 MiB / 16.4 ms | ≈5 MiB / 21.1 ms | 4.9 MiB |
| 100,000 | 73.5 MiB / 264.4 ms | 48.8 MiB / 308.3 ms | 48.8 MiB |

阈值定在 10,000 时，一次性取回的峰值只有 12.2 MiB，省下的 7 MiB 换不回 29% 的取数时间；100,000 以上本来就走近似。因此实现采用一次性取回，不引入流式填充。

##### 扩限上限与全量兜底

边界等分时先翻倍扩限，初始窗口 `depth + 64`，最多扩到初始窗口的 4 倍（depth=20 时 336 行；直接写 `4 × depth` 会小于初始窗口，故按倍数语义）；超过后整条查询退回 JS 整数全扫。10,000 档（512 维）实测三种“全量”做法：

| 做法 | P50 / P95 |
| --- | ---: |
| `exactSearch` 取 `k = n` | 0.98 / 1.02 ms |
| `exactSearch` 取 `k = n` + JS 按分数与 `rowid` 稳定排序 | 1.60 / 1.75 ms |
| JS 整数点积全扫 + 排序 | 6.83 / 7.24 ms |

原生全量比 JS 全扫快 4 倍，但只有在维度 ≤ 1024（int8 点积上界 `16,129 × d` 不超过 2²⁴，IP 分数在 float32 中精确）且非门槛路径时，才与旧语义逐位一致；门槛（Cos）路径与更高维度仍需 float64 复算。为避免两条全量路径各自漂移，兜底统一用 JS 全扫：10,000 档最坏约 7 ms，已是可接受上界。

此外，当窗口末端分数已经无法通过过滤（`positiveOnly` 或 `minCosine`）时，`rank` 直接返回当前窗口：更宽的窗口不可能再增加候选，不必走到上限再回退。这条终止条件修正了门槛路径的一个退化——通过门槛的候选不足 `depth` 条时（例如门槛 0.50、每题只有自身命中），旧逻辑会一路扩限到上限，再回退整条 JS 全扫。`eval:vector-scan` 的 0.50 门槛夹具正好暴露了它：修正后 3,000 行 1 槽从“与旧实现持平”降到 8.4 ms。

##### 冷启动：原生加载与首扫

5 个全新 `node` 进程，各自测量首次 `import('usearch')`、在 10,000 × 512 矩阵上的首次 `exactSearch`（k=84）和紧接着的第二次扫描：

| 阶段 | P50 | P95 |
| --- | ---: | ---: |
| 首次 `import('usearch')` | 10.20 ms | 10.35 ms |
| 首次 `exactSearch`（10,000 × 512） | 0.677 ms | 0.761 ms |
| 第二次 `exactSearch` | 0.387 ms | 0.463 ms |

首次扫描比稳定态多约 0.3 ms（首次调用要解析原生符号并预热指令缓存），量级可忽略。加载门槛规则是 P95 ≥ 50 ms 才在空闲期预热，实测 10.35 ms 远低于门槛，因此**不做预热**：预热省下的只是“第一个混合检索请求仍走 JS 全扫”的一次性代价（10,000 档约 50 ms vs 18 ms），却要为从不做向量检索的机器人多付一次原生加载。Core 把耗时记录在 `usearchDiagnostics()`（`loadMs` / `firstScanMs`）里供宿主自行记录，不在成功路径打印日志。

失败路径：`import('usearch')` 只尝试一次，失败后 promise 固定为 rejected，本次与后续请求都走 JS 整数全扫，并发出一次 `ISLA_USEARCH_UNAVAILABLE` 进程警告；`test/usearch-fallback.test.mjs` 用模块解析钩子注入“预编译缺失”，验证回退结果与正常路径逐位一致且只告警一次。

##### 同规模近似对照

HNSW 用生产参数：Cos、I8、connectivity 16、`expansion_add` 128、`expansion_search` 128，取 Top 20。召回以全量整数点积的 Top 20/5 为金标。

| 行数 | 查询 P50 | 索引文件 | 常驻 RSS | 构图耗时 | recall@20 | recall@5 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3,000 | 0.12 ms | 1.9 MiB | 2.7 MiB | 0.3 s | 0.90 | 1.00 |
| 10,000 | 0.18 ms | 6.3 | 8.3 | 1.2 s | 0.95 | 1.00 |
| 20,000 | 0.14 ms | 12.6 | 16.5 | 2.6 s | 0.95 | 0.80 |
| 30,000 | 0.08 ms | 18.9 | 23.0 | 4.0 s | 0.90 | 1.00 |
| 50,000 | 0.11 ms | 31.5 | 38.2 | 6.9 s | 1.00 | 1.00 |
| 80,000 | 0.07 ms | 50.4 | 61.8 | 11.0 s | 0.90 | 1.00 |
| 100,000 | 0.09 ms | 63.0 | 76.5 | 13.5 s | 1.00 | 0.80 |

加上一次 `COUNT` 探测（约 1 ms）和短名单回查（0.1～0.4 ms），近似路径整体约 1.5～2 ms，与规模无关；代价是 8～77 MiB 常驻与 1.2～13.5 s 构图。

##### 灰度实测：592 条真实记忆（512 维，本机 ONNX）

生产灰度（`<gray-home>`，`default/100000001`）原本未启用嵌入（`memory_vectors` 0 行）。为覆盖新路径，在灰度启用本地 `bge-small-zh-v1.5`（512 维、`pooling: cls`），启动后 4 秒内回填 592 条 generation 1 向量（594 条 active 中 2 条被 `collect_enabled` 排除），fingerprint `d797802e…`，重启不重算。

测量在**库副本**上进行：真实记忆、真实模型、真实检索入口 `retrieveContext`，20 条真实群消息作文本查询，`topK` 默认。

| 路径 | P50 | P95 | 最小 / 最大 |
| --- | ---: | ---: | ---: |
| FTS-only（对照） | 1.36 ms | 2.04 ms | 0.88 / 2.81 |
| 混合召回（原生精确扫描，`IP`） | 5.94 ms | 8.99 ms | 4.83 / 14.41 |
| 混合召回（门槛 `minVectorCosine 0.35`，`Cos` + margin） | 7.96 ms | 10.44 ms | 5.89 / 10.48 |

- 原生扫描本身只有 **0.20 ms**（`usearchDiagnostics().firstScanMs`），首载 15.4 ms、`loadFailed: false`；混合与 FTS 的差值基本全是查询编码（ONNX）。
- 三条路径返回条数一致（10 条），`source` 中同时出现 `fts` 与 `vector`，说明 RRF 融合正常。
- 进程 RSS：未启用嵌入时宿主 194～211 MiB；启用后空闲 312 MiB，ONNX 会话活跃后 455 MiB。这是本地嵌入的固定成本，与精确扫描无关。
- 该档只有 592 行，扫描成本可忽略；数字用于验证接线与量级，10,000 档性能以上表为准。

**限制**：样本只有 20 条查询、单进程、页缓存已热；P95 已用 2 次预热排除 ONNX 会话初始化的影响。

##### 切换点

- 精确路径约 `4.5 ms + 0.9 ms/千行`，内存约 `0.5 MiB/千行`（矩阵）。
- 近似路径约 1.5～2 ms 恒定，内存约 `0.7 MiB/千行` 常驻，另加构图。

10,000 行时精确 P95 为 21.82 ms，与改动前 2,999 行的 15.53 ms 同量级；20,000 行升到 43.27 ms，已超出普通对话的检索预算。因此把 `vectorScanLimit` 从 2,999 提到 **10,000**，1 万以下不再承担 ANN 底座、日志、覆盖层与重建的复杂度。

**决定：小规模精确扫描改用 `exactSearch`（非门槛路径用 `IP`、门槛路径用 `Cos`），候选行一次性取回后拷入矩阵，阈值提到 10,000；窗口末端已无法通过过滤时提前终止，原生不可用时回退 JS 全扫而不是直接回退 FTS5；近似底座与 schema 不变。**

##### 限制

- 复跑入口：扫描层与端到端两个脚本（`eval:vector-native`、`eval:vector-scan`）均已于 2026-12-13 移除，下表数字只作历史记录。
- 首轮实测用的是 512 维（本地唯一的真实模型）；`eval/vector-native.mjs` 用同一份 1,024 维 sign 向量夹具复核，扫描与矩阵随维度近似线性增长，但相对 JS 的结论不变。
- 语料是“真实向量 + 受控混合”或按固定种子生成的 sign 向量，比真实记忆库规整；真实库的重复度会抬高边界扩限频率，也会影响近似召回，因此 recall 只能当量级参考。
- 端到端表不含查询编码、`reranker` 与 SQLite 写回（`eval:vector-scan` 含 FTS、RRF 与假 Embedding 回环），扫描层表连 FTS/RRF 也不含；两者都不是真实端到端延迟，也未测多机器人并发（冷启动见「冷启动：原生加载与首扫」）。
- 灰度原库只读，所有放大与测量都在副本上完成；一次性夹具与临时库已删除，扫描层复跑脚本 `eval/vector-native.mjs` 已于 2026-12-13 随旧评测面移除。

## M5 主线 B：在线重建生产化验收

将 `eval/ann/` 的不可变底座 + 精确增量覆盖层在线重建原型正式并入 Core（`src/ann/index.ts`、`src/ann/overlay.ts`、`src/ann/roll-policy.ts`、`src/ann/worker.ts`），Schema 升至 v11（持久化 `vector_source_seq` 水位与受控 `vector_index_journal`；此后随 ADR-0003 等演进，当前 v27），`retrieval.annIndex` 现默认 `'enabled'`（维度下限 256）。生产验收与真实 `SIGKILL` 崩溃注入复现命令：

```powershell
npm.cmd run build
node --test test/ann-online-production.test.mjs test/ann-online-crash.test.mjs
npm.cmd test
npm.cmd run drill:rollback
```

验收覆盖：默认关闭与 `< 256` 维拒收；`> 3,000` 向量场景下跨群/私聊/`global_user`/群内 `private_sensitive`/休眠/过期/已撤回完整权限矩阵与 SQLite 原始 int8 精确复算；群暂停不触发整库重置；并发写入/撤回在线切换与 256→384 动态维度代次切换；`BotRegistry` 在构图期间关闭租约等待子进程退出；单机器人背压仅暂停向量化与生命力巡检且隔离对端机器人；连续 3 次构图失败自动降级关闭日志并回退 FTS5；Schema v11 快照导入无 `.usearch` 底座自愈；以及指针提交前/后、日志裁剪中途、旧底座删除中途四档 `SIGKILL` 崩溃恢复。

## M4：高频入站、容量淘汰与提炼恢复

> **已过期（仅作历史记录）**：`eval/extraction-overload.mjs`（`npm run eval:overload`）仍使用旧 schema v10 的 `{ selfId }`、`raw_episodes`、`memories` 表、`{ claims }` 提炼契约和已移除的 `getExtractionHealth`，无法在现行 schema v27 上直接运行。

在 Core 仓库执行 `npm run eval:overload`。脚本通过 Core 的 OneBot 入口向同一机器人的两个合成群写入 52,000 条消息，使用临时 SQLite 和本地提炼回调，不读取真实数据，不连接 QQ 或云模型。先成功提交 40 条，再故意卡住下一批，持续写入直至超过 50,000 条容量上限。测试将轮询设为 5 ms、召回宽限及群提炼冷却设为 0，并关闭空闲等待；保留实际上限和每批最多 40 条的规则。

2026 年 11 月 22 日，schema v10 实测：

| 合成群 | 入站 | 过载前已消费 | 淘汰时仍待提炼（`skipped_count` 增量） | 重启前待提炼 | 恢复后待提炼 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 10 | 51,870 | 40 | 1,955 | 49,875 | 0 |
| 11 | 130 | 0 | 5 | 125 | 0 |

实际淘汰 2,000 条，其中 40 条已被游标消费，所以跳过计数共增加 1,960。受淘汰影响的在途批次返回后既未写入记忆，也未移动游标。关闭并重开引擎后（非进程强杀），在两个群各重放一条已被淘汰的消息，均被去重且未重复记为跳过。1,251 批提炼依各群 `rowid` 顺序完整消费 50,000 条幸存原文，各群游标达到最后一条，且 `pendingRows` 都归零。

该次写入阶段约 20.7 秒，重启及清空积压约 19.8 秒。这只是本地故障恢复数据，不是生产提炼吞吐承诺。默认每群最小冷却 180 秒、每批最多 40 条，即单群长期理论上限约 800 条/小时，尚未扣除模型耗时、轮询和多群共用单一提炼 worker 的影响。过载恢复通过不代表生产配置能长期跟上该写入速率，也未测量向量查询延迟。
