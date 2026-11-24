# antigravity-plugin

Antigravity 自定义插件合集仓库。

## 插件列表

- [`lite-editor`](./lite-editor)（详细说明见 [`lite-editor/plugin/README.md`](./lite-editor/plugin/README.md)）：轻量侧边栏（`aux_pane`）与全屏（`global`）文件工作台，支持目录树管理、Markdown 编辑/分屏/预览、代码微调、外部修改冲突检测与一键附带上下文给当前对话。

## 快速开始（安装 Lite Editor）

### 环境要求

- Node.js
- `pnpm`

### 构建与安装

```bash
cd lite-editor
pnpm install
pnpm run build
pnpm run install-plugin
```

执行 `pnpm run install-plugin` 会将构建产物与插件配置安装到 `~/.gemini/config/plugins/lite-editor/`。

### 常用校验命令

- `pnpm run typecheck`：TypeScript 类型检查
- `pnpm run verify`：验证 MCP 服务端
