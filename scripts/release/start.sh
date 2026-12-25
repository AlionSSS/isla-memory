#!/usr/bin/env bash
# Isla Memory 便携版启动脚本（Linux）
# 读取可选 core.env，校验运行时与端口占用，后台启动并等待 /healthz 就绪。
set -euo pipefail

NO_BROWSER=0
TIMEOUT_SECONDS=20

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-browser) NO_BROWSER=1; shift ;;
    --timeout) TIMEOUT_SECONDS="$2"; shift 2 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$ROOT/app"
CORE_CLI="$APP_DIR/dist/webui-cli.js"
ENV_FILE="$ROOT/core.env"

import_core_env() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    local trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -z "$trimmed" || "$trimmed" == \#* ]] && continue
    [[ "$trimmed" == *=* ]] || continue
    local key="${trimmed%%=*}"
    local val="${trimmed#*=}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ ${#val} -ge 2 ]]; then
      if [[ ( "$val" == \"*\" ) || ( "$val" == \'*\' ) ]]; then
        val="${val:1:${#val}-2}"
      fi
    fi
    [[ -n "$key" ]] || continue
    # 已有进程环境变量优先于 core.env
    if [[ -z "${!key+x}" || -z "${!key}" ]]; then
      export "$key=$val"
    fi
  done < "$file"
}

parse_bool() {
  local raw="${1:-}"
  local def="${2:-false}"
  local norm
  norm="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"
  case "$norm" in
    1|true|yes|on) echo "true" ;;
    0|false|no|off) echo "false" ;;
    *) echo "$def" ;;
  esac
}

normalize_base_path() {
  local raw="${1:-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ -z "$raw" || "$raw" == "/" ]]; then
    echo ""
    return
  fi
  [[ "$raw" == /* ]] || raw="/$raw"
  echo "${raw%/}"
}

import_core_env "$ENV_FILE"

LISTEN_HOST="${ISLA_MEMORY_HOST:-127.0.0.1}"
PORT="${ISLA_MEMORY_PORT:-17422}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [[ "$PORT" -lt 1 || "$PORT" -gt 65535 ]]; then
  echo "启动失败：无效端口 ISLA_MEMORY_PORT=$PORT" >&2
  exit 1
fi

DATA_DIR_RAW="${ISLA_MEMORY_DATA_DIR:-./data}"
if [[ "$DATA_DIR_RAW" == /* ]]; then
  DATA_DIR="$DATA_DIR_RAW"
else
  DATA_DIR="$ROOT/$DATA_DIR_RAW"
fi

BASE_PATH="$(normalize_base_path "${ISLA_MEMORY_BASE_PATH:-}")"
TRUST_PROXY="$(parse_bool "${ISLA_MEMORY_TRUST_PROXY:-}" "false")"
OPEN_BROWSER="$(parse_bool "${ISLA_MEMORY_OPEN_BROWSER:-}" "false")"

DISPLAY_HOST="$LISTEN_HOST"
if [[ "$LISTEN_HOST" == "0.0.0.0" || "$LISTEN_HOST" == "::" ]]; then
  DISPLAY_HOST="127.0.0.1"
fi
BASE_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/"
HEALTH_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/healthz"

if [[ ! -f "$CORE_CLI" ]]; then
  echo "启动失败：找不到主程序 $CORE_CLI" >&2
  echo "请确认压缩包已完整解压，勿只复制单个脚本。" >&2
  exit 1
fi

BUNDLED_NODE="$ROOT/runtime/node"
if [[ -x "$BUNDLED_NODE" ]]; then
  NODE_EXE="$BUNDLED_NODE"
elif command -v node >/dev/null 2>&1; then
  NODE_EXE="$(command -v node)"
else
  echo "启动失败：未找到内置 runtime/node，且系统 PATH 中也没有 node。" >&2
  exit 1
fi

NODE_VER="$("$NODE_EXE" -p 'process.versions.node' 2>/dev/null || echo 'unknown')"
if ! "$NODE_EXE" -e 'const [maj,min]=(process.versions.node||"").split(".").map(Number); process.exit(((maj===22&&min>=19)||maj>=24)?0:1)'; then
  echo "启动失败：Node.js 版本 $NODE_VER 不受支持（需要 ^22.19.0 或 >=24.0.0）。" >&2
  exit 1
fi

LOG_DIR="$ROOT/logs"
mkdir -p "$DATA_DIR" "$LOG_DIR"
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
PID_FILE="$DATA_DIR/core.pid"

check_health() {
  local url="$1"
  "$NODE_EXE" -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) })
      .then(async (r) => {
        if (!r.ok) process.exit(1);
        const j = await r.json();
        if (j && j.ok === true && j.service === "isla-memory") {
          console.log(j.version || "");
          process.exit(0);
        }
        process.exit(1);
      })
      .catch(() => process.exit(1));
  ' "$url" 2>/dev/null
}

port_in_use() {
  local host="$1"
  local port="$2"
  "$NODE_EXE" -e '
    import("node:net").then(({ createConnection }) => {
      const s = createConnection({ host: process.argv[1], port: Number(process.argv[2]) });
      s.setTimeout(500);
      s.once("connect", () => { s.destroy(); process.exit(0); });
      s.once("timeout", () => { s.destroy(); process.exit(1); });
      s.once("error", () => { process.exit(1); });
    });
  ' "$host" "$port" 2>/dev/null
}

# 检查是否已有运行中的本实例
if [[ -f "$PID_FILE" ]]; then
  EXISTING_INFO="$("$NODE_EXE" -e '
    const fs = require("node:fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write([j.pid||0, j.host||"", j.port||0, j.basePath||""].join("\t"));
    } catch {}
  ' "$PID_FILE" 2>/dev/null || true)"
  if [[ -n "$EXISTING_INFO" ]]; then
    IFS=$'\t' read -r OLD_PID OLD_HOST OLD_PORT OLD_BASE <<< "$EXISTING_INFO"
    if [[ "$OLD_PID" =~ ^[0-9]+$ ]] && [[ "$OLD_PID" -gt 0 ]] && kill -0 "$OLD_PID" 2>/dev/null; then
      [[ -z "$OLD_HOST" || "$OLD_HOST" == "0.0.0.0" || "$OLD_HOST" == "::" ]] && OLD_HOST="127.0.0.1"
      OLD_BASE="$(normalize_base_path "$OLD_BASE")"
      OLD_HEALTH_URL="http://${OLD_HOST}:${OLD_PORT}${OLD_BASE}/healthz"
      if OLD_VER="$(check_health "$OLD_HEALTH_URL")"; then
        echo "Isla Memory 已在运行（PID ${OLD_PID}，版本 ${OLD_VER}）：http://${OLD_HOST}:${OLD_PORT}${OLD_BASE}/"
        exit 0
      fi
    fi
  fi
fi

# 探测端口占用
if port_in_use "$DISPLAY_HOST" "$PORT"; then
  if PROBE_VER="$(check_health "$HEALTH_URL")"; then
    echo "提示：端口 ${PORT} 上已有 Isla Memory（版本 ${PROBE_VER}）在运行：${BASE_URL}"
    exit 0
  fi
  echo "启动失败：端口 ${DISPLAY_HOST}:${PORT} 已被其他程序占用。" >&2
  echo "请在根目录创建 core.env 并设置 ISLA_MEMORY_PORT=其他端口 后重试。" >&2
  exit 1
fi

STAMP="$(date '+%Y%m%d-%H%M%S')"
OUT_LOG="$LOG_DIR/core-${STAMP}.out.log"
ERR_LOG="$LOG_DIR/core-${STAMP}.err.log"

ARGS=("$CORE_CLI" "--data-dir" "$DATA_DIR" "--host" "$LISTEN_HOST" "--port" "$PORT")
[[ -n "$BASE_PATH" ]] && ARGS+=("--base-path" "$BASE_PATH")
[[ "$TRUST_PROXY" == "true" ]] && ARGS+=("--trust-proxy")

(
  cd "$APP_DIR"
  nohup "$NODE_EXE" "${ARGS[@]}" </dev/null >>"$OUT_LOG" 2>>"$ERR_LOG" &
  echo $! > "$PID_FILE.tmp"
)
SERVER_PID="$(cat "$PID_FILE.tmp")"
rm -f "$PID_FILE.tmp"

DEADLINE=$(( $(date +%s) + TIMEOUT_SECONDS ))
HEALTH_VER=""
while [[ $(date +%s) -lt $DEADLINE ]]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  if HEALTH_VER="$(check_health "$HEALTH_URL")"; then
    break
  fi
  sleep 0.3
done

if [[ -z "$HEALTH_VER" ]]; then
  echo "启动失败：Isla Memory 在 ${TIMEOUT_SECONDS} 秒内未通过健康检查 (${HEALTH_URL})。" >&2
  for log_path in "$ERR_LOG" "$OUT_LOG"; do
    if [[ -s "$log_path" ]]; then
      echo "" >&2
      echo "--- 最新日志：$(basename "$log_path") ---" >&2
      tail -n 30 "$log_path" >&2
    fi
  done
  exit 1
fi

"$NODE_EXE" -e '
  const fs = require("node:fs");
  const [pidFile, pid, host, port, basePath, dataDir, outLog, errLog] = process.argv.slice(1);
  const record = {
    pid: Number(pid),
    host,
    port: Number(port),
    basePath,
    dataDir,
    startedAt: new Date().toISOString(),
    outLog,
    errLog,
  };
  fs.writeFileSync(pidFile, JSON.stringify(record, null, 2) + "\n", "utf8");
' "$PID_FILE" "$SERVER_PID" "$LISTEN_HOST" "$PORT" "$BASE_PATH" "$DATA_DIR" "$OUT_LOG" "$ERR_LOG"

echo "Isla Memory 已启动（PID ${SERVER_PID}，版本 ${HEALTH_VER}）"
echo "控制台地址：${BASE_URL}"
echo "数据目录  ：${DATA_DIR}"
echo "日志目录  ：${LOG_DIR}"

if [[ ! -f "$DATA_DIR/.webui-auth.json" && -z "${ISLA_MEMORY_ADMIN_TOKEN:-}" ]]; then
  echo "首次启动提示：请在本机浏览器中打开控制台（或通过 SSH 端口转发），完成管理员访问令牌初始化。"
fi

if [[ "$OPEN_BROWSER" == "true" && "$NO_BROWSER" -eq 0 ]] && command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$BASE_URL" >/dev/null 2>&1 || true
fi
exit 0
