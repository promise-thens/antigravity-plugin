#!/usr/bin/env bash
# Lite Editor MCP 服务端启动包装脚本：在 GUI 子进程环境中兜底定位 Node.js 并启动 dist/server.mjs
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi

  # 兼容 nvm 默认安装路径（GUI 启动进程通常不会加载交互式 shell rc）
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    local latest_nvm
    latest_nvm="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "$latest_nvm" && -x "$latest_nvm" ]]; then
      echo "$latest_nvm"
      return 0
    fi
  fi

  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done

  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Lite Editor 错误: 未在系统 PATH、nvm 或 Homebrew 中找到 node 可执行文件。" >&2
  exit 1
fi

exec "$NODE_BIN" "$PLUGIN_ROOT/dist/server.mjs" "$@"
