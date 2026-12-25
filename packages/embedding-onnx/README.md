# `@isla-memory/embedding-onnx`

`@isla-memory/embedding-onnx` 是 `isla-memory` 的独立可选**纯离线本地 ONNX 向量嵌入扩展包**。它实现并导出符合 Core `embedding: { mode: 'custom_provider' }` 契约的本地推理提供方，**不列入 Core 的 `dependencies` 或 `optionalDependencies`**，保证云端 / Ollama 用户的 Core 默认安装增量体积保持轻量化（`< 15 MB`）。

## 安装与运行时依赖

仅当需要在本地断网环境下直接运行 ONNX 向量模型时按需安装：

```powershell
npm install @isla-memory/embedding-onnx onnxruntime-node
```

- `onnxruntime-node` 声明为可选 `peerDependencies`（`peerDependenciesMeta.onnxruntime-node.optional = true`），缺失时会在首次加载会话时给出明确安装提示；测试或宿主注入自定义运行时也无需强制依赖二进制包。
- 若宿主应用使用 `tsup`、`esbuild` 或 `rollup` 二次打包，**必须将 `onnxruntime-node`、`better-sqlite3` 和 `usearch` 标记为 `external`**，保留 `node_modules` 原生模块解析路径。

## 本地离线模型目录约定

扩展包严格要求全部权重与词表来自本机磁盘路径（显式拒绝 `http://`、`https://`、`file://` 等 URI），不触发任何隐式联网下载：

```text
models/bge-m3/
├── tokenizer.json               # HuggingFace fast tokenizer（内置支持 Unigram / WordPiece）
└── onnx/
    └── model.onnx               # 亦可位于根目录 model.onnx / model_quantized.onnx / model_int8.onnx
```

- **分词器支持**：纯 TypeScript 解析 HuggingFace `tokenizer.json`，原生覆盖 **`Unigram`**（如 `BAAI/bge-m3` / XLM-RoBERTa）与 **`WordPiece`**（如 `BAAI/bge-small-zh-v1.5` / BERT）及常用 `normalizer`；如需其他分词器结构，可通过 `options.tokenizer` 注入自定义 `tokenizeBatch`。
- **张量与精度适配**：自动按 `session.inputNames` 注入 `input_ids` / `attention_mask`（仅在模型声明时注入 `token_type_ids`）；支持 2D 句向量输出与 3D 序列输出（`'cls'` 或带掩码排除的 `'mean'` 池化）、FP32 与 IEEE-754 FP16（`Uint16Array`）解包、Matryoshka 截断与 L2 归一化。

## 快速接入与 `512d ↔ 1024d` 热切换

在独立常驻服务 `isla-memory` 中，直接在 WebUI「配置中心 → 全局基线」选择 `onnx`（本地离线），或在 `<dataDir>/isla-memory.config.json` 中配置：

```json
{
  "embedding": {
    "mode": "onnx",
    "modelDir": "./models/bge-m3",
    "dimensions": 512,
    "pooling": "cls"
  }
}
```

需要切换维度（如 `512 ↔ 1024`）时，直接修改 `dimensions` 并保存，Core 会通过双代并置热切换与共享模型池平滑完成迁移，不中断在线检索。

## 共享模型池与 15 分钟空闲自动释放

- **进程级共享模型池**：默认使用 `defaultOnnxEmbeddingPool`（也可通过 `createOnnxEmbeddingPool()` 显式隔离）。同一本地模型文件在多机器人之间、`512d ↔ 1024d` 热切换句柄之间自动复用同一个原生 `InferenceSession` 与分词表，冷启动并发请求自动 single-flight 去重。
- **15 分钟空闲卸载与透明重载**：当所有附加句柄连续 `15 分钟`（默认 `900_000 ms`，设为 `0` 可禁用）无在途推理时，后台定时器（`.unref()`，不阻塞进程退出）安全等待 `inFlight === 0` 后调用 `session.release()` 释放模型与分词表内存；下次检索或向量回填到来时自动重新加载，对 Core 与调用方完全透明。
- **原生生命周期防护**：若调用方在推理途中触发 `AbortSignal` 超时或取消，调用方立即收到中止错误，而模型池仍等待底层 `session.run()` 彻底返回后再允许 `session.release()` 执行，杜绝原生 C++ 运行时释放竞态。
