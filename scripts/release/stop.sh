#!/usr/bin/env bash
# Isla Memory 便携版优雅停止脚本（Linux）
# 优先调用本机鉴权停机接口 POST /__internal/shutdown，超时后再发送 SIGTERM / SIGKILL。
set -euo pipefail

TIMEOUT_SECONDS=15
while [[ $# -gt 0 ]]; do
  case "$1" in
    --timeout) TIMEOUT_SECONDS="$2"; shift 2 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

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
  echo "停止失败：未找到 runtime/node 或系统 node。" >&2
  exit 1
fi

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
LISTEN_HOST="${ISLA_MEMORY_HOST:-127.0.0.1}"
PORT="${ISLA_MEMORY_PORT:-17422}"
BASE_PATH="$(normalize_base_path "${ISLA_MEMORY_BASE_PATH:-}")"
TARGET_PID=0

if [[ -f "$PID_FILE" ]]; then
  PARSED="$("$NODE_EXE" -e '
    const fs = require("node:fs");
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.stdout.write([j.pid||0, j.host||"", j.port||0, j.basePath||"", j.dataDir||""].join("\t"));
    } catch {}
  ' "$PID_FILE" 2>/dev/null || true)"
  if [[ -n "$PARSED" ]]; then
    IFS=$'\t' read -r P_PID P_HOST P_PORT P_BASE P_DIR <<< "$PARSED"
    [[ "$P_PID" =~ ^[0-9]+$ && "$P_PID" -gt 0 ]] && TARGET_PID="$P_PID"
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
HEALTH_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/healthz"
SHUTDOWN_URL="http://${DISPLAY_HOST}:${PORT}${BASE_PATH}/__internal/shutdown"
SHUTDOWN_TOKEN_FILE="$DATA_DIR/.shutdown-token"

check_health() {
  "$NODE_EXE" -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) })
      .then(async (r) => {
        if (!r.ok) process.exit(1);
        const j = await r.json();
        process.exit(j && j.ok === true && j.service === "isla-memory" ? 0 : 1);
      })
      .catch(() => process.exit(1));
  ' "$HEALTH_URL" 2>/dev/null
}

pid_alive() {
  [[ "$TARGET_PID" -gt 0 ]] && kill -0 "$TARGET_PID" 2>/dev/null
}

HEALTH_UP=0
check_health && HEALTH_UP=1 || true

if ! pid_alive && [[ "$HEALTH_UP" -eq 0 ]]; then
  rm -f "$PID_FILE"
  echo "没有运行中的 Isla Memory 服务。"
  exit 0
fi

GRACEFUL_SENT=0
if [[ "$HEALTH_UP" -eq 1 && -f "$SHUTDOWN_TOKEN_FILE" ]]; then
  TOKEN="$(tr -d '\r\n' < "$SHUTDOWN_TOKEN_FILE")"
  if [[ -n "$TOKEN" ]]; then
    echo "正在请求 Isla Memory 优雅停止（${SHUTDOWN_URL}）..."
    if "$NODE_EXE" -e '
      fetch(process.argv[1], {
        method: "POST",
        headers: { Authorization: "Bearer " + process.argv[2] },
        signal: AbortSignal.timeout(5000),
      }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));
    ' "$SHUTDOWN_URL" "$TOKEN" 2>/dev/null; then
      GRACEFUL_SENT=1
    fi
  fi
fi

if [[ "$GRACEFUL_SENT" -eq 1 ]]; then
  DEADLINE=$(( $(date +%s) + TIMEOUT_SECONDS ))
  while [[ $(date +%s) -lt $DEADLINE ]]; do
    if ! pid_alive && ! check_health; then
      rm -f "$PID_FILE"
      echo "Isla Memory 已优雅停止。"
      exit 0
    fi
    sleep 0.3
  done
  echo "警告：等待 ${TIMEOUT_SECONDS} 秒后进程仍未退出，准备发送 SIGTERM。" >&2
fi

if pid_alive; then
  echo "正在向 PID ${TARGET_PID} 发送 SIGTERM..."
  kill -TERM "$TARGET_PID" 2>/dev/null || true
  DEADLINE=$(( $(date +%s) + 5 ))
  while [[ $(date +%s) -lt $DEADLINE ]]; do
    if ! pid_alive && ! check_health; then
      rm -f "$PID_FILE"
      echo "Isla Memory 已停止。"
      exit 0
    fi
    sleep 0.3
  done
fi

if pid_alive; then
  echo "正在强制停止 PID ${TARGET_PID}（SIGKILL）..." >&2
  kill -KILL "$TARGET_PID" 2>/dev/null || true
  sleep 0.5
fi

if pid_alive; then
  echo "停止失败：PID ${TARGET_PID} 仍未退出，请手动检查。" >&2
  exit 1
fi

rm -f "$PID_FILE"
echo "Isla Memory 已停止。"
exit 0
