#!/usr/bin/env bash
# Lite Editor 活跃工作区追踪钩子：
# 在 Antigravity 会话开始/每次调用前，按 conversationId 与最新状态记录 workspacePaths
# 到 ${PLUGIN_DATA}/active-workspace.json，让不同项目的对话打开各自对应的目录。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT_DIR="${PLUGIN_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
DATA_DIR="${PLUGIN_DATA:-$HOME/.gemini/antigravity/plugin_data/lite-editor}"

INPUT_JSON="$(cat || true)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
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

# Hook 必须向 stdout 输出有效 JSON，返回 {} 表示静默追踪、不干预对话
echo '{}'
