# Dev Atlas for Codex

本安装包用于 Codex。请保留解压包内的文件夹结构，安装时使用其中的 `install.mjs`。

## 1. 检查环境

在准备安装的电脑上打开终端，检查下面三条命令：

```sh
node --version
pnpm --version
codex plugin add --help
```

Node.js 推荐使用 22.18 或更高的 22.x 版本，安装器也支持 24.11 及以上的 24.x 和 25 以上版本（含 25）。pnpm 需要 10.x，第三条命令应显示 Codex 插件安装帮助。如果已经装好 Node.js，但缺少 pnpm 或 Codex CLI，可分别运行 `npm install -g pnpm@10` 或 `npm install -g @openai/codex`，然后重新检查。

## 2. 运行安装器

解压整个 ZIP，在解压后同时包含 `install.mjs`、`marketplace/` 和 `runtime/` 的文件夹里打开终端，运行：

```sh
node install.mjs
```

以 macOS 为例，如果把当前版本解压到了「下载」文件夹，也可以直接运行：

```sh
cd "$HOME/Downloads/dev-atlas-codex-1.5.3"
node install.mjs
```

首次安装需要联网下载与本机系统和 CPU 匹配的 GitNexus 依赖。看到 **「Dev Atlas 已安装」** 就表示安装成功。安装器会把本地插件市场、图谱引擎与 Codex 私有历史状态存放在 `~/.codex/dev-atlas/`（若设置了 `CODEX_HOME` 则位于 `$CODEX_HOME/dev-atlas/`）；而**业务路线、项目概览与多文件夹组合项目统一存放在跨宿主共享目录 `~/.dev-atlas/`**，与 Antigravity、Claude 等客户端自动互通（首次启动或升级会自动无损迁移旧目录数据）。安装成功后可以删除解压目录。升级时，解压新版本并运行其中的安装器。

## 3. 打开工作台

在 Codex 桌面端打开要使用的项目，进入一个新聊天：

- **从新标签页打开**：在右侧面板的新标签页，点 **Open → `…` → Dev Atlas**。想把它固定成卡片，把鼠标移到菜单里的 **Dev Atlas** 上，点右侧图钉。以后打开新标签页就可以直接点卡片。
- **从聊天打开文件**：发送「用 Dev Atlas 打开 README.md」。看到项目文件树和 README 内容，就说明工作台可以使用了。

如果刚安装后菜单里还没有 Dev Atlas，退出并重新打开桌面客户端，再进新标签页。浏览和编辑文件可以直接开始。第一次查看代码调用关系时，再到工作台的「代码路线」里选择项目并扫描索引。

只使用终端时，可在目标项目根目录运行安装器最后打印的建索引命令，再通过 Codex 调用代码搜索、调用路线和业务路线工具。
