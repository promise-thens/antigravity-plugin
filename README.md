# antigravity-plugin

Antigravity 自定义插件仓库。

## 插件列表

- [`dev-atlas`](./dev-atlas)（详细说明见 [`dev-atlas/plugin/README.md`](./dev-atlas/plugin/README.md)）：由原 Lite Editor 与 Code Atlas 合体而来的一体化工作台，支持：
  - **文件编辑**：目录树管理、文件名/全文搜索、CodeMirror 6 语法高亮、Markdown 源码/双栏/实时预览（任务复选框双向同步）、外部修改 SHA-256 冲突对比，以及选中片段一键附带给当前对话；
  - **代码路线**：内嵌 GitNexus 本地知识图谱引擎（纯索引模式 `--index-only`，不向业务仓库写入多余配置文件），提供 IDE 嵌套目录树、执行流 / 前后端接口路由 / 符号图谱浏览，以及 n8n / FigJam 立体卡片与步骤源码双视图；
  - **功能路线**：以思维导图全量盘点项目功能目录树，支持 AI 自动按模块深挖前后端取数口径、计算公式与交互联动，并与内置编辑器双向跳转精修源码；
  - **业务路线**：默认以端到端整体流程图（无泳道分块，支持一键切换横/纵向泳道）按跨菜单业务先后依赖串联完整主线，支持挂载功能路线卡片双轨标脏联动、整链替换旧碎片，以及导出扁平或泳道 Mermaid 手册。所有功能路线、业务路线、项目概览与多文件夹组合项目统一保存在跨宿主共享目录 `~/.dev-atlas/`，在 Antigravity、Codex、Claude 等客户端间自动互通。
- [`dual-swarm`](./dual-swarm)（详细说明见 [`dual-swarm/plugin/README.md`](./dual-swarm/plugin/README.md)）：原生纯 Skill 异构双核协作插件（v0.3.0），全程在 Antigravity 当前对话通过原生进度条与中文播报驱动，旨在发挥 Antigravity 与 Codex 各自长板：按最难验证的风险点定主责、按判断难度与出错代价分级推理、支持独立盲审追链与实验收敛双核会诊，并内置独立临时目录与严格验收校验等可靠性底座。

### Dual Swarm 安装（Antigravity，零依赖免构建）

```bash
node dual-swarm/scripts/install-plugin.mjs
```

## 安装到 Codex 桌面端

已有 `dev-atlas-codex-1.7.0.zip`，从第 1 步开始。如果拿到的是仓库源码，先看[从源码生成安装包](#从源码生成安装包)。

### 1. 检查环境

在准备安装的电脑上打开终端，检查下面三条命令：

```sh
node --version
pnpm --version
codex plugin add --help
```

Node.js 推荐使用 22.18 或更高的 22.x 版本，安装器也支持 24.11 及以上的 24.x 和 25 以上版本（含 25）。pnpm 需要 10.x，第三条命令应显示 Codex 插件安装帮助。如果已经装好 Node.js，但缺少 pnpm 或 Codex CLI，可分别运行 `npm install -g pnpm@10` 或 `npm install -g @openai/codex`，然后重新检查。

### 2. 解压并安装

解压整个 ZIP，在解压后同时包含 `install.mjs`、`marketplace/` 和 `runtime/` 的文件夹里打开终端，运行：

```sh
node install.mjs
```

以 macOS 为例，如果把当前版本解压到了「下载」文件夹，也可以直接运行：

```sh
cd "$HOME/Downloads/dev-atlas-codex-1.7.0"
node install.mjs
```

首次安装需要联网下载与本机系统和 CPU 匹配的 GitNexus 依赖。看到 **「Dev Atlas 已安装」** 就表示安装成功。

### 3. 打开并固定 Dev Atlas

在 Codex 桌面端打开要使用的项目，进入一个新聊天：

- **从新标签页打开**：在右侧面板的新标签页，点 **Open → `…` → Dev Atlas**。想把它固定成卡片，把鼠标移到菜单里的 **Dev Atlas** 上，点右侧图钉。以后打开新标签页就可以直接点卡片。
- **从聊天打开文件**：发送「用 Dev Atlas 打开 README.md」。看到项目文件树和 README 内容，就说明工作台可以使用了。

如果刚安装后菜单里还没有 Dev Atlas，退出并重新打开桌面客户端，再进新标签页。浏览和编辑文件可以直接开始。第一次查看代码调用关系时，再到工作台的「代码路线」里选择项目并扫描索引。

### 从源码生成安装包

在仓库根目录打开终端，运行：

```sh
cd dev-atlas
pnpm install --frozen-lockfile
pnpm run package:codex
```

生成的 ZIP 位于 `dev-atlas/dist/`。把整个 ZIP 复制到目标电脑，按上面的步骤解压并安装。

## 安装到 Antigravity（从源码构建）

### 环境要求

- Node.js >= 22（GitNexus 底层原生扩展 `@ladybugdb/core` 要求 Node 22+）
- `pnpm`

### 构建与安装

```bash
cd dev-atlas
pnpm install
pnpm run build
pnpm run install-plugin
```

执行 `pnpm run install-plugin` 会将构建产物、Skill 与运行依赖安装到 `~/.gemini/config/plugins/dev-atlas/`。

### 常用校验命令

- `pnpm run typecheck`：TypeScript 类型检查
- `pnpm run verify`：在隔离临时目录运行端到端 MCP 协议与图谱/编辑器全链路自检
