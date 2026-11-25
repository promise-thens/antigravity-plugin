#!/usr/bin/env bash
# Dev Atlas MCP 服务端启动脚本：
# 内嵌 GitNexus 引擎依赖 @ladybugdb/core 与 tree-sitter 原生扩展，要求 Node >= 22。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

is_node_22_plus() {
  local bin="$1"
  local major
  major="$("$bin" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  [[ "$major" -ge 22 ]]
}

find_node() {
  if command -v node >/dev/null 2>&1; then
    local sys_node
    sys_node="$(command -v node)"
    if is_node_22_plus "$sys_node"; then
      echo "$sys_node"
      return 0
    fi
  fi

  # 兼容 nvm 默认路径（IDE 子进程通常不加载交互式 shell profile）
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    local candidate
    while IFS= read -r candidate; do
      if [[ -x "$candidate" ]] && is_node_22_plus "$candidate"; then
        echo "$candidate"
        return 0
      fi
    done < <(ls -1d "$HOME/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -rV || true)
  fi

  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$candidate" ]] && is_node_22_plus "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done

  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Dev Atlas 错误: 未找到 Node.js (>= 22) 可执行文件。" >&2
  exit 1
fi

exec "$NODE_BIN" "$PLUGIN_ROOT/dist/server.mjs" "$@"
