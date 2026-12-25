#!/usr/bin/env bash
# 构建 Isla Memory 独立便携完整包（linux-x64，内置 Node 运行时、ONNX 运行时与默认离线模型）。
# 用法：
#   bash scripts/build-release-linux.sh
#   bash scripts/build-release-linux.sh --model-source-dir ~/.local/share/isla-memory/models/bge-small-zh-v1.5
set -euo pipefail

PLATFORM="linux-x64"
NODE_PATH=""
OUTPUT_DIR=""
ONNX_RUNTIME_VERSION="1.31.1"
MODEL_ID="bge-small-zh-v1.5"
MODEL_SOURCE_DIR=""
SKIP_INSTALL=0
KEEP_STAGING=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --node-path) NODE_PATH="$2"; shift 2 ;;
    --output-dir) OUTPUT_DIR="$2"; shift 2 ;;
    --onnxruntime-version) ONNX_RUNTIME_VERSION="$2"; shift 2 ;;
    --model-id) MODEL_ID="$2"; shift 2 ;;
    --model-source-dir) MODEL_SOURCE_DIR="$2"; shift 2 ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --keep-staging) KEEP_STAGING=1; shift ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

fail() {
  echo "打包中止：$1" >&2
  exit 1
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -z "$OUTPUT_DIR" ]]; then
  OUTPUT_DIR="$REPO_ROOT/release"
fi
mkdir -p "$OUTPUT_DIR"
OUTPUT_DIR="$(cd "$OUTPUT_DIR" && pwd)"

command -v npm >/dev/null 2>&1 || fail "找不到 npm，请确认 Node.js 在 PATH 里。"

if [[ -z "$NODE_PATH" ]]; then
  command -v node >/dev/null 2>&1 || fail "找不到 node，请传入 --node-path。"
  NODE_PATH="$(command -v node)"
fi
NODE_PATH="$(readlink -f "$NODE_PATH")"
[[ -x "$NODE_PATH" ]] || fail "找不到指定的 Node.js 可执行文件：$NODE_PATH"

NODE_VERSION="$("$NODE_PATH" -p 'process.versions.node')"
if ! "$NODE_PATH" -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(((maj===22&&min>=19)||maj>=24)?0:1)'; then
  fail "Node.js 版本 $NODE_VERSION 不满足 engines.node（需要 ^22.19.0 || >=24.0.0）。"
fi

VERSION="$("$NODE_PATH" -p "require('$REPO_ROOT/package.json').version")"
BUNDLE_NAME="isla-memory-v${VERSION}-${PLATFORM}"
RELEASE_TEMPLATES="$REPO_ROOT/scripts/release"

echo "=== 构建完整版 $BUNDLE_NAME ==="
echo "Node 运行时：$NODE_PATH (v$NODE_VERSION)"
echo "默认模型   ：$MODEL_ID"
echo "输出目录   ：$OUTPUT_DIR"

# 1. 安装依赖并清理后构建
cd "$REPO_ROOT"
if [[ "$SKIP_INSTALL" -eq 0 ]]; then
  echo ""
  echo "[1/5] 执行 npm ci --ignore-scripts（使用自带预编译二进制）..."
  npm ci --ignore-scripts
  npm --prefix webui ci
else
  echo ""
  echo "[1/5] 跳过 npm ci（--skip-install）"
fi

echo ""
echo "[2/5] 清理旧 dist 并构建主程序与 @isla-memory/embedding-onnx..."
rm -rf "$REPO_ROOT/dist" "$REPO_ROOT/packages/embedding-onnx/dist"
npm run build
npm --prefix packages/embedding-onnx run build

# 2. 准备暂存目录
STAGING_ROOT="$OUTPUT_DIR/_staging_${BUNDLE_NAME}"
PACKAGE_ROOT="$STAGING_ROOT/$BUNDLE_NAME"
APP_DIR="$PACKAGE_ROOT/app"
RUNTIME_DIR="$PACKAGE_ROOT/runtime"
DATA_DIR="$PACKAGE_ROOT/data"
MODEL_DEST_DIR="$DATA_DIR/models/$MODEL_ID"
LOGS_DIR="$PACKAGE_ROOT/logs"

rm -rf "$STAGING_ROOT"
mkdir -p "$APP_DIR" "$RUNTIME_DIR" "$MODEL_DEST_DIR" "$LOGS_DIR"

# 3. 拷贝 app/ 并安装生产依赖 + 内置本地 ONNX 运行时（仅保留目标平台二进制）
echo ""
echo "[3/5] 准备 app/、生产依赖、ONNX 运行时与预置模型..."
cp -R "$REPO_ROOT/dist" "$APP_DIR/dist"
find "$APP_DIR/dist" -type f -name '*.map' -delete

cp "$REPO_ROOT/package.json" "$APP_DIR/package.json"
cp "$REPO_ROOT/package-lock.json" "$APP_DIR/package-lock.json"
[[ -f "$REPO_ROOT/LICENSE" ]] && cp "$REPO_ROOT/LICENSE" "$APP_DIR/LICENSE"
[[ -f "$REPO_ROOT/README.md" ]] && cp "$REPO_ROOT/README.md" "$APP_DIR/README.md"
[[ -f "$REPO_ROOT/docs/rollout/core-config.template.json" ]] && cp "$REPO_ROOT/docs/rollout/core-config.template.json" "$APP_DIR/config-example.json"

(
  cd "$APP_DIR"
  npm ci --omit=dev --ignore-scripts
  echo "安装 onnxruntime-node@${ONNX_RUNTIME_VERSION}（--omit=dev --ignore-scripts）..."
  npm install --no-save --no-package-lock --ignore-scripts --omit=dev "onnxruntime-node@${ONNX_RUNTIME_VERSION}"
)

# 防止 devDependencies 混入便携包
for dev_only in typescript @types/node @types/better-sqlite3 @types/ws @biomejs/biome; do
  if [[ -e "$APP_DIR/node_modules/$dev_only" ]]; then
    fail "检测到开发依赖混入生产包：$APP_DIR/node_modules/$dev_only"
  fi
done

# 拷贝已构建的 @isla-memory/embedding-onnx（不修改 Core package.json）
ONNX_PKG_SRC="$REPO_ROOT/packages/embedding-onnx"
ONNX_PKG_DEST="$APP_DIR/node_modules/@isla-memory/embedding-onnx"
rm -rf "$ONNX_PKG_DEST"
mkdir -p "$ONNX_PKG_DEST"
cp "$ONNX_PKG_SRC/package.json" "$ONNX_PKG_DEST/package.json"
cp -R "$ONNX_PKG_SRC/dist" "$ONNX_PKG_DEST/dist"
[[ -f "$ONNX_PKG_SRC/README.md" ]] && cp "$ONNX_PKG_SRC/README.md" "$ONNX_PKG_DEST/README.md"

# 裁剪三大原生模块的非目标平台预编译二进制
TARGET_OS="linux"
TARGET_ARCH="x64"
TARGET_PREBUILD="${TARGET_OS}-${TARGET_ARCH}"

ORT_BIN_ROOT="$APP_DIR/node_modules/onnxruntime-node/bin"
if [[ -d "$ORT_BIN_ROOT" ]]; then
  for napi_dir in "$ORT_BIN_ROOT"/*; do
    [[ -d "$napi_dir" ]] || continue
    for os_dir in "$napi_dir"/*; do
      [[ -d "$os_dir" ]] || continue
      if [[ "$(basename "$os_dir")" != "$TARGET_OS" ]]; then
        rm -rf "$os_dir"
        continue
      fi
      for arch_dir in "$os_dir"/*; do
        [[ -d "$arch_dir" ]] || continue
        if [[ "$(basename "$arch_dir")" != "$TARGET_ARCH" ]]; then
          rm -rf "$arch_dir"
        fi
      done
    done
  done
fi

BS_PREBUILDS="$APP_DIR/node_modules/better-sqlite3/prebuilds"
if [[ -d "$BS_PREBUILDS" ]]; then
  for item in "$BS_PREBUILDS"/*; do
    [[ -e "$item" ]] || continue
    if [[ "$(basename "$item")" != "${TARGET_PREBUILD}.node" ]]; then
      rm -rf "$item"
    fi
  done
fi

USEARCH_PREBUILDS="$APP_DIR/node_modules/usearch/prebuilds"
if [[ -d "$USEARCH_PREBUILDS" ]]; then
  for item in "$USEARCH_PREBUILDS"/*; do
    [[ -e "$item" ]] || continue
    if [[ "$(basename "$item")" != "$TARGET_PREBUILD" ]]; then
      rm -rf "$item"
    fi
  done
fi

# 预置并校验默认离线模型
MODEL_CACHE_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/isla-memory/models/$MODEL_ID"
MODEL_CANDIDATES=()
[[ -n "$MODEL_SOURCE_DIR" ]] && MODEL_CANDIDATES+=("$MODEL_SOURCE_DIR")
MODEL_CANDIDATES+=("$MODEL_CACHE_ROOT")

MODEL_INFO="$("$NODE_PATH" --input-type=module -e "
  import { createHash } from 'node:crypto';
  import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
  import { dirname, join } from 'node:path';
  import { embeddingModel } from './dist/llm/model-fetch.js';

  const [modelId, destDir, ...candidates] = process.argv.slice(1);
  const manifest = embeddingModel(modelId);
  const verify = (filePath, bytes, sha256) => {
    if (!existsSync(filePath)) return false;
    if (statSync(filePath).size !== bytes) return false;
    const h = createHash('sha256').update(readFileSync(filePath)).digest('hex');
    return h.toLowerCase() === sha256.toLowerCase();
  };

  let needFetch = false;
  for (const file of manifest.files) {
    const dest = join(destDir, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    let copied = false;
    for (const root of candidates) {
      const src = join(root, file.path);
      if (verify(src, file.bytes, file.sha256)) {
        copyFileSync(src, dest);
        console.error('已复用本地模型文件：' + src);
        copied = true;
        break;
      }
    }
    if (!copied) needFetch = true;
  }
  console.log(JSON.stringify({
    needFetch,
    dimensions: manifest.dimensions,
    pooling: manifest.pooling,
    files: manifest.files,
  }));
" "$MODEL_ID" "$MODEL_DEST_DIR" "${MODEL_CANDIDATES[@]}")"

NEED_FETCH="$("$NODE_PATH" -p "JSON.parse(process.argv[1]).needFetch" "$MODEL_INFO")"
EXPECTED_DIMS="$("$NODE_PATH" -p "JSON.parse(process.argv[1]).dimensions" "$MODEL_INFO")"
MODEL_POOLING="$("$NODE_PATH" -p "JSON.parse(process.argv[1]).pooling" "$MODEL_INFO")"

if [[ "$NEED_FETCH" == "true" ]]; then
  echo "本地缓存未命中或校验不符，调用 scripts/models/fetch.mjs 下载 ${MODEL_ID}..."
  "$NODE_PATH" "$REPO_ROOT/scripts/models/fetch.mjs" "$MODEL_ID" --dir "$MODEL_DEST_DIR"
fi

"$NODE_PATH" --input-type=module -e "
  import { createHash } from 'node:crypto';
  import { existsSync, readFileSync, statSync } from 'node:fs';
  import { join } from 'node:path';
  const [infoJson, destDir] = process.argv.slice(1);
  const info = JSON.parse(infoJson);
  for (const file of info.files) {
    const p = join(destDir, file.path);
    if (!existsSync(p)) throw new Error('missing ' + p);
    if (statSync(p).size !== file.bytes) throw new Error('size mismatch ' + p);
    const h = createHash('sha256').update(readFileSync(p)).digest('hex');
    if (h.toLowerCase() !== file.sha256.toLowerCase()) throw new Error('sha256 mismatch ' + p);
  }
" "$MODEL_INFO" "$MODEL_DEST_DIR"
echo "预置模型校验通过：${MODEL_ID} -> data/models/${MODEL_ID}/"

for required in \
  "$APP_DIR/dist/webui-cli.js" \
  "$APP_DIR/dist/webui-assets/index.html" \
  "$APP_DIR/dist/vectors/ann-worker.js" \
  "$APP_DIR/node_modules/better-sqlite3/prebuilds/linux-x64.node" \
  "$APP_DIR/node_modules/usearch/prebuilds/linux-x64/usearch.node" \
  "$APP_DIR/node_modules/@isla-memory/embedding-onnx/dist/index.js"; do
  [[ -e "$required" ]] || fail "构建产物缺少必要文件或模块：$required"
done

if ! find "$APP_DIR/node_modules/onnxruntime-node/bin" -path '*/linux/x64/onnxruntime_binding.node' | grep -q .; then
  fail "构建产物缺少 onnxruntime-node linux/x64 绑定文件。"
fi

# 4. 内置便携 Node.js、端到端冒烟校验与启停脚本
echo ""
echo "[4/5] 拷贝便携 Node.js 运行时、执行冒烟校验并拷贝启停脚本..."
cp "$NODE_PATH" "$RUNTIME_DIR/node"
chmod 0755 "$RUNTIME_DIR/node"
BUNDLED_NODE="$RUNTIME_DIR/node"
BUNDLED_VER="$("$BUNDLED_NODE" -p 'process.versions.node')"
[[ "$BUNDLED_VER" == "$NODE_VERSION" ]] || fail "内置 runtime/node 版本不一致：$BUNDLED_VER != $NODE_VERSION"

(
  cd "$APP_DIR"
  "$BUNDLED_NODE" --input-type=module -e "
    import { resolve } from 'node:path';
    import Database from 'better-sqlite3';
    import { loadUsearch } from './dist/vectors/index.js';
    const db = new Database(':memory:');
    if (db.prepare('SELECT 1 AS ok').get().ok !== 1) throw new Error('better-sqlite3 probe failed');
    db.close();
    const u = await loadUsearch();
    if (typeof u.exactSearch !== 'function') throw new Error('usearch exactSearch missing');
    const { createOnnxEmbeddingProvider } = await import('@isla-memory/embedding-onnx');
    const provider = createOnnxEmbeddingProvider({
      modelDir: resolve('../data/models/${MODEL_ID}'),
      dimensions: ${EXPECTED_DIMS},
      pooling: '${MODEL_POOLING}',
    });
    try {
      const vectors = await provider.embedBatch(['isla-memory smoke test']);
      if (vectors.length !== 1 || vectors[0].length !== ${EXPECTED_DIMS}) {
        throw new Error('ONNX inference dimension mismatch');
      }
      if (!vectors[0].every((v) => Number.isFinite(v))) {
        throw new Error('ONNX inference returned non-finite vector');
      }
    } finally {
      await provider.dispose?.();
    }
    console.log('native-ok');
  "
)
echo "原生模块与 ONNX 推理冒烟校验通过（better-sqlite3 + usearch + ${MODEL_ID} ${EXPECTED_DIMS}d）。"

# 临时数据目录启动一次 webui-cli.js，验证 /healthz 与默认 ONNX 配置自动写入
SMOKE_DATA_DIR="$STAGING_ROOT/_smoke-data"
mkdir -p "$SMOKE_DATA_DIR/models/$MODEL_ID"
cp -R "$MODEL_DEST_DIR"/. "$SMOKE_DATA_DIR/models/$MODEL_ID/"
SMOKE_PORT="$("$BUNDLED_NODE" -e 'import("node:net").then(({createServer})=>{const s=createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});});')"

"$BUNDLED_NODE" "$APP_DIR/dist/webui-cli.js" --data-dir "$SMOKE_DATA_DIR" --host 127.0.0.1 --port "$SMOKE_PORT" >/dev/null 2>&1 &
SMOKE_PID=$!
cleanup_smoke() {
  if kill -0 "$SMOKE_PID" 2>/dev/null; then
    kill -TERM "$SMOKE_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "$SMOKE_PID" 2>/dev/null || true
  fi
  rm -rf "$SMOKE_DATA_DIR"
}
trap cleanup_smoke EXIT

SMOKE_OK=0
DEADLINE=$(( $(date +%s) + 15 ))
while [[ $(date +%s) -lt $DEADLINE ]]; do
  if "$BUNDLED_NODE" -e "
    fetch('http://127.0.0.1:${SMOKE_PORT}/healthz', { signal: AbortSignal.timeout(2000) })
      .then(async (r) => {
        if (!r.ok) process.exit(1);
        const j = await r.json();
        process.exit(j && j.ok === true && j.service === 'isla-memory' ? 0 : 1);
      })
      .catch(() => process.exit(1));
  " 2>/dev/null; then
    SMOKE_OK=1
    break
  fi
  sleep 0.25
done
[[ "$SMOKE_OK" -eq 1 ]] || fail "便携包 webui-cli.js 冒烟启动未通过 /healthz 检查。"

SMOKE_CFG_PATH="$SMOKE_DATA_DIR/isla-memory.config.json"
[[ -f "$SMOKE_CFG_PATH" ]] || fail "便携包首次启动未自动生成 isla-memory.config.json 默认 ONNX 配置。"
"$BUNDLED_NODE" -e "
  const fs = require('node:fs');
  const cfg = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
  const expectedDir = 'models/' + process.argv[2];
  const expectedDims = Number(process.argv[3]);
  if (cfg.embedding?.mode !== 'onnx' || cfg.embedding?.modelDir !== expectedDir || Number(cfg.embedding?.dimensions) !== expectedDims) {
    console.error('默认 embedding 配置不符合预期：', JSON.stringify(cfg.embedding));
    process.exit(1);
  }
" "$SMOKE_CFG_PATH" "$MODEL_ID" "$EXPECTED_DIMS"

if [[ -f "$SMOKE_DATA_DIR/.shutdown-token" ]]; then
  SMOKE_TOK="$(tr -d '\r\n' < "$SMOKE_DATA_DIR/.shutdown-token")"
  "$BUNDLED_NODE" -e "
    fetch('http://127.0.0.1:${SMOKE_PORT}/__internal/shutdown', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.argv[1] },
      signal: AbortSignal.timeout(5000),
    }).then(() => process.exit(0)).catch(() => process.exit(0));
  " "$SMOKE_TOK" 2>/dev/null || true
  wait "$SMOKE_PID" 2>/dev/null || true
fi
cleanup_smoke
trap - EXIT
echo "webui-cli.js 首启冒烟校验通过（/healthz 正常，默认启用 onnx ${MODEL_ID} ${EXPECTED_DIMS}d）。"

for sh_file in start.sh stop.sh status.sh; do
  cp "$RELEASE_TEMPLATES/$sh_file" "$PACKAGE_ROOT/$sh_file"
  chmod 0755 "$PACKAGE_ROOT/$sh_file"
done
cp "$RELEASE_TEMPLATES/core.env.example" "$PACKAGE_ROOT/core.env.example"
cp "$RELEASE_TEMPLATES/README.linux.txt" "$PACKAGE_ROOT/README.txt"
[[ -f "$REPO_ROOT/QUICKSTART.md" ]] && cp "$REPO_ROOT/QUICKSTART.md" "$PACKAGE_ROOT/QUICKSTART.md"

# 5. 打包 tar.gz 与 sha256 校验文件
echo ""
echo "[5/5] 打包 tar.gz 与 sha256 校验文件..."
TAR_PATH="$OUTPUT_DIR/${BUNDLE_NAME}.tar.gz"
SHA_PATH="${TAR_PATH}.sha256"
rm -f "$TAR_PATH" "$SHA_PATH"

tar -czf "$TAR_PATH" -C "$STAGING_ROOT" "$BUNDLE_NAME"
HASH="$(sha256sum "$TAR_PATH" | awk '{print $1}')"
printf '%s  %s.tar.gz\n' "$HASH" "$BUNDLE_NAME" > "$SHA_PATH"

SIZE_MB="$(du -m "$TAR_PATH" | awk '{print $1}')"
if [[ "$KEEP_STAGING" -eq 0 ]]; then
  rm -rf "$STAGING_ROOT"
fi

echo ""
echo "打包完成！"
echo "压缩包：${TAR_PATH} (${SIZE_MB} MiB)"
echo "校验值：${SHA_PATH}"
echo "SHA256：${HASH}"
