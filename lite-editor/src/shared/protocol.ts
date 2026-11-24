/**
 * 前后端共享的轻量数据结构定义。
 * 约束 MCP 工具入参/出参结构，避免前后端字段拼写漂移。
 */

/** Markdown 视图模式：纯编辑 / 左右分屏 / 纯预览 */
export type MdViewMode = 'edit' | 'split' | 'preview';

/** 持久化在 ${PLUGIN_DATA}/state.json 中的用户状态 */
export interface PersistedState {
  /** 上次打开的项目根目录绝对路径 */
  lastRoot: string;
  /** 最近打开过的常用项目目录列表（按最近使用倒序，最多 15 条） */
  recentRoots: string[];
  /** 默认的 Markdown 编辑预览模式 */
  mdViewMode: MdViewMode;
  /** 是否显示默认忽略目录（如 .git / node_modules） */
  showIgnored: boolean;
}

/** 目录树节点条目 */
export interface TreeEntry {
  /** 文件或目录名称 */
  name: string;
  /** 相对于当前项目根目录的路径（使用 POSIX `/` 分隔） */
  relPath: string;
  /** 是否为目录 */
  isDir: boolean;
  /** 文件大小（字节），目录为 0 */
  size: number;
  /** 最后修改时间戳（毫秒） */
  mtimeMs: number;
}

/** 文件名过滤搜索结果 */
export interface SearchHit {
  /** 文件或目录名称 */
  name: string;
  /** 相对于项目根目录的路径 */
  relPath: string;
  /** 是否为目录 */
  isDir: boolean;
  line?: number;
  excerpt?: string;
}

/** 内容搜索结果带有命中行及附近的文本摘要。 */
export interface SearchResults {
  hits: SearchHit[];
  truncated: boolean;
}

/** 读取文件返回结果 */
export interface FileReadResult {
  /** 相对路径 */
  relPath: string;
  /** 磁盘上的真实绝对路径（用于展示与附加给对话上下文） */
  absPath: string;
  /** UTF-8 文本内容；若为二进制或超大文件则为空字符串 */
  content: string;
  /** 文件内容 SHA-256 十六进制摘要（用于外部修改冲突检测） */
  hash: string;
  /** 磁盘文件修改时间戳（毫秒） */
  mtimeMs: number;
  /** 文件字节大小 */
  size: number;
  /** 是否检测到二进制文件 */
  isBinary: boolean;
  /** 是否超过单文件安全读取上限（2 MiB） */
  tooLarge: boolean;
}

/** 轻量文件状态检查结果（用于窗口获焦时探测外部修改） */
export interface FileStatResult {
  /** 文件是否仍存在于磁盘 */
  exists: boolean;
  /** 相对路径 */
  relPath: string;
  /** 当前磁盘内容 SHA-256 摘要 */
  hash?: string;
  /** 当前磁盘修改时间戳（毫秒） */
  mtimeMs?: number;
  /** 当前磁盘文件大小 */
  size?: number;
}

/** 保存文件返回结果（内置冲突检测） */
export interface FileWriteResult {
  /** 是否真正写入磁盘 */
  saved: boolean;
  /** 是否与磁盘版本发生并发冲突（例如已被 AI Agent 修改） */
  conflict: boolean;
  /** 相对路径 */
  relPath: string;
  /** 保存成功后的新 SHA-256 摘要 */
  hash?: string;
  /** 保存成功后的新修改时间 */
  mtimeMs?: number;
  /** 保存成功后的新大小 */
  size?: number;
  /** 发生冲突时磁盘当前的 SHA-256 摘要 */
  diskHash?: string;
  /** 发生冲突时磁盘当前的修改时间 */
  diskMtimeMs?: number;
  /** 发生冲突时磁盘当前的文本内容（方便用户一键加载） */
  diskContent?: string;
}

/** open_lite_editor 与初始化状态返回的根目录上下文 */
export interface OpenWorkspaceResult {
  /** 规范化后的当前根目录真实路径 */
  rootPath: string;
  /** 若调用方指定打开某个文件，则为相对 rootPath 的路径 */
  filePath?: string;
  /** Antigravity 当前活跃工作区目录列表（供切换菜单优先展示） */
  activeWorkspaces?: string[];
  /** 常用项目根目录历史 */
  recentRoots: string[];
  /** Markdown 视图模式偏好 */
  mdViewMode: MdViewMode;
  /** 是否显示忽略目录偏好 */
  showIgnored: boolean;
}
