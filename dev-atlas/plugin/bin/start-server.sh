#!/usr/bin/env bash
# Dev Atlas MCP 服务端启动脚本：
# 内嵌 GitNexus 引擎依赖 @ladybugdb/core 与 tree-sitter 原生扩展，要求 Node >= 22。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# 校验候选可执行文件是否为 Node >= 22（非数字输出一律视为不满足）
is_node_22_plus() {
  local bin="$1"
  local major
  major="$("$bin" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  [[ "$major" =~ ^[0-9]+$ ]] && [[ "$major" -ge 22 ]]
}

# 按版本号倒序扫描通配路径，命中首个满足 Node >= 22 的可执行文件
pick_node_22_from_glob() {
  local pattern="$1"
  local candidate
  while IFS= read -r candidate; do
    if [[ -n "$candidate" && -x "$candidate" ]] && is_node_22_plus "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done < <(compgen -G "$pattern" 2>/dev/null | sort -rV || true)
  return 1
}

# 按路径列表依次校验，命中首个满足 Node >= 22 的二进制文件
pick_node_22_from_bin() {
  local candidate
  for candidate in "$@"; do
    if [[ -n "$candidate" && -x "$candidate" ]] && is_node_22_plus "$candidate"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# 跨平台多版本管理器探测 Node.js，优先命中 Node >= 22
find_node() {
  local sys_node=""
  if command -v node >/dev/null 2>&1; then
    sys_node="$(command -v node)"
    if is_node_22_plus "$sys_node"; then
      echo "$sys_node"
      return 0
    fi
  fi

  local home_dir="${HOME:-}"
  local xdg_data="${XDG_DATA_HOME:-}"
  local dir

  # 1. 兼容 nvm 默认与自定义路径（IDE 子进程通常不加载交互式 shell profile）
  local nvm_dirs=()
  [[ -n "${NVM_DIR:-}" ]] && nvm_dirs+=("$NVM_DIR")
  [[ -n "$home_dir" ]] && nvm_dirs+=("$home_dir/.nvm")
  for dir in ${nvm_dirs[@]+"${nvm_dirs[@]}"}; do
    if [[ -d "$dir/versions/node" ]] && pick_node_22_from_glob "$dir/versions/node/*/bin/node"; then
      return 0
    fi
  done

  # 2. 探测 fnm（覆盖 FNM_DIR、XDG_DATA_HOME、~/.local/share/fnm 与 macOS Application Support）
  local fnm_dirs=()
  [[ -n "${FNM_DIR:-}" ]] && fnm_dirs+=("$FNM_DIR")
  [[ -n "$xdg_data" ]] && fnm_dirs+=("$xdg_data/fnm")
  if [[ -n "$home_dir" ]]; then
    fnm_dirs+=("$home_dir/.local/share/fnm" "$home_dir/Library/Application Support/fnm")
  fi
  for dir in ${fnm_dirs[@]+"${fnm_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_22_from_bin "$dir/aliases/default/bin/node"; then
      return 0
    fi
    if [[ -d "$dir/node-versions" ]] && pick_node_22_from_glob "$dir/node-versions/*/installation/bin/node"; then
      return 0
    fi
  done

  # 3. 探测 volta 入口 shim 与内置 tools/image/node 安装目录
  local volta_dirs=()
  [[ -n "${VOLTA_HOME:-}" ]] && volta_dirs+=("$VOLTA_HOME")
  [[ -n "$home_dir" ]] && volta_dirs+=("$home_dir/.volta")
  for dir in ${volta_dirs[@]+"${volta_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_22_from_bin "$dir/bin/node"; then
      return 0
    fi
    if [[ -d "$dir/tools/image/node" ]] && pick_node_22_from_glob "$dir/tools/image/node/*/bin/node"; then
      return 0
    fi
  done

  # 4. 探测 mise shims 与 installs/node 版本目录
  local mise_dirs=()
  [[ -n "${MISE_DATA_DIR:-}" ]] && mise_dirs+=("$MISE_DATA_DIR")
  [[ -n "$xdg_data" ]] && mise_dirs+=("$xdg_data/mise")
  [[ -n "$home_dir" ]] && mise_dirs+=("$home_dir/.local/share/mise")
  for dir in ${mise_dirs[@]+"${mise_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_22_from_bin "$dir/shims/node"; then
      return 0
    fi
    if [[ -d "$dir/installs/node" ]] && pick_node_22_from_glob "$dir/installs/node/*/bin/node"; then
      return 0
    fi
  done

  # 5. 探测 asdf shims 与 installs/nodejs 版本目录
  local asdf_dirs=()
  [[ -n "${ASDF_DATA_DIR:-}" ]] && asdf_dirs+=("$ASDF_DATA_DIR")
  [[ -n "$home_dir" ]] && asdf_dirs+=("$home_dir/.asdf")
  for dir in ${asdf_dirs[@]+"${asdf_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_22_from_bin "$dir/shims/node"; then
      return 0
    fi
    if [[ -d "$dir/installs/nodejs" ]] && pick_node_22_from_glob "$dir/installs/nodejs/*/bin/node"; then
      return 0
    fi
  done

  # 6. 探测 Homebrew 与常见系统安装路径
  if pick_node_22_from_bin /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; then
    return 0
  fi

  if [[ -n "$sys_node" ]]; then
    echo "$sys_node"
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
