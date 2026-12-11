/**
 * 插件 Worker 与侧边栏面板之间的通信协议定义
 * 统一约束请求入参、出参及推送事件结构，保证两端数据结构一致
 */

/** 支持管理的 AI 助手类型 */
export type AgentKind = 'antigravity' | 'claude' | 'codex' | 'grok'

/** 会话列表中的单条摘要信息 */
export interface SessionSummary {
  /** 插件内部唯一键（用于精准定位与批量勾选） */
  uid: string
  /** 原始会话 ID */
  sessionId: string
  /** 所属 AI 助手标识 */
  agent: AgentKind
  /** 会话标题（自动提炼自首条提问或自定义标题） */
  title: string
  /** 来源标签（例如：反重力原生、Orca 反重力、子任务等） */
  originLabel: string
  /** 关联的项目路径或工作目录 */
  cwd: string | null
  /** 便于展示的精简项目名称 */
  projectName: string | null
  /** 关联的 Git 分支（如有） */
  branch: string | null
  /** Orca 工作区 ID（用于一键恢复会话） */
  workspaceId: string | null
  /** 创建时间戳（毫秒） */
  createdAt: number | null
  /** 最后更新时间戳（毫秒） */
  updatedAt: number
  /** 估算或统计的对话消息数量 */
  messageCount: number | null
  /** 总 Token 消耗（来自 Orca 历史索引，如有） */
  totalTokens: number | null
  /** 本地存储占用的字节数 */
  sizeBytes: number
  /** 是否正在运行或刚刚活跃写入（用于保护防误删） */
  running: boolean
  /** 是否为子任务会话（例如 Grok subagent） */
  isSubagent: boolean
  /** 主数据文件在磁盘上的绝对路径 */
  primaryPath: string
  /** 移入废纸篓时需要一并清理的关联路径列表 */
  trashTargets: string[]
}

/** 单条聊天消息（用于详情阅读器渲染） */
export interface ChatMessage {
  /** 消息角色：用户 / 助手 / 系统提示 */
  role: 'user' | 'assistant'
  /** 清洗后的纯文本/Markdown 内容 */
  text: string
  /** 发送时间戳（毫秒，如缺失则为 null） */
  timestamp: number | null
  /** 模型标识（如有） */
  model?: string | null
}

/** 列表响应结构 */
export interface SessionsListResult {
  sessions: SessionSummary[]
  /** 各助手分类计数 */
  counts: Record<'all' | AgentKind, number>
  /** 总计占用的本地磁盘空间（字节） */
  totalSizeBytes: number
  /** 本次扫描耗时（毫秒） */
  scanMs: number
  /** 扫描完成时间 */
  scannedAt: number
}

/** 会话详情响应结构 */
export interface SessionDetailResult {
  session: SessionSummary
  messages: ChatMessage[]
  /** 是否因对话过长仅截取了最近/首尾消息 */
  truncated: boolean
  /** 总解析消息数 */
  totalMessages: number
}

/** 批量删除（移入废纸篓）结果 */
export interface SessionsDeleteResult {
  /** 成功移入废纸篓的会话 uid 列表 */
  deletedUids: string[]
  /** 因运行中保护或文件异常跳过/失败的条目 */
  failed: Array<{ uid: string; title: string; reason: string }>
  /** 实际移入废纸篓的路径数量 */
  trashedCount: number
  /** 释放的磁盘字节数 */
  freedBytes: number
}

/** 扩展 Orca 插件通信类型契约 */
declare module 'orca' {
  interface PluginRequests {
    'sessions.list': {
      input?: { refresh?: boolean }
      output: SessionsListResult
    }
    'sessions.read': {
      input: { uid: string }
      output: SessionDetailResult
    }
    'sessions.delete': {
      input: { uids: string[] }
      output: SessionsDeleteResult
    }
    'sessions.resume': {
      input: { uid: string }
      output: { ok: boolean; message: string }
    }
    'sessions.reveal': {
      input: { uid: string }
      output: { ok: boolean; message: string }
    }
  }

  interface PluginPanelEvents {
    'sessions.updated': {
      total: number
    }
  }
}
