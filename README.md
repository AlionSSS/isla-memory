<div align="center">

<img src="webui/public/favicon.svg" alt="isla-memory" width="88" height="88" />

# isla-memory

**面向多机器人的记忆与社交认知存储检索引擎**

[![Version](https://img.shields.io/badge/version-0.3.1-blue.svg)](package.json)
[![Node.js](https://img.shields.io/badge/node-%5E22.19.0%20%7C%7C%20%3E%3D24.0.0-339933.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6.svg)](tsconfig.json)
[![License](https://img.shields.io/badge/license-MPL--2.0-orange.svg)](LICENSE)

[核心特性](#核心特性) · [界面预览](#界面预览) · [架构概览](#架构概览) · [快速开始](#快速开始) · [数据与配置](#数据与配置) · [文档导航](#文档导航)

</div>

---

`isla-memory` 是一个独立、轻量的**多机器人记忆与社交认知引擎**。它以不可变的**机器人 ID** 锚定物理隔离的 SQLite 记忆库，将社交平台与账号仅视为路由凭证；内置 OneBot v11 旁路采集、异步两阶段记忆提炼、混合召回与隐私治理，仅向宿主返回**纯结构化 JSON 认知结果**，不干涉宿主插件的 Prompt 拼装。

## 核心特性

| 能力 | 说明 |
| --- | --- |
| **多机器人物理隔离** | 按 `botId` 分配独立目录（`bots/<botId>/memory.db`）与写锁保护；改绑社交账号只切换路由，不迁移或改写历史记忆。 |
| **两阶段记忆流水线** | 将对话原文切分为已消解相对时间的**情景记忆**，再经增量提炼与周期全局反思沉淀**语义记忆**（个体画像、群体语境、领域事实）及**语义图谱**，支持观察期与人工订正保护。 |
| **混合召回与离线向量** | 融合 SQLite FTS5 全文检索与 USearch 向量检索（小规模原生精确扫描、大规模在线 ANN 索引，支持双代并置热切换与可选精排）；可按需接入纯离线本地 ONNX 向量包。 |
| **社交认知与群拓扑** | 零模型成本统计群内 `@`、引用、称呼、接话与戳一戳互动信号，支持基于 PageRank / Louvain 的群拓扑洞察与语义图谱联合查询。 |
| **隐私边界与治理** | 划分三级记忆作用域（私聊记忆、群内个人记忆、群共享上下文），支持跨场景授权、回复依赖追踪、级联遗忘、平台撤回逻辑擦除、`/imem` 治理命令及原文滚动保留。 |
| **开箱即用的独立服务** | 作为独立常驻服务运行，内置 **WebUI 管理台**、**宿主 HTTP API（`/api/v1/*`）** 与 **OneBot v11 正/反向 WS 采集**，并附带版本化离线快照工具。 |

## 界面预览

内置 WebUI 记忆控制台提供**系统总览**、**记忆浏览器**、**认知画像**、**关系图谱**、**召回调试台**、**提炼进度**与**配置中心**，支持浅色 / 深色主题切换。

![isla-memory WebUI 系统总览](docs/images/isla_memory_ui.png)

<p align="center"><sub>系统总览：记忆库实例矩阵、核心指标统计、向量索引状态及提炼调用预算与实时队列</sub></p>

## 架构概览

```mermaid
flowchart LR
  OB["OneBot v11 客户端 (SnowLuma / NapCat)"] -- "WS 旁路采集" --> CORE
  HOST["宿主插件 / Agent"] -- "HTTP /api/v1/*" --> CORE
  ADMIN["管理员"] -- "WebUI" --> CORE

  subgraph CORE["isla-memory"]
    direction TB
    ING["协议规范化与准入过滤"]
    DB["物理隔离 SQLite (bots/botId/memory.db)"]
    EXT["两阶段异步提炼 (情景 -> 语义与图谱)"]
    REC["混合召回与鉴权 (FTS5 + 向量 + 社交图谱)"]
    ING --> DB
    DB --> EXT
    EXT --> DB
    DB --> REC
  end

  REC -- "结构化 JSON" --> HOST
```

## 快速开始

> **环境要求**：Node.js `^22.19.0 || >=24.0.0`；请将数据目录放在本地文件系统（勿置于云同步盘或受限系统目录）。

### 便携包启动（推荐）

前往 [GitHub Releases](https://github.com/AlionSSS/isla-memory/releases/latest) 下载对应平台的便携压缩包（解压即用，内置匹配的 Node.js 运行时、ONNX 运行时与默认离线向量模型 `bge-small-zh-v1.5`）：

- **Windows x64**（`isla-memory-v*-win-x64.zip`）：内置 `runtime\node.exe` 与 `{start,stop,status}.cmd`，详见 **[QUICKSTART.md](QUICKSTART.md)**。
- **Linux x64**（`isla-memory-v*-linux-x64.tar.gz`）：在 Ubuntu 22.04 上构建，内置 `runtime/node` 与 `{start,stop,status}.sh`（详见包内 `README.txt`；无图形界面可通过 SSH 端口转发完成首启初始化）。

### 从源码启动

```powershell
npm ci --ignore-scripts
npm --prefix webui ci
npm run build
node dist/webui-cli.js --data-dir ./memory-data --host 127.0.0.1 --port 17422
```

首次启动且未配置管理员令牌时，访问 `http://127.0.0.1:17422/` 即可在本机完成初始化，并在 WebUI 中创建机器人记忆库、配置 OneBot v11 连接、设置提炼/向量模型与签发 Host Token。

常用环境变量：`ISLA_MEMORY_DATA_DIR`、`ISLA_MEMORY_HOST`（默认 `127.0.0.1`）、`ISLA_MEMORY_PORT`（默认 `17422`）、`ISLA_MEMORY_BASE_PATH`、`ISLA_MEMORY_TRUST_PROXY`。

宿主插件接入请通过 `Authorization: Bearer <hostToken>` 调用 `/api/v1/*`（详见 [QUICKSTART.md](QUICKSTART.md)）。

## 核心概念

| 概念 | 含义 |
| --- | --- |
| **机器人 / `botId`** | 记忆库的归属主体，由不可变的 `botId` 标识；`(platform, accountId)` 仅负责路由。 |
| **情景记忆** | 从一段对话原文切分、降噪并消解相对时间后的历史事件片段，直接溯源至原始消息。 |
| **语义记忆与图谱** | 跨情景记忆提炼的稳定认知（个体画像、群体语境、领域事实）与有向关系边，仅溯源至上游情景记忆。 |
| **群内互动信号** | 基于协议行为统计的互动强弱与群拓扑结构，与语义图谱严格分层。 |
| **记忆作用域** | 按出处划分为私聊记忆、群内个人记忆与群共享上下文；跨场景读取需显式授权。 |

完整术语定义见 [GLOSSARY.md](GLOSSARY.md)。

## 数据与配置

数据目录（`<dataDir>`）采用如下核心布局：

| 路径 | 用途 |
| --- | --- |
| `isla-memory.config.json` | 全局能力配置（提炼模型、向量化、留存、召回等），可参考 [core-config.template.json](docs/rollout/core-config.template.json) |
| `isla-memory.robots.json` | 机器人登记与 `(platform, accountId) → botId` 权威路由映射 |
| `isla-memory.bots.json` | 单机器人能力覆写（如 `ingestion` 采集准入名单） |
| `bots/<botId>/memory.db` | 单机器人物理隔离数据库（原文、情景、语义、图谱与向量） |
| `models/<modelId>/` | 本地离线 ONNX 模型目录（可选） |

> **安全提示**
> - 配置文件与令牌文件可能包含密钥，请限制 `<dataDir>` 目录访问权限，切勿提交到版本库。
> - 公网云端模型端点默认允许外发（`collection.allowExternalCloudModels` 默认 `true`），且强制使用 HTTPS；如需禁止外发请显式设为 `false`。
> - WebUI 管理员令牌、宿主 API `Host Token` 与 OneBot 反向 WS `accessToken` 相互独立，且反向 WS 无论是否本机回环均强制鉴权。

<details>
<summary>查看 <code>isla-memory.config.json</code> 允许的顶层键与运维工具</summary>

**顶层配置键白名单**（未知键会在初始化时直接报错）：

`collection`、`ingestion`、`sqliteSynchronous`、`outboundSource`、`extractorLlm`、`episodeLlm`、`semanticLlm`、`reflectionLlm`、`embedding`、`reranker`、`triggers`、`reflection`、`timeZone`、`botName`、`episodeRetention`、`extractionImages`、`retrieval`。

- 提炼器仅支持 `disabled` 与 `openai_compatible` 两种模式；`embedding` 支持 `disabled`、`cloud`、`onnx`（文件配置不支持函数形态的 `custom_provider`）；`reranker` 为函数注入点，文件内仅接受 `{ "mode": "disabled" }`。
- 默认情况下 `collection.allowExternalCloudModels`、`reflection` 与 `retrieval.annIndex`（依赖 `embedding`）为开启状态，其余高成本或外部能力默认关闭。

**常用运维命令**：

- 离线快照导出/导入：`isla-memory-snapshot`（或 `node dist/snapshot-cli.js export|import --data-dir ... --bot-id ... --snapshot ...`）
- 下载本地向量模型：`npm run models:fetch -- bge-small-zh-v1.5`
- 召回与图谱评测：`npm run eval:query-window`、`npm run eval:social-graph`

</details>

## 生态与可选扩展

| 组件 | 说明 |
| --- | --- |
| **`dsh-isla-memory`** | DeepSeek Harness 记忆适配插件，通过 HTTP `/api/v1/*` 访问本引擎并执行 `/imem` 命令 |
| **`dsh-isla-onebot`** | DeepSeek Harness 的 OneBot v11 协议插件，负责机器人消息收发 |
| **`@isla-memory/embedding-onnx`** | 独立可选的纯离线本地 ONNX 向量扩展包，见 [packages/embedding-onnx](packages/embedding-onnx/README.md) |

## 技术栈

- **运行时与语言**：Node.js · TypeScript
- **存储与检索**：`better-sqlite3`（SQLite + FTS5）· `usearch`（精确扫描与 ANN/HNSW）
- **图谱与协议**：`graphology`（社交图谱 / PageRank / Louvain）· `ws`（OneBot v11 WebSocket）

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [QUICKSTART.md](QUICKSTART.md) | Windows 便携包部署、DSH 插件与 OneBot 客户端对接指南 |
| [GLOSSARY.md](GLOSSARY.md) | 领域术语表（机器人身份、记忆分层、作用域与时间语义） |
| [docs/rollout/core-config.template.json](docs/rollout/core-config.template.json) | 核心配置文件可复制模板 |
| [packages/embedding-onnx/README.md](packages/embedding-onnx/README.md) | 离线 ONNX 向量扩展包安装与模型目录约定 |
| [eval/README.md](eval/README.md) | 召回基准、向量扫描阈值与评测结论 |

## 许可证

本项目基于 [MPL-2.0](LICENSE) 许可证开源。
