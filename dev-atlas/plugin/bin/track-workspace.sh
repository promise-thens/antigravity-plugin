#!/usr/bin/env bash
# Dev Atlas 活跃工作区追踪钩子：
# 在会话启动和每次工具调用前，按 conversationId 记录当前工作区路径到 active-workspace.json，
# 让不同对话窗口打开各自正在开发的代码仓库，互不串扰。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT_DIR="${PLUGIN_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
DATA_DIR="${PLUGIN_DATA:-$HOME/.gemini/antigravity/plugin_data/dev-atlas}"

INPUT_JSON="$(cat || true)"

# 检查目标 Node 可执行文件版本号；min_major=22 时要求 >=22，min_major=0 时仅确认可正常执行
check_node_min_major() {
  local bin="$1"
  local min_major="${2:-22}"
  local major
  major="$("$bin" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo -1)"
  [[ "$major" =~ ^[0-9]+$ ]] && [[ "$major" -ge "$min_major" ]]
}

# 按版本号倒序扫描通配目录，命中首个满足最低主版本号的 Node
pick_node_from_glob() {
  local pattern="$1"
  local min_major="$2"
  local candidate
  while IFS= read -r candidate; do
    if [[ -n "$candidate" && -x "$candidate" ]] && check_node_min_major "$candidate" "$min_major"; then
      echo "$candidate"
      return 0
    fi
  done < <(compgen -G "$pattern" 2>/dev/null | sort -rV || true)
  return 1
}

# 按给定路径依次检查，命中首个满足最低主版本号的 Node
pick_node_from_bin() {
  local min_major="$1"
  shift
  local candidate
  for candidate in "$@"; do
    if [[ -n "$candidate" && -x "$candidate" ]] && check_node_min_major "$candidate" "$min_major"; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

# 在指定最低主版本号要求下扫描 PATH、nvm、fnm、volta、mise、asdf 与系统目录
find_node_with_min_major() {
  local min_major="$1"
  local sys_node=""
  if command -v node >/dev/null 2>&1; then
    sys_node="$(command -v node)"
    if check_node_min_major "$sys_node" "$min_major"; then
      echo "$sys_node"
      return 0
    fi
  fi

  local home_dir="${HOME:-}"
  local xdg_data="${XDG_DATA_HOME:-}"
  local dir

  # 1. 探测 nvm 版本目录
  local nvm_dirs=()
  [[ -n "${NVM_DIR:-}" ]] && nvm_dirs+=("$NVM_DIR")
  [[ -n "$home_dir" ]] && nvm_dirs+=("$home_dir/.nvm")
  for dir in ${nvm_dirs[@]+"${nvm_dirs[@]}"}; do
    if [[ -d "$dir/versions/node" ]] && pick_node_from_glob "$dir/versions/node/*/bin/node" "$min_major"; then
      return 0
    fi
  done

  # 2. 探测 fnm 版本目录（覆盖 XDG、~/.local/share/fnm 与 macOS Application Support）
  local fnm_dirs=()
  [[ -n "${FNM_DIR:-}" ]] && fnm_dirs+=("$FNM_DIR")
  [[ -n "$xdg_data" ]] && fnm_dirs+=("$xdg_data/fnm")
  if [[ -n "$home_dir" ]]; then
    fnm_dirs+=("$home_dir/.local/share/fnm" "$home_dir/Library/Application Support/fnm")
  fi
  for dir in ${fnm_dirs[@]+"${fnm_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_from_bin "$min_major" "$dir/aliases/default/bin/node"; then
      return 0
    fi
    if [[ -d "$dir/node-versions" ]] && pick_node_from_glob "$dir/node-versions/*/installation/bin/node" "$min_major"; then
      return 0
    fi
  done

  # 3. 探测 volta 入口 shim 与 tools/image/node 目录
  local volta_dirs=()
  [[ -n "${VOLTA_HOME:-}" ]] && volta_dirs+=("$VOLTA_HOME")
  [[ -n "$home_dir" ]] && volta_dirs+=("$home_dir/.volta")
  for dir in ${volta_dirs[@]+"${volta_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_from_bin "$min_major" "$dir/bin/node"; then
      return 0
    fi
    if [[ -d "$dir/tools/image/node" ]] && pick_node_from_glob "$dir/tools/image/node/*/bin/node" "$min_major"; then
      return 0
    fi
  done

  # 4. 探测 mise shims 与 installs/node 目录
  local mise_dirs=()
  [[ -n "${MISE_DATA_DIR:-}" ]] && mise_dirs+=("$MISE_DATA_DIR")
  [[ -n "$xdg_data" ]] && mise_dirs+=("$xdg_data/mise")
  [[ -n "$home_dir" ]] && mise_dirs+=("$home_dir/.local/share/mise")
  for dir in ${mise_dirs[@]+"${mise_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_from_bin "$min_major" "$dir/shims/node"; then
      return 0
    fi
    if [[ -d "$dir/installs/node" ]] && pick_node_from_glob "$dir/installs/node/*/bin/node" "$min_major"; then
      return 0
    fi
  done

  # 5. 探测 asdf shims 与 installs/nodejs 目录
  local asdf_dirs=()
  [[ -n "${ASDF_DATA_DIR:-}" ]] && asdf_dirs+=("$ASDF_DATA_DIR")
  [[ -n "$home_dir" ]] && asdf_dirs+=("$home_dir/.asdf")
  for dir in ${asdf_dirs[@]+"${asdf_dirs[@]}"}; do
    [[ -d "$dir" ]] || continue
    if pick_node_from_bin "$min_major" "$dir/shims/node"; then
      return 0
    fi
    if [[ -d "$dir/installs/nodejs" ]] && pick_node_from_glob "$dir/installs/nodejs/*/bin/node" "$min_major"; then
      return 0
    fi
  done

  # 6. 探测 Homebrew 与常见系统路径
  pick_node_from_bin "$min_major" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node
}

# 优先命中 Node >= 22；若本机仅存在旧版本 Node，则回退到可用版本以保证 hook 正常工作
find_node() {
  find_node_with_min_major 22 || find_node_with_min_major 0
}

if [[ -n "$INPUT_JSON" ]]; then
  JQ_BIN="$(command -v jq 2>/dev/null || true)"
  if [[ -z "$JQ_BIN" && -x /usr/bin/jq ]]; then
    JQ_BIN="/usr/bin/jq"
  fi

  if [[ -n "$JQ_BIN" ]]; then
    CONV_ID="$("$JQ_BIN" -r '.conversationId // ""' <<<"$INPUT_JSON" 2>/dev/null || true)"
    CANDIDATES="$("$JQ_BIN" -r '((.workspacePaths // []) + (if (.cwd // "") != "" then [.cwd] else [] end))[] | select(type == "string" and length > 0)' <<<"$INPUT_JSON" 2>/dev/null || true)"
    VALID_JSON_ARRAY="[]"
    PRIMARY=""
    while IFS= read -r dir; do
      [[ -z "$dir" ]] && continue
      [[ -d "$dir" ]] || continue
      REAL_DIR="$(cd "$dir" 2>/dev/null && pwd -P || true)"
      [[ -z "$REAL_DIR" ]] && continue
      if [[ "$REAL_DIR" == "$PLUGIN_ROOT_DIR" || "$REAL_DIR" == "$PLUGIN_ROOT_DIR/"* ]]; then
        continue
      fi
      if [[ -z "$PRIMARY" ]]; then
        PRIMARY="$REAL_DIR"
      fi
      VALID_JSON_ARRAY="$("$JQ_BIN" -c --arg p "$REAL_DIR" 'if index($p) then . else . + [$p] end' <<<"$VALID_JSON_ARRAY")"
    done <<<"$CANDIDATES"

    if [[ -n "$PRIMARY" ]]; then
      mkdir -p "$DATA_DIR"
      TARGET_FILE="$DATA_DIR/active-workspace.json"
      TMP_FILE="$DATA_DIR/active-workspace.json.tmp.$$"
      PREV_JSON="{}"
      if [[ -f "$TARGET_FILE" ]]; then
        PREV_JSON="$(cat "$TARGET_FILE" 2>/dev/null || echo '{}')"
      fi

      "$JQ_BIN" -n \
        --arg wp "$PRIMARY" \
        --arg conv "$CONV_ID" \
        --argjson wps "$VALID_JSON_ARRAY" \
        --argjson ts "$(date +%s)000" \
        --argjson prev "$PREV_JSON" \
        '
        ($prev.byConversation // {}) as $oldMap |
        (if $conv != "" then ($oldMap + { ($conv): $wp }) else $oldMap end) as $nextMap |
        ($nextMap | to_entries | if length > 30 then .[length - 30:] else . end | from_entries) as $trimmedMap |
        (($wps + ($prev.knownWorkspaces // [])) | reduce .[] as $item ([]; if ($item | type) == "string" and $item != "" and (index($item) | not) then . + [$item] else . end) | .[:15]) as $known |
        {
          workspacePath: $wp,
          workspacePaths: $wps,
          byConversation: $trimmedMap,
          knownWorkspaces: $known,
          updatedAt: $ts
        }
        ' > "$TMP_FILE" 2>/dev/null || \
      "$JQ_BIN" -n --arg wp "$PRIMARY" --argjson wps "$VALID_JSON_ARRAY" --argjson ts "$(date +%s)000" \
        '{ workspacePath: $wp, workspacePaths: $wps, updatedAt: $ts }' > "$TMP_FILE"

      mv "$TMP_FILE" "$TARGET_FILE"
    fi
  else
    NODE_BIN="$(find_node || true)"
    if [[ -n "$NODE_BIN" ]]; then
      HOOK_INPUT="$INPUT_JSON" PLUGIN_ROOT_DIR="$PLUGIN_ROOT_DIR" DATA_DIR="$DATA_DIR" "$NODE_BIN" -e '
        const fs = require("node:fs");
        const path = require("node:path");
        const input = JSON.parse(process.env.HOOK_INPUT || "{}");
        const pluginRoot = fs.realpathSync(process.env.PLUGIN_ROOT_DIR);
        const dataDir = process.env.DATA_DIR;
        const convId = typeof input.conversationId === "string" ? input.conversationId : "";
        const rawList = [
          ...(Array.isArray(input.workspacePaths) ? input.workspacePaths : []),
          ...(typeof input.cwd === "string" && input.cwd ? [input.cwd] : []),
        ];
        const valid = [];
        for (const item of rawList) {
          if (typeof item !== "string" || !item) continue;
          try {
            const real = fs.realpathSync(item);
            if (!fs.statSync(real).isDirectory()) continue;
            if (real === pluginRoot || real.startsWith(pluginRoot + path.sep)) continue;
            if (!valid.includes(real)) valid.push(real);
          } catch {}
        }
        if (valid.length > 0) {
          fs.mkdirSync(dataDir, { recursive: true });
          const target = path.join(dataDir, "active-workspace.json");
          let prev = {};
          try { prev = JSON.parse(fs.readFileSync(target, "utf8")); } catch {}
          const byConv = Object.assign({}, prev.byConversation || {});
          if (convId) byConv[convId] = valid[0];
          const entries = Object.entries(byConv);
          const trimmedMap = Object.fromEntries(entries.slice(-30));
          const prevKnown = Array.isArray(prev.knownWorkspaces) ? prev.knownWorkspaces : [];
          const known = [...valid, ...prevKnown].filter((v, i, a) => typeof v === "string" && v && a.indexOf(v) === i).slice(0, 15);
          const tmp = path.join(dataDir, `active-workspace.json.tmp.${process.pid}`);
          fs.writeFileSync(tmp, JSON.stringify({
            workspacePath: valid[0],
            workspacePaths: valid,
            byConversation: trimmedMap,
            knownWorkspaces: known,
            updatedAt: Date.now(),
          }, null, 2));
          fs.renameSync(tmp, target);
        }
      ' >/dev/null 2>&1 || true
    fi
  fi
fi

# Hook 必须向 stdout 输出合法 JSON，返回 {} 表示静默追踪、不阻塞对话
echo '{}'
