#!/usr/bin/env bash
# Isla Memory 便携版状态查询脚本（Linux）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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
    if [[ -z "${!key+x}" || -z "${!key}" ]]; then
      export "$key=$val"
    fi
  done < "$file"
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

BUNDLED_NODE="$ROOT/runtime/node"
if [[ -x "$BUNDLED_NODE" ]]; then
  NODE_EXE="$BUNDLED_NODE"
elif command -v node >/dev/null 2>&1; then
  NODE_EXE="$(command -v node)"
else
  NODE_EXE=""
fi

LISTEN_HOST="${ISLA_MEMORY_HOST:-127.0.0.1}"
PORT="${ISLA_MEMORY_PORT:-17422}"
BASE_PATH="$(normalize_base_path "${ISLA_MEMORY_BASE_PATH:-}")"
DATA_DIR_RAW="${ISLA_MEMORY_DATA_DIR:-./data}"
if [[ "$DATA_DIR_RAW" == /* ]]; then
  DATA_DIR="$DATA_DIR_RAW"
else
  DATA_DIR="$ROOT/$DATA_DIR_RAW"
fi
if [[ -d "$DATA_DIR" ]]; then
  DATA_DIR="$(cd "$DATA_DIR" && pwd)"
fi

PID_FILE="$DATA_DIR/core.pid"
RECORDED_PID=0
if [[ -f "$PID_FILE" && -n "$NODE_EXE" ]]; then
  PARSED="$("$NODE_EXE" -e '
    const fs = require("node:fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write([j.pid||0, j.host||"", j.port||0, j.basePath||"", j.dataDir||""].join("\t"));
    } catch {}
  ' "$PID_FILE" 2>/dev/null || true)"
  if [[ -n "$PARSED" ]]; then
    IFS=$'\t' read -r P_PID P_HOST P_PORT P_BASE P_DIR <<< "$PARSED"
    [[ "$P_PID" =~ ^[0-9]+$ && "$P_PID" -gt 0 ]] && RECORDED_PID="$P_PID"
    [[ -n "$P_HOST" ]] && LISTEN_HOST="$P_HOST"
    [[ "$P_PORT" =~ ^[0-9]+$ && "$P_PORT" -gt 0 ]] && PORT="$P_PORT"
    BASE_PATH="$(normalize_base_path "$P_BASE")"
    [[ -n "$P_DIR" ]] && DATA_DIR="$P_DIR"
  fi
fi

DISPLAY_HOST="$LISTEN_HOST"
if [[ "$LISTEN_HOST" == "0.0.0.0" || "$LISTEN_HOST" == "::" ]]; then
  DISPLAY_HOST="127.0.0.1"
fi
BASE_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/"
HEALTH_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/healthz"
LOG_DIR="$ROOT/logs"

echo "=== Isla Memory 状态 ==="
echo "控制台地址：${BASE_URL}"
echo "数据目录  ：${DATA_DIR}"

if [[ "$RECORDED_PID" -gt 0 ]] && kill -0 "$RECORDED_PID" 2>/dev/null; then
  RSS_KB="$(ps -o rss= -p "$RECORDED_PID" 2>/dev/null | tr -d ' ' || echo '')"
  if [[ -n "$RSS_KB" ]]; then
    RSS_MB="$(( (RSS_KB + 512) / 1024 ))"
    echo "进程状态  ：运行中（PID ${RECORDED_PID}，内存约 ${RSS_MB} MiB）"
  else
    echo "进程状态  ：运行中（PID ${RECORDED_PID}）"
  fi
else
  echo "进程状态  ：未运行"
fi

if [[ -n "$NODE_EXE" ]]; then
  if HEALTH_VER="$("$NODE_EXE" -e '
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
  ' "$HEALTH_URL" 2>/dev/null)"; then
    echo "健康检查  ：正常（版本 ${HEALTH_VER}）"
  else
    echo "健康检查  ：不可达（${HEALTH_URL}）"
  fi
fi

if [[ -f "$DATA_DIR/.webui-auth.json" ]]; then
  echo "管理员鉴权：已初始化（.webui-auth.json）"
elif [[ -n "${ISLA_MEMORY_ADMIN_TOKEN:-}" ]]; then
  echo "管理员鉴权：由环境变量 ISLA_MEMORY_ADMIN_TOKEN 提供"
else
  echo "管理员鉴权：未初始化（首次打开本机控制台进行设置）"
fi

if [[ -d "$LOG_DIR" ]]; then
  LATEST_ERR="$(ls -1t "$LOG_DIR"/core-*.err.log 2>/dev/null | head -n 1 || true)"
  if [[ -n "$LATEST_ERR" ]]; then
    echo "最新错误日志：$(basename "$LATEST_ERR")"
    if [[ -s "$LATEST_ERR" ]]; then
      tail -n 10 "$LATEST_ERR" | sed 's/^/  /'
    else
      echo "  （空）"
    fi
  else
    echo "最新错误日志：无"
  fi
fi
exit 0
