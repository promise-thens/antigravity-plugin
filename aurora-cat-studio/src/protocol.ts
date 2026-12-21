/**
 * 极光猫猫工作室 2.5D 活世界监控台通信协议定义
 * 统一约束跨工作区猫猫角色快照、实时小战报、本机 Token 算力统计与镜头/主题偏好。
 */

/** 四套全局皮肤共用工作室的两种光影，自动与本地时间只影响工作室。 */
export type ThemeVariant = 'day' | 'night' | 'veil' | 'moon'
export type StageMode = 'auto' | ThemeVariant | 'clock'
/** 粒子特效类型：雪花 / 极光星尘 / 关闭 */
export type StageEffect = 'snow' | 'stardust' | 'off' | 'rain' | 'storm' | 'aurora'
/** 粒子密度 */
export type StageDensity = 'light' | 'normal' | 'heavy'
/** Agent 监控视角范围：跟随当前项目 / 全部项目总览 */
export type RosterScope = 'project' | 'all' | 'here' | 'bots' | 'groups'
/** 舞台情绪态：静谧打盹 / 认真盯梢 / 举爪等你批示 */
export type CatMood = 'quiet' | 'working' | 'attention'
/** 规范化后的助手引擎分类（决定小猫品种与装扮） */
export type AgentKind = 'antigravity' | 'codex' | 'claude' | 'gemini' | 'grok' | 'cursor' | 'other'
/** 轻量战报事件类型 */
export type ActivityKind = 'started' | 'attention' | 'done' | 'all_done'

/** 持久化保存的舞台偏好设置 */
export type StagePrefs = {
  mode: StageMode
  effect: StageEffect
  density: StageDensity
  scope: RosterScope
  collapsed: boolean
  activityOpen: boolean
  demoMode: boolean
  quality: 'eco' | 'balanced' | 'smooth'
  autoFocus: boolean
  pins: string[]
  notes: Record<string, string>
}

/** 本机群成员引用主管 ID，跨群共享猫咪实体。 */
export interface BotGroup {
  id: string
  name: string
  leaderIds: string[]
  unavailable: number
}

/** 看板单条 Agent（猫猫打工人）实时运行条目 */
export interface RosterAgentItem {
  // 仅机器人视图有主管归属，普通项目的会话保持原样。
  leaderId?: string
  sourceGroupId?: string
  workerSpace?: string
  botName?: string
  reportCount?: number
  directoryLinked?: boolean
  id: string
  terminalId: string | null
  workspaceId: string | null
  workspaceName: string
  projectId: string | null
  projectName: string
  branch: string | null
  agent: string
  agentKind: AgentKind
  title: string
  taskTitle: string | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  isCurrentWorkspace: boolean
  isCurrentProject: boolean
}

/** 项目汇总条目（支持在工作室里直接切换与跟随项目） */
export interface ProjectSummaryItem {
  id: string
  name: string
  agentCount: number
  workingCount: number
  attentionCount: number
  isCurrent: boolean
  primaryWorkspaceId: string | null
}

/** 工作区汇总条目 */
export interface WorkspaceSummaryItem {
  id: string
  name: string
  projectId: string | null
  projectName: string
  branch: string | null
  agentCount: number
  workingCount: number
  attentionCount: number
  isCurrent: boolean
  isCurrentProject: boolean
}

/** 有温度的近期动态战报条目 */
export interface StageActivityItem {
  id: string
  at: number
  kind: ActivityKind
  agentId?: string
  projectId?: string | null
  agent: string
  agentKind: AgentKind
  workspaceName: string
  workspaceId: string | null
  terminalId: string | null
  text: string
}

/** 单家 AI 引擎的本机 Token 消耗统计 */
export interface UsageProviderSummary {
  agentKind: AgentKind
  label: string
  todayTokens: number
  weekTokens: number
  sessions7d: number
  runningCount: number
  sharePct: number
  /** 近 7 日缓存读取 Token 数（存在缓存统计的引擎单独展示，便于区分净消耗与缓存命中） */
  cacheReadTokens?: number
  /** 今日缓存读取 Token 数 */
  todayCacheReadTokens?: number
}

/** 已聚合的本地小时，space 是工作区摘要，不写入本机路径。 */
export type UsageBucket = {
  hour: number
  kind: AgentKind
  space: string
  tokens: number
  input?: number
  output?: number
  cache?: number
}

/** 本机算力与 Token 消耗实况 */
export interface UsageSummary {
  available: boolean
  partial?: boolean
  /** 按本地自然日从六天前排到今天。 */
  dailyTokens: number[]
  todayTokens: number
  weekTokens: number
  totalSessions7d: number
  providers: UsageProviderSummary[]
  updatedAt: number
}

/** 实时看板全量快照 */
export interface RosterSnapshot {
  focusedWorkspaceId: string | null
  focusedWorkspaceName: string
  focusedProjectId: string | null
  focusedProjectName: string
  focusedBranch: string | null
  agents: RosterAgentItem[]
  projects: ProjectSummaryItem[]
  workspaces: WorkspaceSummaryItem[]
  coverage?: { scanned: number; total: number; partial: boolean }
  totalCount: number
  workingCount: number
  attentionCount: number
  activities: StageActivityItem[]
  usage: UsageSummary
  updatedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'roster.bots': {
      input: { quick?: boolean; groups?: boolean }
      output: { agents: RosterAgentItem[]; partial: boolean; groups?: BotGroup[] | null } | null
    }
    'roster.snapshot': {
      input?: { scope?: RosterScope }
      output: RosterSnapshot
    }
    'stage.prefs.get': {
      input?: undefined
      output: StagePrefs
    }
    'stage.prefs.set': {
      input: Partial<StagePrefs>
      output: StagePrefs
    }
    'stage.applyTheme': {
      input: { variant: ThemeVariant }
      output: { ok: boolean; message: string }
    }
    'stage.openWorkspace': {
      input: { workspaceId: string }
      output: { ok: boolean }
    }
    'stage.focusAgent': {
      input: { terminalId?: string | null; workspaceId?: string | null }
      output: { ok: boolean }
    }
  }

  interface PluginPanelEvents {
    'roster.changed': RosterSnapshot
    'roster.activity': StageActivityItem
    'stage.modeSynced': { variant: ThemeVariant }
  }
}
