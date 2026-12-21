# 对话归档（Chat Archive）

在 Orca 里查看、搜索和管理本机 Antigravity（反重力原生与 Orca 托管）、Claude Code、Codex 和 Grok 的聊天记录。支持按助手筛选、隐藏子任务、排序、查看详情、复制、导出 Markdown、定位源文件和继续对话。

## Windows 和 macOS 安装

使用 Orca 1.4.300 或更高版本。将压缩包解压到固定位置，在 Orca 插件管理中选择包含 `orca-plugin.json` 的 `chat-archive` 文件夹。已从本地文件夹安装的用户可更新原来源文件夹，再在 Orca 中更新插件。按提示核对并批准新版权限。

点击右侧「对话归档」或底部状态栏，选择「反重力」，再点击右上角刷新。快捷键为 Windows 的 Ctrl + Alt + H 和 macOS 的 ⌘ + ⌥ + H。

## 托管会话的扫描位置

- Windows 默认读取 `%APPDATA%\orca\agy-sessions`。若宿主提供绝对路径 `ORCA_USER_DATA_PATH`，优先使用该目录下的 `agy-sessions`。缺少 APPDATA 时回退到用户目录下的 `AppData\Roaming`。
- Windows 用户目录和托管数据目录跨盘时，额外读取 `%USERPROFILE%\.gemini\sessions`。同一托管会话有多份副本时只显示日志更新时间最新的一份，清理只作用于选中的那份。
- macOS 继续读取 `~/Library/Application Support/orca/agy-sessions`。

插件在以上目录的 `<工作区>/brain/<会话 ID>/.system_generated/logs/` 下查找 `transcript.jsonl` 或 `transcript_full.jsonl`。仅有数据库文件的会话暂不显示。插件无需放进聊天数据目录。

## 安全清理

插件跳过运行中和刚写入的会话。macOS 沿用废纸篓，Windows 在本地固定磁盘上通过 Windows PowerShell 请求系统回收，可能再次弹出系统确认框。若系统提示永久删除，请取消。回收失败时插件不会改用强制删除。
