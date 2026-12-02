# Dev Atlas 后续迭代开发顺序与实施方案

> 基线版本：**Dev Atlas v1.5.6**  
> 文档范围：聚焦 **标脏去噪与 Git 影响面（方向 2）**、**画布与编辑器体验升级（方向 3）**、**多技术栈与 AI 工具省 Token（方向 4）**、**工程暗坑止血与架构减负（方向 5）** 的分阶段开发排期与落地方案。  
> 排期原则：先用低风险、高收益的「止血 + 提效」微创打底，再做「视口抽象 + 交互升级」，最后拆解单体巨文件并推进「Git 影响面雷达 + 多技术栈扩展」。

---

## 一、核心设计约束与原则

后续所有迭代必须严格遵守以下底层约束，避免破坏现有跨宿主与零污染优势：

1. **严苛 CSP 与单文件构建约束**
   - 前端通过 [vite.config.ts](../vite.config.ts) 使用 `vite-plugin-singlefile` 打包为单文件 `dist/app.html`，运行于 Antigravity / Codex 的受限 Webview（`default-src 'none'` 严苛 CSP，当前产物约 `1.9 MB`）。
   - 严禁引入外部 CDN 脚本/字体/样式；任何新增前端依赖需控制包体积，优先复用现有 CodeMirror 6、SVG 画布与轻量词法模块。
2. **单仓与多文件夹组合项目双兼容**
   - 所有服务端检索、Git 检测、路由配对、工作区锚点与流定位功能必须同时兼容单仓库路径与 `group:<id>` 组合项目（保留 `<alias>/` 虚拟路径前缀与多成员独立 `.gitnexus` 索引）。
3. **跨宿主共享存储与零污染**
   - 索引保持 `--index-only`，业务资产（功能路线、业务路线、项目概览、组合工作区）继续保存在 `~/.dev-atlas/`，通过 `withFileLock` + `writeJsonAtomic` 保证 Antigravity / Codex / Claude 并发写安全，不向业务仓库写入多余配置文件。
4. **简洁优先与最小变更**
   - 拒绝过度封装与假想扩展；仅在出现真实重复逻辑（如三个画布视口底座）或文件过大影响可维护性（3,000~5,300 行单体）时做结构性整理。

---

## 二、迭代阶段全景总览

| 阶段 | 建议版本 | 核心主题 | 包含事项 | 核心收益 | 风险等级 | 开发依赖关系 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | **v1.5.7** | 轻改见效 + 暗坑止血 | `P1-1` 全文搜索提速<br>`P1-2` AI 单条精读工具<br>`P1-3` 业务路线节点查找器<br>`P1-4` 跨平台兼容与打包清理<br>`P1-5` 单文件前端瘦身 | 立竿见影提速、省 AI 上下文 Token、补齐跨平台、压低 `app.html` 体积 | **低** | 互相独立，可顺序或并行快速交付 |
| **Phase 2** | **v1.6.0** | 画布与编辑器爽感升级 | `P2-1` 公共 `CanvasViewport`<br>`P2-2` 三画布导出高清 SVG/PNG<br>`P2-3` AI 梳理实时生长热刷新<br>`P2-4` 编辑器多标签页<br>`P2-5` Markdown 高亮与 Mermaid 预览 | 面板日常阅读/编辑/导出体验跃迁，AI 梳理过程可视化 | **中** | `P2-2` 与 `P2-3` 强烈依赖 `P2-1` 先统一画布视口与状态保持能力 |
| **Phase 3** | **v1.7.0** | 核心大招 + 多栈扩充 + 减负 | `P3-1` 超大单体文件微创拆解<br>`P3-2` 标脏去噪与哈希缓存<br>`P3-3` Git 改动影响面雷达<br>`P3-4` 多技术栈路由扩展 + 元数据嗅探 | 解决大文件误黄标噪音，升级为 PR 级影响面防漏测利器，走出 Spring/Express | **中高** | 强烈建议先完成 `P3-1` 拆分，再低摩擦落地 `P3-2` / `P3-3` / `P3-4` |

---

## 三、Phase 1：轻改见效 + 暗坑止血（建议 v1.5.7）

> 本阶段目标：在不触动核心画布架构和存储结构的前提下，**100% 解决已发现的明显性能/兼容暗坑**，并给 AI 补上最缺的“精准点读”工具。

### - [x] `P1-1` 全文搜索性能修复与 `rg` 优先加速
- **现状痛点**：[fs-service.ts](../src/server/fs-service.ts) 中的 `searchFiles` 在 `mode === 'content'` 时直接调用了 `readFileSafe`，导致对每一个被扫到的文本文件额外执行 `sha256Hex(buf)` 哈希计算（全仓检索几十 MB 文件时存在大量无效 CPU 消耗）。
- **涉及文件**：
  - [fs-service.ts](../src/server/fs-service.ts)
- **核心实现方案**：
  1. **优先调用本机 `rg`（ripgrep）**：使用 `execFile('rg', ['--json', '--line-number', '--ignore-case', '--fixed-strings', ...])`（限制单文件 2MB、结果上限 200 条、超时 5s），兼顾 `.gitignore` 与常见忽略目录规则；`showIgnored === true` 时对应追加 `--no-ignore --hidden`（仍排除 `.git` 等或保持现有 `showIgnored` 语义一致）。
  2. **轻量 Node 回退路径**：当系统未安装 `rg` 或执行失败时，在 `searchFiles` 中拆出轻量文本读取（只做 `stat` 大小检查、`looksLikeBinary` 前 8 KiB 检测与 UTF-8 解码，**跳过 SHA-256 计算**），同时保留 `byteBudget = 64 MiB` 与 5 秒超时保护；同步确保 `group:<id>` 组合项目每个成员独立走同一提速逻辑并拼接 `<alias>/` 前缀。
- **验收标准**：
  - `searchFiles` 内容搜索路径不再触发 `sha256Hex`；
  - 有 `rg` 与强制走 Node fallback 两种路径下，单仓与 `group:<id>` 全文搜索命中结果、行号与截断逻辑一致；
  - 耗时较现状显著下降，无符号链接逃逸风险。

### - [x] `P1-2` 新增 AI 单条精读 MCP 工具（`atlas_get_business_flow` / `atlas_get_business_journey`）
- **现状痛点**：目前 AI 查明细只能靠 `atlas_list_business_flows(query=...)` / `atlas_list_business_journeys(query=...)` 做模糊搜索，遇到同名模块（如多个“订单”）会一次拉回多条完整步骤 JSON，浪费上下文 Token。
- **涉及文件**：
  - [protocol.ts](../src/shared/protocol.ts)
  - [flow-store.ts](../src/server/flow-store.ts)
  - [index.ts](../src/server/index.ts)
  - [business-flow-analyst/SKILL.md](../plugin/skills/business-flow-analyst/SKILL.md)
  - [dev-atlas-code-lookup/SKILL.md](../plugin/skills/dev-atlas-code-lookup/SKILL.md)
- **核心实现方案**：
  1. 在 `FlowStore` 补充批量按 ID 精读能力（`getFlow` 已有单条实现，可扩展支持 `flowIds: string[]` 一次精准读取 1~5 条并带实时 `stale` / `changedFiles` / `changedStepIds` 检测；`getJourney` 同理扩展支持 `journeyIds`）。
  2. 在 `src/server/index.ts` 注册两个模型可见的只读工具：
     - `atlas_get_business_flow`：支持 `flowId` 或 `flowIds`（上限如 5 条），返回完整 `steps`、`edges`、`codeRefs` 与标脏信息；
     - `atlas_get_business_journey`：支持 `journeyId` 或 `journeyIds`，可选返回关联功能卡片摘要，减少二次往返。
  3. 更新两个内置 Skill 文档，规范 AI 使用 **「先 `compact=true` 列摘要拿 `id` → 再 `atlas_get_*` 精准读明细」** 的两段式检索模式。
- **验收标准**：
  - 模型仅通过 `id` 即可精准读取指定功能/业务路线明细，不返回无关条目；
  - 在 `scripts/verify-mcp.mjs` 中新增单条/批量读取及不存在 ID 的容错测试用例并通过。

### - [x] `P1-3` 业务路线复用节点查找器（快速定位并居中）
- **现状痛点**：功能路线（`feature`）已有好用的本地节点搜索定位框（[business-node-finder.ts](../src/web/business-node-finder.ts)），但业务路线（`business`）在主流程节点增多后，只能靠肉眼拖动泳道/流程图寻找环节。
- **涉及文件**：
  - [business-node-finder.ts](../src/web/business-node-finder.ts)
  - [journey-controller.ts](../src/web/journey-controller.ts)
  - [swimlane-canvas.ts](../src/web/swimlane-canvas.ts)
  - [app.html](../src/web/app.html)
  - [styles.css](../src/web/styles.css)
- **核心实现方案**：
  1. 将 `BusinessNodeFinder` 泛化为通用可配置查找组件（接收抽象条目列表 `{ id, title, context, searchText? }`、DOM 节点前缀和选中回调），保持键盘 `↑/↓`、`Enter`、`Esc` 与分页能力不变。
  2. 在 `view-journey` 画布区挂载同款搜索浮层，索引当前 `BusinessJourney` 的全部节点（支持匹配**节点标题、阶段 `stage`、状态变化 `stateChange`、关联功能卡片名称**）。
  3. 在 `SwimlaneCanvas` 暴露 `focusNode(nodeId)`，选中命中项后自动平移居中画布并同步高亮右侧详情面板。
- **验收标准**：
  - 业务路线支持输入关键词秒搜节点，回车/点击后画布平滑定位并选中该节点与右侧详情；
  - 不影响功能路线既有查找器任何交互。

### - [x] `P1-4` 跨平台兼容补齐与历史构建产物清理
- **现状痛点**：
  - [fs-service.ts](../src/server/fs-service.ts) 的 `revealFile` / `revealFileForGroup`（`/usr/bin/open`）与 `copyEntryPath` / `copyEntryPathForGroup`（`/usr/bin/pbcopy`）写死 `process.platform === 'darwin'`；
  - [start-server.sh](../plugin/bin/start-server.sh) 与 [track-workspace.sh](../plugin/bin/track-workspace.sh) 仅探测 `nvm` 与常规 `/usr/local` / `/opt/homebrew`，使用 `fnm`、`volta`、`mise`、`asdf` 的用户可能启动失败；
  - `dev-atlas/dist/` 中保留了多个旧版本 `dev-atlas-codex-*.zip`（如 `1.0.0` ~ `1.5.5`）。
- **涉及文件**：
  - [fs-service.ts](../src/server/fs-service.ts)
  - [start-server.sh](../plugin/bin/start-server.sh)
  - [track-workspace.sh](../plugin/bin/track-workspace.sh)
  - [package-codex.mjs](../scripts/package-codex.mjs)
- **核心实现方案**：
  1. **文件定位与剪贴板跨平台适配**：
     - `darwin`：保持 `/usr/bin/open -R` 与 `/usr/bin/pbcopy`；
     - `win32`：目录定位使用 `explorer.exe /select,<absPath>`，剪贴板使用 PowerShell `Set-Clipboard`（或 `clip` 传入 UTF-16LE 避免中文乱码）；
     - `linux`：目录定位优先 `xdg-open <parentDir>`，剪贴板按序探测 `wl-copy`、`xclip -selection clipboard`、`xsel --clipboard --input`，均缺失时给出清晰安装提示；
     - 同步调整前端右键菜单报错提示，不再写死“仅支持 macOS”。
  2. **Node 22+ 探测补全**：在 `start-server.sh`（及 `track-workspace.sh`）中补充 `fnm`（`$HOME/.local/share/fnm` / `$XDG_DATA_HOME/fnm`）、`volta`（`$HOME/.volta/bin`）、`mise`（`$HOME/.local/share/mise/shims` / `installs`）、`asdf`（`$HOME/.asdf/shims`）路径探测。
  3. **打包产物清理**：`package-codex.mjs` 打包新 zip 前清理 `dist/dev-atlas-codex-*.zip` 旧包（或保留最近 1 份），同时清理仓库现有历史遗留 zip。
- **验收标准**：
  - macOS / Windows / Linux 路径分支在单元测试中覆盖核心参数拼接；
  - `start-server.sh` 在 `nvm`、`fnm`、`volta`、`mise` 环境下均能优先命中 Node >= 22。

### - [x] `P1-5` 单文件前端体积瘦身（优化 `dist/app.html` 首屏加载）
- **现状痛点**：当前 `dev-atlas/dist/app.html` 体积已达 **1.9 MB**，主要原因是 [editor.ts](../src/web/editor.ts) 在首屏一次性静态导入并打包了 30+ 个 CodeMirror 语言模式（含 Perl、R、Scala、CMake、Objective-C、Stylus、Lua、PowerShell、Protobuf 等低频语言）。
- **涉及文件**：
  - [editor.ts](../src/web/editor.ts)
  - [package.json](../package.json)（确认无多余依赖残留）
- **核心实现方案**：
  1. 梳理 `src/web/editor.ts` 的 `resolveLanguage()`：保留研发最高频语言包（JS/TS/JSX/TSX、Vue、HTML、CSS/Less/Sass、JSON、Markdown、Java、Python、Go、Rust、SQL、YAML、XML、C/C++、PHP、Shell、Docker、Diff、Properties/TOML 等约 15~18 种）；
  2. 移除极冷门 legacy mode 或合并为纯文本基础高亮（保留 `highlight.ts` 或基础编辑体验），实测压降打包体积。
- **验收标准**：
  - `pnpm run build` 后 `dist/app.html` 体积较 `1.9 MB` 明显下降（目标压至 `~1.2–1.4 MB` 或更低）；
  - 主流前后端语言打开高亮、代码编辑、保存功能回归正常。

---

## 四、Phase 2：画布与编辑器爽感升级（建议 v1.6.0）

> 本阶段顺序设计关键：**先在 `P2-1` 把三大 SVG 画布重复的视口拖拽/缩放/适应底座抽出来**，再统一给三大画布赋能导出高清图（`P2-2`）和无跳动热刷新（`P2-3`），避免同一套逻辑在三个文件写三遍。

### - [x] `P2-1` 抽取公共 SVG 视口控制器 `CanvasViewport`
- **现状痛点**：[mindmap-canvas.ts](../src/web/mindmap-canvas.ts)、[swimlane-canvas.ts](../src/web/swimlane-canvas.ts)、[graph-canvas.ts](../src/web/graph-canvas.ts) 各自重复实现了几乎相同的 `scale / tx / ty / worldW / worldH` 状态、鼠标拖拽平移、`wheel` 以光标为中心缩放、`ResizeObserver` 自动适应与 `fitToView` 逻辑（各约 120 行）。
- **涉及文件**：
  - 新增 `src/web/canvas-viewport.ts`
  - [mindmap-canvas.ts](../src/web/mindmap-canvas.ts)
  - [swimlane-canvas.ts](../src/web/swimlane-canvas.ts)
  - [graph-canvas.ts](../src/web/graph-canvas.ts)
- **核心实现方案**：
  1. 抽取轻量组合类 `CanvasViewport(host, svg, viewportGroup, options)`，统一接管平移、缩放、`fit(padding)`、`zoomBy(factor)`、`focusRect(box)`（供节点查找器居中调用）、以及 `getSnapshot() / restoreSnapshot()`（供热刷新保持视口位置不乱跳）。
  2. 提供统一回调钩子，让各画布只关心自己的节点/连线布局与绘制。
- **验收标准**：
  - 三大画布的缩放、拖拽、居中、快捷键与 `ResizeObserver` 行为完全一致且无回归；
  - 消除 300+ 行重复代码。

### - [x] `P2-2` 三大画布一键导出高清 SVG / PNG（兼容严苛 CSP）
- **现状痛点**：业务手册目前只能导出 Markdown + Mermaid 纯文本，缺少直接可用的高清矢量图/位图发文档或汇报。且三画布大量依赖 CSS 变量（`var(--bg-card)` 等），直接复制 SVG 节点到外部打开会丢失颜色。
- **涉及文件**：
  - 新增 `src/web/svg-export.ts`
  - [mindmap-canvas.ts](../src/web/mindmap-canvas.ts)、[swimlane-canvas.ts](../src/web/swimlane-canvas.ts)、[graph-canvas.ts](../src/web/graph-canvas.ts)
  - [app.html](../src/web/app.html)、[atlas-controller.ts](../src/web/atlas-controller.ts)、[journey-controller.ts](../src/web/journey-controller.ts)
  - [index.ts](../src/server/index.ts)、[fs-service.ts](../src/server/fs-service.ts)（可选本地落盘导出）
- **核心实现方案**：
  1. **独立自包含 SVG 序列化（`serializeStandaloneSvg`）**：
     - 深度克隆目标画布 `<svg>`，重置 `<g viewport>` 的缩放平移为 `1:1`，根据所有绘制元素实际包围盒计算紧致 `viewBox`（四周加 `24px` 留白并铺底色矩形）；
     - 通过 `getComputedStyle(document.documentElement)` 读取当前浅/深色主题下画布使用的全部 `--*` CSS 变量并内联到 `<defs><style>:root{...}</style></defs>`，同时内联核心 SVG 样式规则，确保在浏览器、Figma、Notion、飞书中打开 100% 还原配色。
  2. **双出口稳妥落盘（绕开沙箱下载限制）**：
     - 导出弹窗或工具栏提供「复制 SVG」「保存 `.svg` 到本地」「导出 2x PNG」；
     - 为规避宿主沙箱拦截 `<a download>` 或 `clipboard.write(image/png)`，新增受限 `app_save_exported_asset` 工具（允许用户选择或默认保存到桌面/下载/指定路径并安全校验），PNG 导出利用离屏 `<canvas>` 2x 绘制（如受 `img-src` CSP 限制则优雅降级仅提示 SVG 保存，绝不报错崩端）。
- **验收标准**：
  - 在浅色与深色模式下分别导出的 `.svg` 在系统预览/浏览器打开均颜色准确、文字清晰、无裁切；
  - 沙箱环境下导出按钮不报错且至少一种路径（SVG 文件落盘/复制）稳定可用。

### - [x] `P2-3` AI 梳理期间画布“实时生长”热刷新
- **现状痛点**：用户点击「✨ AI 梳理功能 / 断点续挖 / AI 串联业务路线」后，AI 在后台分批调用 `atlas_save_business_outlines` / `atlas_save_business_flows` / `atlas_save_business_journeys` 写盘，前端面板在梳理过程中无法自动感知变化，必须手动刷新或切 Tab。
- **涉及文件**：
  - [flow-store.ts](../src/server/flow-store.ts)
  - [index.ts](../src/server/index.ts)
  - [atlas-controller.ts](../src/web/atlas-controller.ts)
  - [journey-controller.ts](../src/web/journey-controller.ts)
- **核心实现方案**：
  1. 服务端 `FlowStore` 新增极轻量 `getRevision(repoPath)`，仅 `stat` 目标 `.json` 文件的 `mtimeMs` 与 `size`，或读取轻缓存里的 `updatedAt` 与统计计数，**严禁重算业务源码 SHA-256**（单次耗时控制在 `< 1ms`）。
  2. 注册 `app_get_atlas_revision`（`visibility: ["app"]`）。
  3. 前端在「功能路线」或「业务路线」页签处于激活可见状态（且 `document.visibilityState === 'visible'`，尤其在用户触发 AI 梳理后的活跃窗口期）时，以 3~5 秒节流静默轮询 `app_get_atlas_revision`：
     - 若 revision 未变，零额外请求；
     - 若变化，后台静默拉取最新列表并更新进度条与画布，利用 `P2-1` 的 `CanvasViewport.getSnapshot() / restoreSnapshot()` **锁住当前缩放位置、展开节点与选中节点**（不触发 `fitToView` 跳变）。
- **验收标准**：
  - AI 逐模块写入过程中，面板进度条与功能导图/业务路线实时递增亮起，且用户正在拖拽或查看某节点时视口不跳动；
  - 页面隐藏或未切换至对应页签时停止轮询，不占用空闲请求槽位（严格遵守 `AppBridge` `MAX_IN_FLIGHT = 3` 限制）。

### - [x] `P2-4` 编辑器多标签页（轻量 LRU Tab 栏）
- **现状痛点**：[main.ts](../src/web/main.ts) 当前仅维护单一 `currentFile: OpenFileState | null`，对照阅读前后端两个文件或反复比对接口与页面时只能靠前进/后退来回切换；若文件有未保存改动还会频繁弹窗打断。
- **涉及文件**：
  - [app.html](../src/web/app.html)
  - [main.ts](../src/web/main.ts)
  - [editor.ts](../src/web/editor.ts)
  - [styles.css](../src/web/styles.css)
- **核心实现方案**：
  1. 在 `editor-toolbar` 上方（或整合于导航栏）增加简洁的水平可滚动 Tab 栏，限制最多同时保持 8~10 个打开文件（超出按 LRU 自动回收未修改标签）。
  2. 每个 Tab 缓存 `{ relPath, absPath, savedContent, draftContent, hash, mtimeMs, dirty, cursorPos, scrollTop }`：切换 Tab 时秒切内容、恢复光标与滚动位置，并仅在切回该 Tab 或窗口获焦时对当前文件做一次 `app_stat_file` 冲突校验。
  3. 支持：点 `×` / 鼠标中键关闭 Tab（仅在 `dirty === true` 时触发未保存确认弹窗）、右键菜单「关闭其他 / 关闭已保存」。
- **验收标准**：
  - 同时打开多个前后端文件来回切换时保留各自编辑草稿、光标位置与脏状态红点；
  - 保存、外部冲突对比、Markdown 双栏预览与 `⌘S / ⌘L` 快捷键均作用于当前激活 Tab 且无状态串扰。

### - [x] `P2-5` Markdown 预览增强（代码块高亮 + Mermaid 渲染）
- **现状痛点**：Dev Atlas 导出手册主打 Markdown + Mermaid，但 [markdown.ts](../src/web/markdown.ts) 目前只做基础 GFM 渲染，预览区代码块无配色，导出手册里的 Mermaid 流程图在自己内置预览里无法成图。
- **涉及文件**：
  - [markdown.ts](../src/web/markdown.ts)
  - [highlight.ts](../src/web/highlight.ts)
  - [styles.css](../src/web/styles.css)
- **核心实现方案**：
  1. **代码块高亮（零新依赖）**：在 `renderMarkdownPreview` 清洗 DOM 后，遍历 `pre > code` 节点，优先复用 `src/web/highlight.ts` 的纯 DOM 词法切分（或在需要精确多语言高亮时结合已打包的 `@lezer/highlight`），跳过超长代码块以保证渲染流畅。
  2. **Mermaid 预览（提供二选一，待拍板）**：
     - **方案 A（推荐：零体积增长）**：为导出手册和常规文档最常用的 `flowchart / graph`（`LR`/`TD`）及简易 `subgraph` 编写一个 ~200 行轻量解析器，直接复用现有 `GraphCanvas` / `SwimlaneCanvas` 的 SVG 样式与布局内核在预览区内嵌静态矢量流程图（风格与主画布完全统一，体积几乎 `+0 KB`）；暂不支持的冷门图（如甘特图/类图）平滑回退到带标签的高亮源码块。
     - **方案 B（全语法覆盖）**：引入完整 `mermaid` 库并在严格安全配置（`securityLevel: 'strict'`）下离线渲染全部图型，但单文件 `dist/app.html` 体积会增加约 `~2 MB`（需重点评估加载速度）。
- **验收标准**：
  - Markdown 预览中的代码块具备明暗主题自适应着色且无 XSS 风险（继续遵循 `safeSetHTML` 清洗管线）；
  - 导出的业务/功能手册粘贴到项目 `.md` 中并在双栏预览中可直接看到清晰的流程图效果。

---

## 五、Phase 3：核心大招 + 多技术栈扩展 + 架构减负（建议 v1.7.0）

> 本阶段顺序设计关键：**先在 `P3-1` 给已经达到 3,000~5,300 行的四大核心文件做一次“微创拆分”**，把前端视图控制器与后端 MCP 工具路由理清边界；之后再往里落 `P3-2` / `P3-3` / `P3-4` 重磅能力，开发效率与稳定性会高出很多。

### - [x] `P3-1` 超大单体文件微创拆解（架构减负）
- **现状痛点**：当前四个文件体量过大——`src/web/atlas-controller.ts`（5,269 行）、`src/web/styles.css`（5,062 行）、`src/server/engine-service.ts`（4,112 行）、`src/server/index.ts`（3,007 行），继续叠加大型新功能容易产生隐式耦合与维护瓶颈。
- **核心拆分策略（只做纯物理拆分与边界整理，不推倒重写业务逻辑）**：
  1. **前端控制器拆分**（`atlas-controller.ts` → 4 个子模块）：
     - `src/web/code-view-controller.ts`：代码路线左侧树、图谱画布、步骤卡与右侧源码详情；
     - `src/web/feature-view-controller.ts`：功能路线思维导图、覆盖率进度条、步骤表单与 AI 梳理触发；
     - `src/web/projects-modal.ts`：项目管理弹窗、扫描日志、多文件夹组合弹窗；
     - `src/web/atlas-context-menu.ts`：通用节点右键 AI 研究菜单与提示词拼装。
  2. **样式拆分**（`styles.css` → 按领域拆文件并通过 CSS `@import` 在入口汇合，Vite singlefile 自动内联无额外请求）：
     - `styles/tokens.css`（明暗变量）、`styles/editor.css`、`styles/atlas.css`、`styles/modals.css`。
  3. **服务端 MCP 工具路由拆分**（`src/server/index.ts` → 按域拆出 Schema 定义与 handler 注册）：
     - `src/server/tools/editor-tools.ts`、`src/server/tools/code-tools.ts`、`src/server/tools/business-tools.ts`、`src/server/tools/workspace-tools.ts`；`index.ts` 仅保留 `McpServer` 装配与资源注册。
  4. **引擎服务按职责微拆**（按需从 `engine-service.ts` 拆出独立 `scan-manager.ts` 负责扫描作业队列与子进程管理）。
- **验收标准**：
  - 拆分属于纯粹重构，不改变任何既有工具名、输入输出协议与前端行为；
  - `pnpm run typecheck && pnpm run build && pnpm run verify` 100% 绿灯通过。

### - [x] `P3-2` 标脏去噪与哈希校验性能缓存
- **现状痛点**：
  1. `FlowStore.listFlows` / `listJourneys` 每次读取都会把所有锚定源码文件全量读盘重算一遍 SHA-256；
  2. 同一大文件（如 1,000 行 `OrderService.java`）中哪怕只改了 1 个方法注释或无关方法，所有锚定该文件的 20 条功能路线全部变黄，噪音大。
- **涉及文件**：
  - [protocol.ts](../src/shared/protocol.ts)
  - [flow-store.ts](../src/server/flow-store.ts)
  - 新增 `src/server/git-impact.ts`（或复用共享 Git Diff 解析工具）
- **核心实现方案**：
  1. **文件指纹短路缓存**：进程内（或存储辅助字段）缓存 `{ filePath, mtimeMs, size, hash }`，校验时先 `stat`；若 `mtimeMs` 与 `size` 均未变直接命中缓存哈希，大幅降低大仓库 IO。
  2. **块级局部指纹（`refHashes`）+ `git diff -U0` 区间去噪**：
     - 保存已深挖步骤时，为每个带 `line` 的 `codeRef` 提取其锚点行周围窗口（如 `[line - 10, line + 40]` 去除纯空白与单行注释后的标准化文本）的 16 位短哈希，存入步骤或流程的 `refHashes`；
     - 当文件整文件 SHA-256 发生变化时，先检查文件是否缺失或无法对齐行区间；若仍在且通过 `git diff -U0` 或局部指纹比对发现**改动完全未落入该步骤任何 `codeRef` 所在区间**，则只标注“同文件有其他变更（未波及本步骤）”，**不把整条功能路线标黄（`stale: false`）**；若涉及文件删除、行区间重合或无法判定时仍保守标黄兜底。
  3. 同步兼容 `group:<id>` 组合项目各成员独立目录的 Git Diff 检查。
- **验收标准**：
  - 在大文件中修改无关方法或纯注释后，未受波及的同文件功能路线不再误标黄；
  - 修改命中 `codeRef` 所在区间的方法体时，准确标黄并定位到对应 `changedStepIds`；
  - 连续刷新列表耗时显著降低。

### - [x] `P3-3` 「Git 改动影响面雷达」（PR 自检与防漏测利器）
- **现状痛点**：写完一个需求或修完一个 Bug 准备提 PR 时，开发者缺乏一张“本次改动到底波及了哪些业务功能、哪些端到端主流程节点、哪些接口与上游调用方”的立体全景雷达图。
- **涉及文件**：
  - 新增 `src/server/git-impact.ts`
  - [engine-service.ts](../src/server/engine-service.ts)、[flow-store.ts](../src/server/flow-store.ts)、[index.ts](../src/server/index.ts)
  - [app.html](../src/web/app.html)、[code-view-controller.ts](../src/web/atlas-controller.ts)（拆后归属代码视图模块）
- **核心实现方案**：
  1. **改动集提取（兼容单仓与 `group:<id>` 组合项目）**：
     - 支持对比模式：`工作区未提交改动（staged + unstaged + untracked）`、`最近一次提交（HEAD~1..HEAD）` 或 `对比主干分支（如 main/master...HEAD）`；
     - 解析 `git diff -U0` 产出改动文件列表与精准改动行区间 `[startLine, endLine]`。
  2. **三层双向影响面反查**：
     - **符号与调用链层**：对照文件内符号起止行号（`startLine..endLine`），定位直接被改动的符号，通过 GitNexus 查询其 **1~2 跳上游调用方（Callers）** 与 **受波及接口路由（Routes）**；
     - **功能路线层**：复用并升级 `findFlowsByCodeRefs`，关联受影响的功能路线卡片与具体步骤；
     - **业务主线层**：沿 `linkedFlowIds` 与直挂 `codeRefs` 向上冒泡，标出受影响的整体业务路线与核心业务环节。
  3. **一键 AI PR 自检联动**：支持在雷达清单内勾选/一键 **「附带影响面上下文给 AI 做 PR 评审与回归用例检查」**。
  4. **UI 入口布局（待拍板二选一）**：
     - 候选 1：在「代码路线」左侧分段加入第 4 个入口（`项目文件 / 接口路由 / 符号搜索 / Git 改动`）；
     - 候选 2：顶栏新增带改动计数角标的「影响面雷达」按钮，点击弹出独立抽屉/工作台视图。
- **验收标准**：
  - 改动业务代码后，雷达能在秒级列出“改动文件 → 受影响函数/接口 → 受影响功能卡片 → 受影响业务主线节点”，点击任意一项可直接跳源码或跳对应路线图；
  - 多文件夹组合项目下能聚合显示各子仓库的改动影响并去重汇总。

### - [x] `P3-4` 后端路由提取器多技术栈扩展 + 仓库元数据嗅探
- **现状痛点**：[fullstack-routes.ts](../src/server/fullstack-routes.ts) 目前具备完善的子项目探测、前缀剥离与三层跨端配对引擎，但后端路由与后台任务提取目前主要覆盖 Java Spring 与 Node Express，其他主流栈依赖 GitNexus 通用识别，缺少“Controller + 前缀 + 行号 + 后台任务”的高精度跨端配对。
- **涉及文件**：
  - [fullstack-routes.ts](../src/server/fullstack-routes.ts)
  - [engine-service.ts](../src/server/engine-service.ts)
  - [protocol.ts](../src/shared/protocol.ts)
- **核心实现方案**：
  1. **表驱动轻量路由适配器（按实际使用优先级逐步开放）**：
     - **NestJS**：识别 `@Controller('prefix')`、`@Get/@Post/@Put/@Delete/@Patch`、`@Cron/@EventPattern/@MessagePattern`；
     - **Next.js App Router / Nuxt Server Routes**：按文件系统约定路径直接映射（如 `app/api/**/route.{ts,js}` 导出 `GET/POST/...`、`server/api/**`）；
     - **Python FastAPI / Flask**：识别 `APIRouter(prefix=...)`、`include_router`、`@app.get/@router.post`、`@bp.route(..., methods=[...])` 与 Celery/APScheduler 后台任务；
     - **Go Gin / Echo / Fiber**：识别 `r.Group("/prefix")` 嵌套路由组与 `.GET/.POST/.PUT/.DELETE` 注册点及 `robfig/cron`。
     - 统一输出标准 `RouteSummary` 与 `BackgroundEntry`，无缝复用现有的 `pairFrontendAndBackendRoutes` 三层跨端配对逻辑！
  2. **高密度元数据清单嗅探（大幅降低 AI 梳理 Token）**：
     - 在 `atlas_project_overview` 返回结构中新增轻量索引清单 `metadataFiles`（仅列文件路径与类型分类，不主动全量读取内容）：
       - **接口契约**：`openapi.yaml` / `swagger.json` / `*.proto`
       - **数据模型与 SQL**：`prisma/schema.prisma`、`*Mapper.xml`、`*.sql`（DDL）
       - **前端菜单与路由**：`src/router/**`、`routes.ts`、`menu*.ts`
     - 更新 `business-flow-analyst` 指南，让 AI 在建骨架前直奔路由/菜单文件，在深挖公式与表字段时直奔对应 `Mapper.xml` / `schema.prisma` / DDL。
- **验收标准**：
  - 新增支持框架的测试夹具在隔离验证中能够提取出精确路径、HTTP 方法、处理器函数与行号，并成功与前端 API 封装完成跨端配对；
  - `atlas_project_overview` 准确列举关键元数据文件且不增加明显扫描耗时。

---

## 六、待确认决策项（请拍板 ✅）

在启动具体编码前，请确认以下 4 个产品与工程取舍：

- [x] **1. 启动顺序确认**
  - [x] **选项 A（推荐）**：严格按 **Phase 1 → Phase 2 → Phase 3** 顺序小步快跑，每阶段跑通构建与验证再推进下一阶段；
  - [ ] **选项 B**：跳过部分整理，优先挑某几个高感知功能先行（请批注具体项编号，如 `P1-1 + P2-2 + P3-3`）。

- [x] **2. 多技术栈扩展优先级（对应 `P3-4`）**
  - 请勾选你目前或近期实际项目会用到的栈（避免编写用不到的冗余适配器）：
  - [x] NestJS
  - [x] Next.js App Router / Nuxt Server
  - [x] Python（FastAPI / Flask）
  - [x] Go（Gin / Echo）
  - [ ] 其他（请补充：__________）

- [x] **3. Markdown 预览中的 Mermaid 支持策略（对应 `P2-5`）**
  - [x] **方案 A（推荐 · 零体积膨胀）**：轻量解析常规 `flowchart / graph` 并复用 Dev Atlas 自有 SVG 画布渲染，复杂冷门图回退源码高亮，保持面板秒开；
  - [ ] **方案 B（全语法覆盖）**：打包引入完整版 `mermaid` 支持时序/甘特/ER/类图等全部图型，接受 `dist/app.html` 体积增加约 `~2 MB`。

- [x] **4. 「Git 改动影响面雷达」UI 入口位置（对应 `P3-3`）**
  - [x] **入口 A（推荐）**：放入「代码路线」左侧分段栏第 4 项（`项目文件 | 接口路由 | 符号搜索 | Git 改动`），直接复用现有画布与右侧详情联动；
  - [ ] **入口 B**：顶栏新增带未提交改动计数角标的「影响面雷达」按钮，点击打开独立全局抽屉弹窗。

---

## 七、通用验收与发布核对清单

每个功能迭代包开发完成后，统一在 `dev-atlas/` 目录下执行以下闭环验证（严禁跳过）：

```bash
cd dev-atlas

# 1. TypeScript 静态类型检查
pnpm run typecheck

# 2. 单文件前端 + 服务端全量构建（检查 dist/app.html 体积变化）
pnpm run build

# 3. 隔离环境全链路 MCP 协议、编辑器、图谱与业务路线集成测试
# （每次新增 MCP 工具或核心逻辑时，须同步补充 scripts/verify-mcp.mjs 用例）
pnpm run verify

# 4. 安装到本机 Antigravity 插件目录并进行真实会话验证
pnpm run install-plugin

# 5. 按需打 Codex 分发包并检查 ZIP 体积与内容干净度
pnpm run package:codex
```
