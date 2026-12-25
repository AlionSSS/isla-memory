# Isla Memory 快速上手指南（Windows）

本文面向首次部署的普通用户，带你从零完成：

1. 启动独立记忆核心 **`isla-memory`**（便携版压缩包，内置 Node.js 运行时）
2. 在 **DeepSeek Harness（DSH）** 中安装并配置 **`dsh-isla-onebot`** 与 **`dsh-isla-memory`**
3. 在 **OneBot v11 客户端**（如 SnowLuma / NapCat）正确配置两条独立的 WebSocket 连接
4. 完成首轮对话与 `/imem` 命令验证

---

## 组件与关系一览

整套系统由 3 个独立组件协同工作：

| 组件 | 职责 | 部署方式 |
| --- | --- | --- |
| **`isla-memory`** | 独立记忆与社交认知核心：原文冷存、异步提炼、画像/图谱、混合检索、WebUI 管理台 | 便携压缩包，解压即用（内置 `runtime\node.exe`） |
| **`dsh-isla-onebot`** | DSH 的 OneBot v11 适配器：负责 QQ 群聊/私聊消息收发（**不直接访问 Core**） | 安装到 DSH |
| **`dsh-isla-memory`** | DSH 的轻量记忆适配插件：通过 HTTP `/api/v1/*` 向 Core 查询记忆与执行 `/imem` | 安装到 DSH |

> 三种令牌相互独立，请勿混填：
> - **管理员令牌**：登录 `isla-memory` WebUI 管理台（`http://127.0.0.1:17422/`）
> - **主机令牌（Host Token）**：填入 `dsh-isla-memory` 的 `hostToken`，用于调用 Core `/api/v1/*`
> - **反向连接令牌（Access Token）**：`isla-memory` 与 `dsh-isla-onebot` 各自的反向 WS 入口都**强制要求填写**（即使监听在 `127.0.0.1`），且**两处相互独立**

---

## 一、启动 `isla-memory` 便携版

### 1. 解压位置要求（重要）

- 请解压到当前用户可写的本地目录，例如 `D:\isla-memory\`。
- **不要**放在 `C:\Program Files\` 等需要管理员权限的目录（否则配置文件与令牌无法写入）。
- **不要**放在 OneDrive / 坚果云等云同步盘目录（SQLite WAL 写锁要求本地文件系统）。
- 便携包已内置匹配的 Node.js 运行时（`runtime\node.exe`），**无需**另行安装 Node.js。

### 2. 启动、查看状态与停止

| 脚本 | 作用 |
| --- | --- |
| `start.cmd` | 后台启动服务、等待 `/healthz` 就绪并自动打开浏览器控制台 |
| `status.cmd` | 查看进程 PID、端口、健康状态与最新错误日志 |
| `stop.cmd` | 通过本机一次性鉴权接口优雅停止服务（超时兜底强杀） |

> 停机时请双击 **`stop.cmd`**，不要直接强杀进程，以免跳过数据库写锁与后台工作进程清理。

如需修改默认监听地址、端口（默认 `17422`）或数据目录（默认 `./data`），可复制根目录的 `core.env.example` 为 `core.env` 后按需修改并重启。

### 3. 首次启动设置管理员令牌

首次双击 `start.cmd` 后，浏览器会自动打开 `http://127.0.0.1:17422/`。

- 未初始化状态下，仅限**本机回环**访问一次性初始化页面。
- 设置一个至少 16 位的**管理员令牌**（可一键自动生成，请妥善保存）。
- 初始化完成后，该页面立即永久关闭；后续登录需输入此令牌（忘记时可删除 `data\.webui-auth.json` 后重启重新设置）。

---

## 二、在 Core 控制台完成初始化

登录后，首页「系统总览」顶部会显示**首次使用配置待办**（3 步全部完成后自动隐藏）：

### 第 1 步：新建机器人记忆库

1. 点击「**新建机器人记忆库**」。
2. 填写：
   - **机器人 ID**（如 `isla`，创建后不可修改，直接作为 `data\bots\isla\` 目录名）
   - **社交平台**（如 `qq`）
   - **社交账号 ID**（机器人的 QQ 号，用于路由）
   - **社交昵称**（如 `艾拉`，用于渲染 `@自己` 和提炼时识别“我是谁”）
3. 创建后点击「**去配置 OneBot v11 连接**」：
   - 若使用**反向 WS**（推荐）：选择 `reverse`，点击自动生成或填写强 **Access Token**（必填，记下来供第四节填入 OneBot 客户端），并复制显示的反向 WS 路径（形如 `/ws/onebot/qq/isla`）。
   - 若使用**正向 WS**：选择 `forward`，填写 OneBot 客户端提供的 WS 地址与 Access Token。

> 独立 HTTP `/api/v1/*` 入口**不会**自动登记机器人，必须在此手动创建，否则 `dsh-isla-memory` 会收到 `404 bot_not_found`。

### 第 2 步：配置提炼模型（可选但推荐）

进入「配置中心 → 全局基线」：

- **主提炼模型（`extractorLlm`）**：选择 `openai_compatible`，填写 `baseUrl`、`model`、`apiKey`。
  - 未配置前只会保存聊天原文，不会自动提炼情景/语义记忆。
  - 若使用公网云端 HTTPS 端点，需同时勾选 **`allowExternalCloudModels`**。
- **Embedding 向量配置（已默认启用本地离线 ONNX）**：
  - `win-x64` 便携版压缩包已内置本地离线 ONNX 运行时（`@isla-memory/embedding-onnx` 与 `win32/x64` `onnxruntime-node`）以及 `bge-small-zh-v1.5`（512 维，位于 `data\models\bge-small-zh-v1.5\`）；首次启动且未显式配置 `embedding` 时会自动启用本地离线 ONNX，无需手动配置或联网下载。
  - 若希望使用外部向量接口，也可在控制台切换为 `cloud`（OpenAI 兼容接口或本机 Ollama `/v1` 地址，维度须为 `256..4096`），或切换为 `disabled`（仅使用纯 FTS5 全文检索）。

修改完成后点击**保存**。

### 第 3 步：签发 Host Token

进入「配置中心 → 宿主接入令牌（或安全设置）」：

1. 新建一个 Host Token（可限定授权的机器人 ID，或选 `*` 全部）。
2. 复制生成的明文令牌，下一步填入 DSH 的 `dsh-isla-memory` 插件。

---

## 三、在 DeepSeek Harness 安装并配置插件

### 1. 安装插件

可通过 npm 或 GitHub Releases 附带的 `.tgz` 文件安装到目标 DSH profile（例如桌面版 `desktop`）：

```powershell
# 方式 A：通过 npm 安装
npm install dsh-isla-onebot dsh-isla-memory

# 方式 B：通过 Release 预构建 .tgz 安装
npm install .\dsh-isla-onebot-<version>.tgz .\dsh-isla-memory-<version>.tgz
```

### 2. 配置 `dsh-isla-onebot`

在 DSH 设置页打开 **`dsh-isla-onebot`**：

- 连接模式选择 **`reverse-ws`**（推荐）：
  - `listenHost`：默认 `127.0.0.1`
  - `listenPort`：默认 `6199`
  - `listenPath`：默认 `/ws`
  - `reverseAccessToken`：**必填**（即使本机 `127.0.0.1` 也强制校验）。点击输入框旁的「**自动生成**」按钮并复制明文保存。
- 若使用 `forward-ws`：填写 OneBot 客户端提供的 `wsUrl` 与 `accessToken`。

### 3. 配置 `dsh-isla-memory`

在 DSH 设置页打开 **`dsh-isla-memory`**（共 7 项精简配置）：

| 配置项 | 推荐值 / 说明 |
| --- | --- |
| `coreBaseUrl` | `http://127.0.0.1:17422`（若改过 Core 端口请同步修改） |
| `hostToken` | 填入第二步签发的 **Host Token** |
| `platform` | `qq`（需与 Core 中登记的机器人平台一致） |
| `recallMode` | 默认 `turn_profile`（可选 `auto_recall` / `session_only`） |
| `budgetMs` | 默认 `2500`（毫秒） |
| `enableGovernance` | 默认 `true`（拦截 `/imem` 治理指令） |
| `enableTurnTools` | 默认 `true`（逐轮注入 4 个只读记忆工具） |

保存后查看 `dsh-isla-memory` **总览页状态**，确认显示连接正常、无异常提示。

---

## 四、OneBot 客户端双 WS 对照表（关键！）

当前版本下，OneBot 客户端（如 SnowLuma / NapCat）需要分别连向 **`dsh-isla-onebot`** 与 **`isla-memory`** 两条完全独立的反向 WebSocket，**请对照下表逐项核对**：

| 连接目的 | 方向 | 协议与默认地址 | 认证方式 / 令牌 | 备注 |
| --- | --- | --- | --- | --- |
| **QQ 收发消息** | OneBot 客户端 → `dsh-isla-onebot` | `ws://127.0.0.1:6199/ws` | `dsh-isla-onebot` 的 **`reverseAccessToken`** | 必填，即使本机回环也校验 |
| **旁路采集原始消息** | OneBot 客户端 → `isla-memory` | `ws://127.0.0.1:17422/ws/onebot/<platform>/<botId>`（例：`.../ws/onebot/qq/isla`） | Core 该机器人的 **`onebot.accessToken`** | 必填，即使本机回环也校验；与上一条**互相独立** |
| **记忆查询与 `/imem`** | `dsh-isla-memory` → `isla-memory` | `http://127.0.0.1:17422/api/v1/*` | Core 签发的 **`Host Token`**（Bearer） | 只需在 DSH 插件配置，不在 OneBot 客户端配置 |

> 如果你在 `dsh-isla-onebot` 使用了 `forward-ws`（主动连接 OneBot 客户端），则 OneBot 客户端只需保留一条向 `isla-memory` 发起的反向 WS（或在 Core 侧也改为 `forward` 主动连接）。

---

## 五、验证首轮对话

1. 打开 `isla-memory` 控制台首页：
   - 确认机器人卡片上的 OneBot 状态不再提示未连接。
2. 给机器人发送一条测试消息（私聊或已允许的群聊）：
   - 确认机器人正常回复（`dsh-isla-onebot` 链路正常）。
   - 发送 **`/imem status`**，确认收到 `isla-memory` 返回的记忆状态回执（`dsh-isla-memory` + Host Token + 机器人登记均正常）。
3. 回到 Core 控制台「记忆浏览器 → 原始消息」：
   - 确认刚发送的消息与机器人的回复均已落盘。
   - 若已配置提炼模型，等待空闲超时或达到批次条数后，可在「提炼进度」中观察情景/语义记忆生成。

---

## 六、备份、升级与回退

### 日常备份

1. 双击 `stop.cmd` 彻底停止 `isla-memory`（或使用离线快照命令）。
2. 复制整个 `data\` 目录到安全位置（包含数据库与配置文件；**含明文 API Key 与 Host Token，请妥善保管**）。

也可在停止服务后使用版本化快照 CLI（逐个机器人导出/恢复）：

```powershell
# 在 portable 目录根下执行
.\runtime\node.exe .\app\dist\snapshot-cli.js export --data-dir .\data --bot-id isla --snapshot .\backup-isla
.\runtime\node.exe .\app\dist\snapshot-cli.js import --data-dir .\data-restore --bot-id isla --snapshot .\backup-isla
```

### 版本升级

1. 运行 `stop.cmd` 彻底停止服务。
2. 完整备份 `data\` 目录。
3. 用新版压缩包中的 `app\`、`runtime\` 与启停脚本替换旧文件，**保留 `data\` 与 `core.env` 不变**。
4. 运行 `start.cmd` 启动。
   - 若控制台或日志提示数据库 schema 版本不匹配，程序会**安全拒绝写入**并给出中文阻断说明；请先恢复旧版并按指引导出快照，切勿直接删除 `data\`。

---

## 七、常见问题排查

| 现象 / 提示 | 可能原因与处理方法 |
| --- | --- |
| `dsh-isla-memory` 提示**缺少 `dsh-isla-onebot`** | 未安装或未启用 `dsh-isla-onebot`，请先确认其已加载并正常运行 |
| `dsh-isla-memory` 提示**未填 Host Token** | 未配置 `hostToken`，请在 Core 控制台签发后粘贴到插件设置 |
| `dsh-isla-memory` 提示 **Core 离线** | `isla-memory` 未启动，或 `coreBaseUrl` 地址/端口与 `core.env` 不一致；运行 `status.cmd` 查看 |
| `dsh-isla-memory` 提示**机器人未登记（`404`）** | 独立 HTTP 模式不自动登记机器人；请在 Core 控制台手动创建与当前 `(platform, accountId)` 匹配的机器人 |
| `dsh-isla-onebot` 反向 WS 启动失败 | 未填写 `reverseAccessToken`（本机回环也强制必填）；点击「自动生成」并同步到 OneBot 客户端 |
| Core 反向 WS 连不上 / 被拒绝 | 检查路径是否为 `/ws/onebot/<platform>/<botId>`，且 Access Token 与 Core 控制台完全一致 |
| `start.cmd` 提示端口被占用 | 在 `core.env` 中修改 `ISLA_MEMORY_PORT`（如 `17423`），并同步更新 `dsh-isla-memory` 的 `coreBaseUrl` 与 OneBot 反向 WS 地址 |
| `logs\core-*.err.log` 有错误 | 先执行 `status.cmd` 定位最新日志路径，重点检查配置文件 JSON 语法、模型 HTTPS 与 `allowExternalCloudModels` |
| 想调整本地离线 ONNX Embedding | 便携包已内置 ONNX 运行时与 `bge-small-zh-v1.5` 模型并默认启用；若使用源码/npm 部署且选项被置灰，请按需安装 `@isla-memory/embedding-onnx` 与 `onnxruntime-node` 后重启 |
