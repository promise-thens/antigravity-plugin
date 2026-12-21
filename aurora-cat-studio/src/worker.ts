/**
 * 极光猫猫工作室 2.5D 活世界 Worker 入口
 * 负责实时汇总跨工作区猫猫打工人状态、统计本机今日/7日真实 Token 算力消耗、
 * 差分生成有温度的战报事件流、持久化舞台偏好，以及联动切换 Orca 界面与终端主题。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTeam } from './bot-team'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentKind,
  ProjectSummaryItem,
  RosterAgentItem,
  RosterSnapshot,
  StageActivityItem,
  StagePrefs,
  ThemeVariant,
  UsageProviderSummary,
  UsageBucket,
  UsageSummary,
  WorkspaceSummaryItem
} from './protocol'
import { dayStart, opaqueId, sampleUsage, type Ledger, type SessionSample } from './usage-ledger'
import { collectAgyLocalUsage, type AgyFileCacheEntry, type AgyLocalUsageResult } from './agy-usage'

const execFileAsync = promisify(execFile)
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PREFS_KEY = 'stage.prefs.v3'
/** 内存中保留的近期战报最大条数 */
const MAX_ACTIVITIES = 120
/** Token 会话统计缓存时长（避免高频事件触发重复扫描历史） */
const USAGE_CACHE_TTL_MS = 20_000

// 只允许内置主题参与文件路径拼接，旧版本的偏好值继续有效。
const themeLabels: Record<ThemeVariant, string> = {
  day: '晨雪浅色', night: '极夜深色', veil: '星帷深色', moon: '月白浅色'
}
function isTheme(value: unknown): value is ThemeVariant {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(themeLabels, value)
}

/** 默认舞台偏好（默认跟随当前聚焦项目） */
const DEFAULT_PREFS: StagePrefs = {
  mode: 'auto',
  effect: 'snow',
  density: 'normal',
  scope: 'project',
  collapsed: false,
  activityOpen: false,
  quality: 'balanced',
  pins: [],
  notes: {},
  autoFocus: false,
  demoMode: false
}

/** 读取持久化的舞台偏好并补齐缺省字段 */
async function loadPrefs(orca: OrcaWorkerApi): Promise<StagePrefs> {
  try {
    const rawV3 = await orca.storage.get(PREFS_KEY)
    const rawLegacy = rawV3 ?? (await orca.storage.get('stage.prefs.v2')) ?? (await orca.storage.get('stage.prefs.v1'))
    if (rawLegacy && typeof rawLegacy === 'object' && !Array.isArray(rawLegacy)) {
      const obj = rawLegacy as Record<string, unknown>
      const migratedScope =
        rawV3 && (obj.scope === 'project' || obj.scope === 'all' || obj.scope === 'here' || obj.scope === 'bots' || obj.scope === 'groups')
          ? obj.scope
          : DEFAULT_PREFS.scope
      return {
        mode: obj.mode === 'clock' || isTheme(obj.mode) || obj.mode === 'auto' ? obj.mode : DEFAULT_PREFS.mode,
        effect: obj.effect === 'rain' || obj.effect === 'storm' || obj.effect === 'aurora' || obj.effect === 'snow' || obj.effect === 'stardust' || obj.effect === 'off' ? obj.effect : DEFAULT_PREFS.effect,
        density: obj.density === 'light' || obj.density === 'normal' || obj.density === 'heavy' ? obj.density : DEFAULT_PREFS.density,
        scope: migratedScope,
        quality: obj.quality === 'eco' || obj.quality === 'smooth' ? obj.quality : 'balanced',
        autoFocus: obj.autoFocus === true,
        pins: Array.isArray(obj.pins) ? obj.pins.filter(id => typeof id === 'string').slice(0, 100) : [],
        notes: obj.notes && typeof obj.notes === 'object'
          ? Object.fromEntries(Object.entries(obj.notes).filter(([,v]) => typeof v === 'string').slice(-100))
          : {},
        collapsed: typeof obj.collapsed === 'boolean' ? obj.collapsed : DEFAULT_PREFS.collapsed,
        activityOpen: typeof obj.activityOpen === 'boolean' ? obj.activityOpen : DEFAULT_PREFS.activityOpen,
        demoMode: typeof obj.demoMode === 'boolean' ? obj.demoMode : DEFAULT_PREFS.demoMode
      }
    }
  } catch {
    // 存储未就绪时优雅回退到默认配置
  }
  return { ...DEFAULT_PREFS }
}

/** 识别规范化 Agent 引擎类别（用于匹配对应猫咪品种与算力分组） */
export function resolveAgentKind(raw: string | null | undefined): AgentKind {
  const key = (raw || '').toLowerCase()
  if (key.includes('antigravity') || key === 'agy' || key.includes('反重力')) return 'antigravity'
  if (key.includes('codex')) return 'codex'
  if (key.includes('claude')) return 'claude'
  if (key.includes('gemini')) return 'gemini'
  if (key.includes('grok')) return 'grok'
  if (key.includes('cursor')) return 'cursor'
  return 'other'
}

/** 格式化 AI 助手展示名称 */
export function formatAgentDisplay(raw: string | null | undefined): string {
  const kind = resolveAgentKind(raw)
  if (kind === 'antigravity') return '反重力'
  if (kind === 'codex') return 'Codex'
  if (kind === 'claude') return 'Claude'
  if (kind === 'gemini') return 'Gemini'
  if (kind === 'grok') return 'Grok'
  if (kind === 'cursor') return 'Cursor'
  return raw || 'Agent'
}

/**
 * 对比前后两次 Agent 状态，生成有温度的小战报动态
 * 仅在真实状态跃迁时触发，避免重复刷屏
 */
export function diffRosterActivities(
  prevStates: ReadonlyMap<string, RosterAgentItem['state']>,
  nextAgents: readonly RosterAgentItem[],
  now = Date.now()
): StageActivityItem[] {
  const events: StageActivityItem[] = []
  let hasCompletedAny = false

  for (const item of nextAgents) {
    const prev = prevStates.get(item.id)
    if (prev === item.state) continue

    const task = item.taskTitle || (item.title !== item.agent ? item.title : '')
    const wsLabel = item.workspaceName || '当前工作区'
    const subject = task ? task.slice(0, 30) : wsLabel
    const actor = item.agent + ' ' + item.id.slice(-4).toUpperCase()
    const identity = { agentId: item.id, projectId: item.projectId }
    const uid = `${now}-${item.id}-${item.state}`

    if (item.state === 'blocked' || item.state === 'waiting') {
      if (prev === 'blocked' || prev === 'waiting') continue
      events.push({
        ...identity,
        id: uid,
        at: now,
        kind: 'attention',
        agent: item.agent,
        agentKind: item.agentKind,
        workspaceName: wsLabel,
        workspaceId: item.workspaceId,
        terminalId: item.terminalId,
        text: `${actor} 举爪等你 · ${subject}`
      })
    } else if (item.state === 'working') {
      events.push({
        ...identity,
        id: uid,
        at: now,
        kind: 'started',
        agent: item.agent,
        agentKind: item.agentKind,
        workspaceName: wsLabel,
        workspaceId: item.workspaceId,
        terminalId: item.terminalId,
        text: `${actor} 开始干活 · ${subject}`
      })
    } else if (item.state === 'done' && (prev === 'working' || prev === 'waiting' || prev === 'blocked')) {
      hasCompletedAny = true
      events.push({
        ...identity,
        id: uid,
        at: now,
        kind: 'done',
        agent: item.agent,
        agentKind: item.agentKind,
        workspaceName: wsLabel,
        workspaceId: item.workspaceId,
        terminalId: item.terminalId,
        text: `${actor} 已收工 · ${subject}`
      })
    }
  }

  // 如果刚刚有人收工，且所有助手都已不再忙碌/等待，追加一条全员收工祝福
  const stillBusy = nextAgents.some((a) => a.state === 'working' || a.state === 'waiting' || a.state === 'blocked')
  if (hasCompletedAny && !stillBusy && nextAgents.length > 0) {
    events.push({
      id: `${now}-all-done`,
      at: now + 1,
      kind: 'all_done',
      agent: '极光雪猫',
      agentKind: 'antigravity',
      workspaceName: '全部工作区',
      workspaceId: null,
      terminalId: null,
      text: '全员收工！小猫们都去壁炉边打盹啦 ✨'
    })
  }

  return events
}

/** 同一引擎仅使用一个来源。有反重力逐条日志时优先按响应时间归属。 */
export function summarizeSessionUsage(sessions: SessionSample[], rows: UsageBucket[], now: number, agySessions = 0) {
  // 自然日边界按本地日历计算，不能用固定的 24 小时推算夏令时日期。
  const days = Array.from({ length: 7 }, (_, i) => dayStart(now, 6 - i))
  const today = days[6]
  const week = days[0]
  const byKind = new Map<AgentKind, UsageProviderSummary>()
  function provider(kind: AgentKind) {
    let item = byKind.get(kind)
    if (!item) {
      item = { agentKind: kind, label: formatAgentDisplay(kind), todayTokens: 0, weekTokens: 0,
        sessions7d: 0, runningCount: 0, sharePct: 0 }
      byKind.set(kind, item)
    }
    return item
  }
  for (const session of sessions) {
    if (session.updatedAt < week && !session.running) continue
    const p = provider(resolveAgentKind(session.agent))
    if (session.updatedAt >= week) p.sessions7d++
    if (session.running) p.runningCount++
  }
  if (agySessions) {
    const agy = provider('antigravity')
    agy.sessions7d = Math.max(agySessions, agy.sessions7d)
  }
  // 图表与用量卡共用同一组自然日数据，面板只接收七个数字。
  const dailyTokens = days.map(() => 0)
  const tomorrow = dayStart(now, -1)
  for (const row of rows) {
    if (row.hour < week || row.hour >= tomorrow) continue
    const p = provider(row.kind)
    dailyTokens[days.indexOf(dayStart(row.hour))] += row.tokens
    p.weekTokens += row.tokens
    if (row.cache) p.cacheReadTokens = (p.cacheReadTokens ?? 0) + row.cache
    if (row.hour >= today) {
      p.todayTokens += row.tokens
      if (row.cache) p.todayCacheReadTokens = (p.todayCacheReadTokens ?? 0) + row.cache
    }
  }
  const weekTokens = dailyTokens.reduce((sum, value) => sum + value, 0)
  const providers = [...byKind.values()].sort((a, b) => b.weekTokens - a.weekTokens || b.runningCount - a.runningCount)
  for (const p of providers) p.sharePct = weekTokens ? Math.round(p.weekTokens * 100 / weekTokens) : 0
  return { dailyTokens, todayTokens: dailyTokens[6], weekTokens, providers, totalSessions7d: providers.reduce((n, p) => n + p.sessions7d, 0) }
}

/** 按需读取本机计数，冷启动并行获取数据，计数不变时不写存储。 */
async function collectUsageSummary(
  orca: OrcaWorkerApi,
  agyCache?: Map<string, AgyFileCacheEntry>,
  titles?: Map<string, string>
): Promise<UsageSummary> {
  const now = Date.now()
  const [agy, result, saved] = await Promise.all([
    collectAgyLocalUsage({ now, cache: agyCache }).catch(() => null),
    orca.host.has('agent.listSessions') ? orca.host.call('agent.listSessions', { limit: 200 }).catch(() => null) : null,
    orca.storage.get('usage.hourly.v1').catch(() => undefined)
  ])
  const ledger: Ledger = (saved as Ledger | null) ?? { rows: [], counters: {} }
  const sessions = result?.sessions ?? []
  // 复用同一批会话元数据，只在内存中保留简短标题，不把消息或标题写进统计账本。
  if (titles && result) {
    titles.clear()
    for (const s of result.sessions) {
      const title = s.title?.split('\n', 1)[0].trim()
      if (s.sessionId && title && !/https?:|sk-|password|token[ :=]|密钥|密码/i.test(title)) {
        titles.set(JSON.stringify([s.workspaceId, s.sessionId]), title.slice(0, 80))
      }
    }
  }
  let partial = !result || !!result.truncated || !agy || saved === undefined
  if (sampleUsage(ledger, sessions, now, resolveAgentKind) && saved !== undefined) {
    await orca.storage.set('usage.hourly.v1', ledger).catch(() => { partial = true })
  }
  // 当天有逐条数据时，用它替换同一天的引擎累计增量，避免重复相加。
  const logs = agy?.rows ?? []
  const days = new Set(logs.map(row => dayStart(row.hour)))
  const rows = ledger.rows.filter(row => row.kind !== 'antigravity' || !days.has(dayStart(row.hour))).concat(logs)
  return {
    ...summarizeSessionUsage(sessions, rows, now, agy?.sessions7d),
    available: !!result || rows.length > 0,
    partial: partial || Object.values(ledger.counters).some(([, , unknown]) => unknown),
    updatedAt: now
  }
}

/** 采集跨工作区或当前工作区的实时 Agent 状态快照 */
export async function collectRosterSnapshot(
  orca: OrcaWorkerApi,
  activities: StageActivityItem[] = [],
  usageOverride?: UsageSummary,
  titles?: Map<string, string>
): Promise<RosterSnapshot> {
  const ctx = orca.host.has('workspace.readContext')
    ? await orca.host.call('workspace.readContext').catch(() => null)
    : null

  const focusedWorkspaceId = ctx?.workspaceId ?? null
  const focusedWorkspaceName = ctx?.displayName || 'Aurora Cat'
  const focusedBranch = ctx?.branch || null

  const agents: RosterAgentItem[] = []
  const seenKeys = new Set<string>()

  // 1. 拉取项目与工作区列表，为每条工作区绑定精准的项目归属
  const [projResult, wsResult] = await Promise.all([
    orca.host.has('project.list') ? orca.host.call('project.list').catch(() => null) : Promise.resolve(null),
    orca.host.has('workspace.list')
      ? orca.host.call('workspace.list', { includeStatus: true }).catch(() => null)
      : Promise.resolve(null)
  ])

  const projectNameById = new Map<string, string>()
  for (const proj of projResult?.projects || []) {
    if (proj.id && proj.name) projectNameById.set(proj.id, proj.name)
  }

  const workspaceTargets: Array<{
    id: string
    name: string
    branch: string | null
    projectId: string | null
    projectName: string
  }> = []

  let missed = 0
  if (wsResult?.workspaces?.length) {
    const urgent = (state?: string) => state === 'working' || state === 'permission'
    const sorted = [...wsResult.workspaces].sort((a, b) => {
      if (a.id === focusedWorkspaceId) return -1
      if (b.id === focusedWorkspaceId) return 1
      const priority = Number(urgent(b.status?.state)) - Number(urgent(a.status?.state))
      if (priority) return priority
      return (b.status?.lastActivityAt || 0) - (a.status?.lastActivityAt || 0)
    })
    // 不让大量闲置工作区挤走正在工作或等待权限的会话。
    const limit = Math.max(16, sorted.filter(w => urgent(w.status?.state)).length + 1)
    for (const ws of sorted.slice(0, limit)) {
      const pName =
        ws.project ||
        (ws.projectId ? projectNameById.get(ws.projectId) : null) ||
        (ws.path ? path.basename(ws.path) : '') ||
        ws.name
      const pId = ws.projectId || `proj:${pName}`
      workspaceTargets.push({
        id: ws.id,
        name: ws.name,
        branch: ws.branch,
        projectId: pId,
        projectName: pName
      })
    }
  } else if (focusedWorkspaceId) {
    workspaceTargets.push({
      id: focusedWorkspaceId,
      name: focusedWorkspaceName,
      branch: focusedBranch,
      projectId: `proj:${focusedWorkspaceName}`,
      projectName: focusedWorkspaceName
    })
  }

  // 解析当前聚焦的工作区所属项目
  const focusedTarget =
    workspaceTargets.find((w) => w.id === focusedWorkspaceId) || workspaceTargets[0] || null
  const focusedProjectId = focusedTarget?.projectId ?? null
  const focusedProjectName = focusedTarget?.projectName || focusedWorkspaceName

  // 2. 并发拉取各工作区的实时 Agent 列表与 Token 统计
  const usagePromise = usageOverride ? Promise.resolve(usageOverride) : collectUsageSummary(orca)

  if (orca.host.has('agents.list')) {
    // 最多四个在途请求，避免大项目同时向宿主发出大量调用。
    const targets = workspaceTargets.length ? workspaceTargets : [null]
    let cursor = 0
    const readNext = async () => {
      while (cursor < targets.length) {
        const ws = targets[cursor++]
        const workspaceId = ws?.id ?? focusedWorkspaceId
        const res = await orca.host.call('agents.list', ws ? { workspaceId: ws.id } : undefined).catch(() => null)
        if (!res) { missed++; continue }
        for (const [index, item] of res.agents.entries()) {
          // 稳定身份由工作区和宿主标识决定，排序与显示标题不会改变身份。
          const id = opaqueId(JSON.stringify([workspaceId, item.terminalId || item.sessionId || [item.agent, index]]))
          if (seenKeys.has(id)) continue
          seenKeys.add(id)
          const agent = formatAgentDisplay(item.agent)
          agents.push({
            id, terminalId: item.terminalId ?? null, workspaceId,
            workspaceName: ws?.name ?? focusedWorkspaceName,
            projectId: ws?.projectId ?? focusedProjectId, projectName: ws?.projectName ?? focusedProjectName,
            branch: ws?.branch ?? focusedBranch, agent, agentKind: resolveAgentKind(item.agent),
            title: item.title || agent,
            taskTitle: item.task?.title || (item.sessionId && titles?.get(JSON.stringify([workspaceId, item.sessionId]))) || null,
            state: item.state, stateStartedAt: item.stateStartedAt,
            isCurrentWorkspace: workspaceId === focusedWorkspaceId,
            isCurrentProject: !ws || ws.projectId === focusedProjectId
          })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, readNext))
  } else missed = workspaceTargets.length

  // 状态优先级排序：等你批示 > 干活中 > 已完成；同状态优先当前项目
  const weight: Record<RosterAgentItem['state'], number> = {
    blocked: 0,
    waiting: 1,
    working: 2,
    done: 3
  }
  agents.sort((a, b) => {
    const diff = weight[a.state] - weight[b.state]
    if (diff !== 0) return diff
    if (a.isCurrentProject !== b.isCurrentProject) return a.isCurrentProject ? -1 : 1
    if (a.isCurrentWorkspace !== b.isCurrentWorkspace) return a.isCurrentWorkspace ? -1 : 1
    return b.stateStartedAt - a.stateStartedAt
  })

  // 3. 汇总工作区与项目分布列表
  const wsMap = new Map<string, WorkspaceSummaryItem>()
  const projMap = new Map<string, ProjectSummaryItem>()

  for (const ws of workspaceTargets) {
    wsMap.set(ws.id, {
      id: ws.id,
      name: ws.name,
      projectId: ws.projectId,
      projectName: ws.projectName,
      branch: ws.branch,
      agentCount: 0,
      workingCount: 0,
      attentionCount: 0,
      isCurrent: ws.id === focusedWorkspaceId,
      isCurrentProject: Boolean(focusedProjectId && ws.projectId === focusedProjectId)
    })

    const pKey = ws.projectId || `proj:${ws.projectName}`
    if (!projMap.has(pKey)) {
      projMap.set(pKey, {
        id: pKey,
        name: ws.projectName,
        agentCount: 0,
        workingCount: 0,
        attentionCount: 0,
        isCurrent: Boolean(focusedProjectId && pKey === focusedProjectId),
        primaryWorkspaceId: ws.id
      })
    } else if (ws.id === focusedWorkspaceId) {
      const existing = projMap.get(pKey)!
      existing.primaryWorkspaceId = ws.id
      existing.isCurrent = true
    }
  }

  for (const agent of agents) {
    const wsId = agent.workspaceId || 'focused'
    const row = wsMap.get(wsId) ?? {
      id: wsId,
      name: agent.workspaceName,
      projectId: agent.projectId,
      projectName: agent.projectName,
      branch: agent.branch,
      agentCount: 0,
      workingCount: 0,
      attentionCount: 0,
      isCurrent: agent.isCurrentWorkspace,
      isCurrentProject: agent.isCurrentProject
    }
    row.agentCount += 1
    if (agent.state === 'working') row.workingCount += 1
    if (agent.state === 'waiting' || agent.state === 'blocked') row.attentionCount += 1
    wsMap.set(wsId, row)

    const pKey = agent.projectId || `proj:${agent.projectName}`
    const pRow = projMap.get(pKey) ?? {
      id: pKey,
      name: agent.projectName,
      agentCount: 0,
      workingCount: 0,
      attentionCount: 0,
      isCurrent: agent.isCurrentProject,
      primaryWorkspaceId: agent.workspaceId
    }
    pRow.agentCount += 1
    if (agent.state === 'working') pRow.workingCount += 1
    if (agent.state === 'waiting' || agent.state === 'blocked') pRow.attentionCount += 1
    if (!pRow.primaryWorkspaceId && agent.workspaceId) pRow.primaryWorkspaceId = agent.workspaceId
    projMap.set(pKey, pRow)
  }

  const workspaces = [...wsMap.values()]
    .filter((w) => w.agentCount > 0 || w.isCurrent)
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return b.agentCount - a.agentCount
    })

  const projects = [...projMap.values()]
    .filter((p) => p.agentCount > 0 || p.isCurrent)
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return b.agentCount - a.agentCount
    })

  const workingCount = agents.filter((a) => a.state === 'working').length
  const attentionCount = agents.filter((a) => a.state === 'blocked' || a.state === 'waiting').length
  const usage = await usagePromise

  return {
    focusedWorkspaceId,
    focusedWorkspaceName,
    focusedProjectId,
    focusedProjectName,
    focusedBranch,
    agents,
    projects,
    workspaces,
    coverage: {
      scanned: Math.max(0, workspaceTargets.length - missed),
      total: wsResult?.workspaces.length ?? workspaceTargets.length,
      partial: !!missed || !wsResult || !!wsResult.truncated || !!wsResult.statusTruncated || workspaceTargets.length < wsResult.workspaces.length
    },
    totalCount: agents.length,
    workingCount,
    attentionCount,
    activities,
    usage,
    updatedAt: Date.now()
  }
}

/** 同步更新左下角状态栏徽标 */
async function syncStatusBar(orca: OrcaWorkerApi, snapshot: RosterSnapshot): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  let text = '极光雪猫'
  let tone: 'neutral' | 'accent' | 'warning' = 'neutral'
  if (snapshot.attentionCount > 0) {
    text = `极光雪猫 · ${snapshot.attentionCount} 举爪等你`
    tone = 'warning'
  } else if (snapshot.workingCount > 0) {
    text = `极光雪猫 · ${snapshot.workingCount} 只在敲代码`
    tone = 'accent'
  } else {
    text = '极光雪猫 · 暖炉打盹'
  }
  await orca.host
    .call('statusBar.update', {
      id: 'aurora-cat-entry',
      text,
      tone,
      tooltip: `极光猫猫工作室 · ${snapshot.workingCount} 干活 / ${snapshot.totalCount} 只驻场 (⌘⌥C)`
    })
    .catch(() => undefined)
}

/** 通过 appearance.apply 联动切换Orca 的界面与终端主题 */
async function applyAuroraTheme(
  orca: OrcaWorkerApi,
  variant: ThemeVariant
): Promise<{ ok: boolean; message: string }> {
  if (!orca.host.has('appearance.read') || !orca.host.has('appearance.apply')) {
    return { ok: false, message: '当前 Orca 版本不支持插件一键切主题，请在设置 → 外观中选择' }
  }

  const appId = `aurora-cat-${variant}`
  const terminalId = `aurora-cat-terminal-${variant}`
  const label = themeLabels[variant]

  try {
    const { revision } = await orca.host.call('appearance.read')
    try {
      await orca.host.call('appearance.apply', {
        expectedRevision: revision,
        app: appId,
        terminal: terminalId
      })
      return { ok: true, message: `已全套切换至「极光雪猫 · ${label}」` }
    } catch (firstErr) {
      const appFile = path.join(PLUGIN_ROOT, 'themes', `aurora-cat-${variant}.json`)
      const termFile = path.join(PLUGIN_ROOT, 'terminal', `aurora-cat-${variant}.json`)
      const [appJson, termJson] = await Promise.all([
        fs.readFile(appFile, 'utf8'),
        fs.readFile(termFile, 'utf8')
      ])
      const fresh = await orca.host.call('appearance.read')
      await orca.host.call('appearance.apply', {
        expectedRevision: fresh.revision,
        app: appJson,
        terminal: termJson
      })
      orca.log(`appearance.apply 降级 JSON 模式成功（首次返回: ${String(firstErr)}）`)
      return { ok: true, message: `已全套切换至「极光雪猫 · ${label}」` }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    orca.log(`切换全局主题失败: ${reason}`)
    return { ok: false, message: `已切换工作室光影（全局主题可在设置 → 外观选择「极光雪猫」）` }
  }
}

/** 打开右侧极光雪猫工作室面板 */
async function openStagePanel(orca: OrcaWorkerApi): Promise<void> {
  const cliBin = process.env.ORCA_CLI_COMMAND || 'orca'
  try {
    await execFileAsync(cliBin, ['plugin', 'open', 'local.aurora-cat-studio', '--panel', 'stage', '--json'], {
      timeout: 4000
    })
    return
  } catch {
    // 退化为切换右侧栏
  }
  if (orca.host.has('commands.run')) {
    await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
  }
}

/** Worker 激活主入口（默认导出） */
export default function activate(orca: OrcaWorkerApi): void {
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let hasBootstrapped = false
  let postedAt = 0
  let prevStates = new Map<string, RosterAgentItem['state']>()
  let activities: StageActivityItem[] = []
  let cachedUsage: UsageSummary | null = null
  const titles = new Map<string, string>()
  let cachedUsageAt = 0
  let usageRefreshInFlight: Promise<UsageSummary> | null = null
  /** 反重力日志按文件维度的内存增量缓存（仅在文件变更时读取新增部分） */
  const agyFileCache = new Map<string, AgyFileCacheEntry>()

  /** 判断两次 Token 汇总的关键指标是否发生变化，用于决定后台算完后是否推送面板刷新 */
  const hasUsageChanged = (prev: UsageSummary | null, next: UsageSummary): boolean => {
    if (!prev) return true
    if (
      prev.available !== next.available ||
      prev.partial !== next.partial ||
      prev.dailyTokens.some((value, i) => value !== next.dailyTokens[i]) ||
      prev.weekTokens !== next.weekTokens ||
      prev.totalSessions7d !== next.totalSessions7d ||
      prev.providers.length !== next.providers.length
    ) {
      return true
    }
    return prev.providers.some((p, idx) => {
      const n = next.providers[idx]
      return (
        !n ||
        p.agentKind !== n.agentKind ||
        p.todayTokens !== n.todayTokens ||
        p.weekTokens !== n.weekTokens ||
        p.runningCount !== n.runningCount ||
        p.cacheReadTokens !== n.cacheReadTokens
      )
    })
  }

  /** 启动一次去重的 Token 汇总采集 */
  const runUsageRefresh = (notifyPanelWhenChanged: boolean): Promise<UsageSummary> => {
    if (usageRefreshInFlight) return usageRefreshInFlight
    const prev = cachedUsage
    usageRefreshInFlight = collectUsageSummary(orca, agyFileCache, titles)
      .then((fresh) => {
        cachedUsage = fresh
        cachedUsageAt = Date.now()
        if (notifyPanelWhenChanged && hasUsageChanged(prev, fresh)) {
          schedulePush()
        }
        return fresh
      })
      .finally(() => {
        usageRefreshInFlight = null
      })
    return usageRefreshInFlight
  }

  /**
   * 获取带 20 秒缓存的 Token 统计：
   * - 命中缓存直接返回；
   * - 已有旧结果但缓存过期时，先立即返回旧值并在后台增量刷新，避免阻塞面板渲染与猫猫动画；
   * - 首次冷启动时等待初次统计完成。
   */
  const getUsageWithCache = async (): Promise<UsageSummary> => {
    const now = Date.now()
    if (cachedUsage && now - cachedUsageAt < USAGE_CACHE_TTL_MS) {
      return cachedUsage
    }
    if (cachedUsage) {
      void runUsageRefresh(true).catch(() => undefined)
      return cachedUsage
    }
    return runUsageRefresh(false)
  }

  /** 采集快照并对比状态跃迁，沉淀有温度的小战报动态 */
  const collect = async (): Promise<RosterSnapshot> => {
    const usage = await getUsageWithCache()
    const rawSnap = await collectRosterSnapshot(orca, activities, usage, titles)
    const nextStates = new Map<string, RosterAgentItem['state']>()
    for (const item of rawSnap.agents) {
      nextStates.set(item.id, item.state)
    }

    let freshEvents: StageActivityItem[] = []
    if (hasBootstrapped) {
      freshEvents = diffRosterActivities(prevStates, rawSnap.agents, rawSnap.updatedAt)
      if (rawSnap.coverage?.partial) freshEvents = freshEvents.filter(ev => ev.kind !== 'all_done')
      if (freshEvents.length > 0) {
        activities = [...freshEvents.slice().reverse(), ...activities].slice(0, MAX_ACTIVITIES)
      }
    } else {
      hasBootstrapped = true
    }
    prevStates = nextStates

    const snapshot: RosterSnapshot = {
      ...rawSnap,
      activities: [...activities]
    }
    void syncStatusBar(orca, snapshot)

    if (freshEvents.length > 0) {
      const highlight =
        freshEvents.find((ev) => ev.kind === 'attention') ||
        freshEvents.find((ev) => ev.kind === 'all_done') ||
        freshEvents[freshEvents.length - 1]
      if (highlight) {
        // 先推快照，保证新增的猫已入场，再显示对应的求助气泡。
        postedAt = snapshot.updatedAt
        orca.panels.post('roster.changed', snapshot)
        orca.panels.post('roster.activity', highlight)
      }
    }

    return snapshot
  }

  // 推送和面板同时请求时复用正在进行的采集，防止状态被较旧的快照覆盖。
  let pending: Promise<RosterSnapshot> | null = null
  const refreshSnapshot = () => {
    pending ??= collect().finally(() => { pending = null })
    return pending
  }

  /** 250ms 防抖推送最新看板状态，避免事件风暴 */
  const schedulePush = () => {
    if (pushTimer) clearTimeout(pushTimer)
    pushTimer = setTimeout(async () => {
      pushTimer = null
      if (pending) await pending.catch(() => null)
      const snap = await refreshSnapshot().catch(() => null)
      if (!snap) return
      if (postedAt !== snap.updatedAt) orca.panels.post('roster.changed', snap)
    }, 250)
  }

  // 启动时预热一次状态基线与状态栏计数
  void refreshSnapshot().catch(() => undefined)

  // 订阅工作区与 Agent 状态变更事件
  orca.events.on('workspace.changed', () => schedulePush())
  orca.events.on('agent.status.changed', () => schedulePush())

  // 注册快捷命令：打开工作室舞台
  orca.commands.register('aurora-cat.open', async () => {
    await openStagePanel(orca)
    return '已打开极光猫猫工作室'
  })

  // 注册快捷命令：在当前系列内切换明暗，自动模式沿用原来的极夜入口
  orca.commands.register('aurora-cat.toggleMode', async () => {
    const prefs = await loadPrefs(orca)
    const nextVariant = isTheme(prefs.mode)
      ? ({ day: 'night', night: 'day', veil: 'moon', moon: 'veil' } as const)[prefs.mode]
      : 'night'
    const updated: StagePrefs = { ...prefs, mode: nextVariant }
    await orca.storage.set(PREFS_KEY, updated)
    const res = await applyAuroraTheme(orca, nextVariant)
    orca.panels.post('stage.modeSynced', { variant: nextVariant })
    return res.message
  })

  // 面板请求 1：获取 Agent 实时看板快照与 Token 统计
  orca.panels.handle('roster.snapshot', async () => refreshSnapshot())
  // 仅在面板打开机器人视图时查询，不把主管或执行猫再次计入项目统计。
  orca.panels.handle('roster.bots', async (input) => {
    const team = await readTeam(input?.quick === true, input?.groups === true)
    if (!team) return null
    const { rows, partial } = team
    const agents = rows.map(({ engine, ...row }): RosterAgentItem => ({
      ...row, agent: formatAgentDisplay(engine), agentKind: resolveAgentKind(engine),
      terminalId: null, projectId: null, projectName: '', branch: null,
      title: row.botName, workspaceName: row.botName, isCurrentProject: false, isCurrentWorkspace: false
    }))
    return { agents, partial, groups: team.groups }
  })

  // 面板请求 2：读取偏好
  orca.panels.handle('stage.prefs.get', async () => loadPrefs(orca))

  // 面板请求 3：保存偏好
  orca.panels.handle('stage.prefs.set', async (input) => {
    const current = await loadPrefs(orca)
    const next: StagePrefs = {
      ...current,
      ...(input && typeof input === 'object' ? input : {})
    }
    await orca.storage.set(PREFS_KEY, next)
    return next
  })

  // 面板请求 4：一键联动切换Orca 四套主题
  orca.panels.handle('stage.applyTheme', async (input) => {
    if (!isTheme(input?.variant)) return { ok: false, message: '不支持的主题' }
    return applyAuroraTheme(orca, input.variant)
  })

  // 面板请求 5：跳转对应工作区
  orca.panels.handle('stage.openWorkspace', async (input) => {
    if (!input?.workspaceId || !orca.host.has('workspace.open')) {
      return { ok: false }
    }
    const opened = await orca.host.call('workspace.open', { workspaceId: input.workspaceId }).catch(() => null)
    return { ok: !!opened?.opened }
  })

  // 面板请求 6：点击小猫角色直接聚焦其终端（失败时优雅回退到打开工作区）
  orca.panels.handle('stage.focusAgent', async (input) => {
    if (input?.terminalId && orca.host.has('terminal.focus')) {
      const res = await orca.host
        .call('terminal.focus', { terminalId: input.terminalId })
        .catch(() => null)
      if (res?.focused) return { ok: true }
    }
    if (input?.workspaceId && orca.host.has('workspace.open')) {
      const opened = await orca.host.call('workspace.open', { workspaceId: input.workspaceId }).catch(() => null)
      return { ok: !!opened?.opened }
    }
    return { ok: false }
  })
}
