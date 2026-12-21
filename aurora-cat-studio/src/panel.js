/**
 * 极光猫猫工作室 · 2.5D 活世界监控台主控制器
 * 负责连接 Orca Worker 实时数据与 2.5D 工作室引擎，驱动四象限 HUD 渲染、
 * 每秒脉搏计时、本机真实 Token 看板、满员 DEMO 演示模式，以及昼夜全局主题联动。
 */

import { nickname, personality, splitFloors } from './cat-life.js'
import { groupSections } from './group-view.js'
import { showInsights } from './insights.js'
import { CAT_PROFILES, createStudioWorld, renderCatAvatarSvg } from './studio-world.js'

const LONG_WORK_MS = 5 * 60 * 1000
const LONG_WAIT_MS = 2 * 60 * 1000

/** 前端主状态 */
const state = {
  hostScheme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  prefs: {
    mode: 'auto',
    effect: 'snow',
    density: 'normal',
    scope: 'project',
    collapsed: false,
    activityOpen: false,
    quality: 'balanced', pins: [], notes: {}, autoFocus: false,
    demoMode: false
  },
  floor: 0,
  outside: false,
  floors: [[]],
  snapshot: null,
  team: null,
  foldedTeams: new Set(),
  foldedRooms: new Set(),
  rooms: [],
  highlightedRoom: null,
  selectedCat: null,
  compactTab: 'roster',
  folded: {
    roster: false,
    usage: false,
    activity: false
  }
}

/** DOM 引用 */
const els = {
  stageRoot: document.getElementById('stageRoot'),
  canvas: document.getElementById('worldCanvas'),
  focusedProjectBadge: document.getElementById('focusedProjectBadge'),
  moodBadge: document.getElementById('moodBadge'),
  agentCountBadge: document.getElementById('agentCountBadge'),
  rosterBody: document.getElementById('rosterBody'),
  rosterList: document.getElementById('rosterList'),
  workspaceList: document.getElementById('workspaceList'),
  usageHeadSummary: document.getElementById('usageHeadSummary'),
  usageBody: document.getElementById('usageBody'),
  providerList: document.getElementById('providerList'),
  todayTokensVal: document.getElementById('todayTokensVal'),
  weekTokensVal: document.getElementById('weekTokensVal'),
  usageFootnote: document.getElementById('usageFootnote'),
  activityCountBadge: document.getElementById('activityCountBadge'),
  activityBody: document.getElementById('activityBody'),
  activityList: document.getElementById('activityList'),
  liveFooterText: document.getElementById('liveFooterText'),
  effectCycleBtn: document.getElementById('effectCycleBtn'),
  demoBtn: document.getElementById('demoBtn'),
  zoomOutBtn: document.getElementById('zoomOutBtn'),
  zoomInBtn: document.getElementById('zoomInBtn'),
  zoomFitBtn: document.getElementById('zoomFitBtn'),
  zoomResetBtn: document.getElementById('zoomResetBtn'),
  zoomPercent: document.getElementById('zoomPercent'),
  selectedCatBar: document.getElementById('selectedCatBar'),
  selectedCatInfo: document.getElementById('selectedCatInfo'),
  focusTerminalBtn: document.getElementById('focusTerminalBtn'),
  compactTabs: document.getElementById('compactTabs'),
  compactCollapseBtn: document.getElementById('compactCollapseBtn'),
  toastEl: document.getElementById('toastEl'),
  toastText: document.getElementById('toastText'),
  liveAnnouncer: document.getElementById('liveAnnouncer')
}

const byId = id => document.getElementById(id)
const desk = byId('desk')
const body = byId('deskBody')
const waiting = cat => cat.state === 'waiting' || cat.state === 'blocked'
const task = cat => state.prefs.notes[cat.id] || cat.taskTitle || (cat.title !== cat.agent && cat.title) || cat.workspaceName
const effects = { snow: '飘雪', rain: '细雨', storm: '暴雪', stardust: '星尘', aurora: '极光', off: '晴空' }
let period = ''
let toastTimer = null
let demoTimer = null
let demoSnapshot = null
const nudgedStateKeys = new Set()

/** HTML 严格转义 */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 计算当前解析后的昼夜主题（day / night） */
function localLight() {
  if (state.prefs.mode !== 'clock') return ''
  const hour = new Date().getHours()
  return hour < 6 || hour >= 23 ? 'late' : hour < 9 ? 'dawn' : hour < 17 ? 'day' : hour < 19 ? 'dusk' : 'night'
}

function getResolvedTheme() {
  if (period) return period === 'late' || period === 'night' ? 'night' : 'day'
  if (state.prefs.mode === 'day' || state.prefs.mode === 'moon') return 'day'
  if (state.prefs.mode === 'night' || state.prefs.mode === 'veil') return 'night'
  return state.hostScheme === 'dark' ? 'night' : 'day'
}

/** 格式化 Token 数值（如 14.4M / 820K / 4,210） */
function formatTokens(n) {
  if (!n || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return Math.round(n).toLocaleString('en-US')
}

/** 格式化经过时长（02:18 / 1h05m） */
function formatElapsed(startedAt, now = Date.now()) {
  if (!startedAt || startedAt <= 0) return ''
  const diffSec = Math.max(0, Math.floor((now - startedAt) / 1000))
  const hours = Math.floor(diffSec / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  const secs = diffSec % 60
  if (hours > 0) return `${hours}h${String(mins).padStart(2, '0')}m`
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/** 格式化 HH:mm 时间点 */
function formatClock(timestamp) {
  if (!timestamp) return ''
  const d = new Date(timestamp)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 展示顶部轻量 Toast 提示 */
function showToast(message) {
  if (!els.toastEl) return
  els.toastText.textContent = message
  if (typeof els.toastEl.showPopover === 'function') {
    try {
      if (els.toastEl.matches(':popover-open')) els.toastEl.hidePopover()
      els.toastEl.showPopover()
    } catch {
      els.toastEl.style.display = 'block'
    }
  } else {
    els.toastEl.style.display = 'block'
  }
  if (els.liveAnnouncer) els.liveAnnouncer.textContent = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (typeof els.toastEl.hidePopover === 'function') {
      try {
        if (els.toastEl.matches(':popover-open')) els.toastEl.hidePopover()
      } catch {
        els.toastEl.style.display = 'none'
      }
    } else {
      els.toastEl.style.display = 'none'
    }
  }, 2400)
}

/** 构建满员 6 品种猫猫工作室 DEMO 演示快照 */
function createDemoSnapshot() {
  const now = Date.now()
  return {
    focusedWorkspaceId: 'demo-main',
    focusedWorkspaceName: 'main',
    focusedProjectId: 'proj-antigravity',
    focusedProjectName: 'antigravity-plugin',
    focusedBranch: 'main',
    agents: [
      {
        id: 'demo:1',
        terminalId: null,
        workspaceId: 'demo-main',
        workspaceName: 'main',
        projectId: 'proj-antigravity',
        projectName: 'antigravity-plugin',
        branch: 'main',
        agent: '反重力',
        agentKind: 'antigravity',
        title: '雪猫主程',
        taskTitle: '重构 2.5D 猫猫工作室引擎',
        state: 'working',
        stateStartedAt: now - 142_000,
        isCurrentWorkspace: true,
        isCurrentProject: true
      },
      {
        id: 'demo:2',
        terminalId: null,
        workspaceId: 'demo-main',
        workspaceName: 'main',
        projectId: 'proj-antigravity',
        projectName: 'antigravity-plugin',
        branch: 'main',
        agent: 'Codex',
        agentKind: 'codex',
        title: '橘猫极客',
        taskTitle: '补齐单元测试与类型校验',
        state: 'working',
        stateStartedAt: now - 58_000,
        isCurrentWorkspace: true,
        isCurrentProject: true
      },
      {
        id: 'demo:3',
        terminalId: null,
        workspaceId: 'demo-mac',
        workspaceName: 'MAC插件',
        projectId: 'proj-mac',
        projectName: 'MAC插件',
        branch: 'feat/ui',
        agent: 'Claude',
        agentKind: 'claude',
        title: '暹罗顾问',
        taskTitle: '确认发布清单与权限审批',
        state: 'waiting',
        stateStartedAt: now - 34_000,
        isCurrentWorkspace: false,
        isCurrentProject: false
      },
      {
        id: 'demo:4',
        terminalId: null,
        workspaceId: 'demo-mac',
        workspaceName: 'MAC插件',
        projectId: 'proj-mac',
        projectName: 'MAC插件',
        branch: 'feat/ui',
        agent: 'Gemini',
        agentKind: 'gemini',
        title: '星蓝英短',
        taskTitle: null,
        state: 'done',
        stateStartedAt: now - 420_000,
        isCurrentWorkspace: false,
        isCurrentProject: false
      },
      {
        id: 'demo:5',
        terminalId: null,
        workspaceId: 'demo-lab',
        workspaceName: '大聪明',
        projectId: 'proj-lab',
        projectName: '大聪明',
        branch: 'dev',
        agent: 'Grok',
        agentKind: 'grok',
        title: '暗夜黑猫',
        taskTitle: null,
        state: 'done',
        stateStartedAt: now - 810_000,
        isCurrentWorkspace: false,
        isCurrentProject: false
      },
      {
        id: 'demo:6',
        terminalId: null,
        workspaceId: 'demo-main',
        workspaceName: 'main',
        projectId: 'proj-antigravity',
        projectName: 'antigravity-plugin',
        branch: 'main',
        agent: 'Cursor',
        agentKind: 'cursor',
        title: '三花猫',
        taskTitle: null,
        state: 'done',
        stateStartedAt: now - 1_120_000,
        isCurrentWorkspace: true,
        isCurrentProject: true
      }
    ],
    projects: [
      { id: 'proj-antigravity', name: 'antigravity-plugin', agentCount: 3, workingCount: 2, attentionCount: 0, isCurrent: true, primaryWorkspaceId: 'demo-main' },
      { id: 'proj-mac', name: 'MAC插件', agentCount: 2, workingCount: 0, attentionCount: 1, isCurrent: false, primaryWorkspaceId: 'demo-mac' },
      { id: 'proj-lab', name: '大聪明', agentCount: 1, workingCount: 0, attentionCount: 0, isCurrent: false, primaryWorkspaceId: 'demo-lab' }
    ],
    workspaces: [
      { id: 'demo-main', name: 'main', projectId: 'proj-antigravity', projectName: 'antigravity-plugin', branch: 'main', agentCount: 3, workingCount: 2, attentionCount: 0, isCurrent: true, isCurrentProject: true },
      { id: 'demo-mac', name: 'MAC插件', projectId: 'proj-mac', projectName: 'MAC插件', branch: 'feat/ui', agentCount: 2, workingCount: 0, attentionCount: 1, isCurrent: false, isCurrentProject: false },
      { id: 'demo-lab', name: '大聪明', projectId: 'proj-lab', projectName: '大聪明', branch: 'dev', agentCount: 1, workingCount: 0, attentionCount: 0, isCurrent: false, isCurrentProject: false }
    ],
    totalCount: 6,
    workingCount: 2,
    attentionCount: 1,
    activities: [
      { id: 'da1', at: now - 25_000, kind: 'attention', agent: 'Claude', agentKind: 'claude', workspaceName: 'MAC插件', workspaceId: 'demo-mac', terminalId: null, text: 'Claude 在 MAC插件 举爪等你批示' },
      { id: 'da2', at: now - 58_000, kind: 'started', agent: 'Codex', agentKind: 'codex', workspaceName: 'main', workspaceId: 'demo-main', terminalId: null, text: 'Codex 跑到工位开始干活 (main)' },
      { id: 'da3', at: now - 142_000, kind: 'started', agent: '反重力', agentKind: 'antigravity', workspaceName: 'main', workspaceId: 'demo-main', terminalId: null, text: '反重力 跑到工位开始干活 (main)' },
      { id: 'da4', at: now - 420_000, kind: 'done', agent: 'Gemini', agentKind: 'gemini', workspaceName: 'MAC插件', workspaceId: 'demo-mac', terminalId: null, text: 'Gemini 完成了 MAC插件，去休息区摸鱼啦' },
      { id: 'da5', at: now - 810_000, kind: 'done', agent: 'Grok', agentKind: 'grok', workspaceName: '大聪明', workspaceId: 'demo-lab', terminalId: null, text: 'Grok 完成了 大聪明，去茶水间喝热可可啦' }
    ],
    usage: {
      available: true,
      todayTokens: 14_400_000,
      weekTokens: 58_200_000,
      dailyTokens: [3200000, 8700000, 4400000, 6500000, 13700000, 7300000, 14400000],
      totalSessions7d: 26,
      providers: [
        { agentKind: 'antigravity', label: '反重力', todayTokens: 7_200_000, weekTokens: 29_800_000, sessions7d: 12, runningCount: 1, sharePct: 51, todayCacheReadTokens: 6_100_000, cacheReadTokens: 25_400_000 },
        { agentKind: 'codex', label: 'Codex', todayTokens: 5_100_000, weekTokens: 19_400_000, sessions7d: 9, runningCount: 1, sharePct: 33 },
        { agentKind: 'claude', label: 'Claude', todayTokens: 2_100_000, weekTokens: 9_000_000, sessions7d: 5, runningCount: 1, sharePct: 16 }
      ],
      updatedAt: now
    },
    updatedAt: now
  }
}

/** 演示模式下定时随机让某只猫猫切换干活/摸鱼，展示完整走动寻路生命力 */
function stepDemoSimulation() {
  if (!state.prefs.demoMode || !demoSnapshot || document.visibilityState === 'hidden') return
  const now = Date.now()
  const idx = Math.floor(Math.random() * demoSnapshot.agents.length)
  const target = demoSnapshot.agents[idx]
  const cycle = ['working', 'done', 'waiting']
  const nextState = cycle[(cycle.indexOf(target.state) + 1) % cycle.length]
  target.state = nextState
  target.stateStartedAt = now

  const evKind = nextState === 'working' ? 'started' : nextState === 'waiting' ? 'attention' : 'done'
  const evText =
    nextState === 'working'
      ? `${target.agent} 跑到工位开始干活 (${target.workspaceName})`
      : nextState === 'waiting'
        ? `${target.agent} 在 ${target.workspaceName} 举爪等你批示`
        : `${target.agent} 搞定收工，去休息区摸鱼啦`

  demoSnapshot.activities.unshift({
    id: `demo-ev-${now}`,
    at: now,
    kind: evKind,
    agentId: target.id,
    agent: target.agent,
    agentKind: target.agentKind,
    workspaceName: target.workspaceName,
    workspaceId: target.workspaceId,
    terminalId: null,
    text: evText
  })
  demoSnapshot.activities = demoSnapshot.activities.slice(0, 12)
  demoSnapshot.workingCount = demoSnapshot.agents.filter((a) => a.state === 'working').length
  demoSnapshot.attentionCount = demoSnapshot.agents.filter((a) => a.state === 'waiting' || a.state === 'blocked').length
  renderAll()
  world.triggerCatBubble(target.id, evText, evKind === 'attention' ? 'attention' : evKind === 'done' ? 'celebrate' : 'calm', 3800, evKind === 'done')
}

const inGroups = () => !state.prefs.demoMode && state.prefs.scope === 'groups'
const inTeam = () => inGroups() || (!state.prefs.demoMode && state.prefs.scope === 'bots')
const isLeader = cat => cat.id === cat.leaderId
const canJumpTo = cat => Boolean(cat.terminalId || (cat.workspaceId && !cat.isCurrentWorkspace))

// 仅可见的机器人视图发起查询，合并同时到达的事件，避免每次状态推送都启动 CLI。
let teamRequest = 0
let teamPending = false
let lastTeamRead = 0
async function refreshTeam(force = false, quick = false) {
  if (!inTeam() || (document.hidden && !force) || (teamPending && !force) || (!force && !quick && Date.now() - lastTeamRead < 10000)) return
  const request = ++teamRequest
  teamPending = true
  try {
    const team = await window.orca.plugin.request('roster.bots', { quick, groups: inGroups() })
    if (!team || request !== teamRequest) return
    lastTeamRead = Date.now()
    state.team = team
    if (inGroups()) {
      // 删除群后同步清理其折叠记录；同名新群使用新 ID，默认展开。
      const live = new Set(['free', 'unknown', ...(team.groups || []).map(g => g.id)])
      for (const id of state.foldedRooms) if (!live.has(id)) state.foldedRooms.delete(id)
      for (const key of state.foldedTeams) if (!key.startsWith(':') && !live.has(key.split(':')[0])) state.foldedTeams.delete(key)
    }
  } catch {
    if (request !== teamRequest || (quick && !inGroups())) return
    state.team = { agents: [], error: true }
  } finally {
    if (request === teamRequest) teamPending = false
  }
  if (inTeam()) renderAll()
}

/** 获取当前应展示的有效快照（真实数据或 DEMO 数据） */
function getActiveSnapshot() {
  if (state.prefs.demoMode) {
    if (!demoSnapshot) demoSnapshot = createDemoSnapshot()
    return demoSnapshot
  }
  if (!inTeam() || !state.snapshot) return state.snapshot
  // 花名册、场景和任务板共用同一组猫，算力仍沿用全局统计。
  const agents = state.team?.agents || []
  const homes = new Set(agents.filter(isLeader).map(cat => cat.workspaceId))
  return { ...state.snapshot, agents, coverage: null,
    activities: state.snapshot.activities.filter(ev => homes.has(ev.workspaceId)) }
}

/** 信息卡位置与尺寸用于镜头适配，窄屏花名册使用实际抽屉边界。 */
const rosterHud = els.stageRoot.querySelector('.hud-top-left')
const usageHud = els.stageRoot.querySelector('.hud-top-right')
const activityHud = els.stageRoot.querySelector('.hud-bottom-left')
const rosterDrawer = rosterHud.querySelector('.hud-roster-card')
const compactDrawers = { roster: rosterDrawer, usage: usageHud, activity: activityHud }

/** 初始化 2.5D 极光猫猫工作室世界引擎 */
const world = createStudioWorld(els.canvas, {
  getHudBounds(isWide) {
    const stage = els.stageRoot.getBoundingClientRect()
    if (!isWide) {
      const drawer = compactDrawers[state.compactTab]?.getBoundingClientRect()
      return { drawerTop: drawer?.height ? drawer.top - stage.top - 10 : stage.height }
    }
    const roster = rosterHud.getBoundingClientRect()
    const usage = usageHud.getBoundingClientRect()
    return {
      leftEdge: roster.right - stage.left,
      leftBottom: roster.bottom - stage.top,
      rightEdge: usage.left - stage.left,
      rightBottom: usage.bottom - stage.top
    }
  },
  onZoomChange(pct) {
    els.zoomPercent.textContent = `${pct}%`
  },
  onServer() { openInsights() },
  onCatSelect(cat) {
    state.highlightedRoom = null
    state.selectedCat = getActiveSnapshot()?.agents.find(a => a.id === cat?.id) ?? null
    renderSelectedCatBar()
    renderRosterSelection()
  },
  onCatOpen(cat) {
    void focusCatTerminal(cat)
  }
})

// 窄屏抽屉切换或信息卡高度变化时，重新给自动镜头安排可见区域。
const hudObserver = new ResizeObserver(() => world.refreshFit())
for (const element of [rosterHud, rosterDrawer, usageHud, activityHud]) hudObserver.observe(element)

/** 点击直达某只小猫对应的终端或工作区 */
async function focusCatTerminal(cat) {
  if (!cat) return
  if (!cat.workspaceId && !cat.terminalId) return
  if (state.prefs.demoMode) {
    showToast(`演示模式：${cat.agent}（${cat.workspaceName}）正在卖力演出中 🐾`)
    return
  }
  const result = await window.orca?.plugin
    ?.request('stage.focusAgent', {
      terminalId: cat.terminalId || null,
      workspaceId: cat.workspaceId || null
    })
    .catch(() => undefined)
  if (!result?.ok) showToast('无法定位，请确认终端或工作区仍然打开')
}

/** 渲染底部选中猫猫快捷条 */
function renderSelectedCatBar() {
  const cat = state.selectedCat
  syncHighlights()
  if (!cat) {
    els.selectedCatBar.hidden = true
    return
  }
  const status = cat.state === 'working' ? '工作中' : waiting(cat) ? '等你批示' : '已收工'
  const detail = cat.directoryLinked ? ['AGY CLI · 目录关联 · ' + cat.botName] : cat.leaderId
    ? [isLeader(cat) ? '主管 · 直属执行猫 ' + cat.reportCount : '执行猫 · 主管 ' + cat.botName]
    : [cat.projectName, cat.workspaceName, cat.branch].filter(Boolean)
  if (inGroups() && state.team?.groups) {
    const names = state.team.groups.filter(g => isLeader(cat) ? g.leaderIds.includes(cat.id) : g.id === cat.sourceGroupId)
    detail.push(names.map(g => g.name).join('、') || (isLeader(cat) ? '未加入群组' : '来源群未确认'))
  }
  if (cat.workerSpace) detail.push('工作区 ' + cat.workerSpace)
  els.selectedCatInfo.innerHTML = `<strong>${escapeHtml(task(cat))}</strong>
    <span>${escapeHtml(nickname(cat))} · ${escapeHtml(cat.agent)} · ${personality(cat)[1]} · ${status}
    <time class="pulse-elapsed" data-started-at="${Number(cat.stateStartedAt)}">${formatElapsed(cat.stateStartedAt)}</time></span>
    <span>${escapeHtml([...new Set(detail)].join(' / '))}</span>`
  els.selectedCatInfo.title = task(cat)
  byId('pinBtn').textContent = state.prefs.pins.includes(cat.id) ? '取消置顶' : '置顶'
  // 仅在具备终端标识或处于其他工作区时显示跳转按钮，避免在当前工作区原地点击无反应
  const canJump = !state.prefs.demoMode && canJumpTo(cat)
  els.focusTerminalBtn.hidden = !canJump
  els.focusTerminalBtn.textContent = cat.terminalId ? '打开终端 ↗' : '切换工作区 ↗'
  els.selectedCatBar.hidden = false
}

/** 同步左侧花名册高亮状态 */
function renderRosterSelection() {
  const selId = state.selectedCat?.id || null
  els.rosterList.querySelectorAll('.roster-item').forEach((node) => {
    node.classList.toggle('is-selected', node.dataset.agentId === selId)
  })
}

/** 根据当前监控范围（本项目 / 全部）筛选可见的猫猫列表 */
function getScopedAgents(snap) {
  const all = snap?.agents || []
  if (state.prefs.demoMode || inTeam() || state.prefs.scope === 'all') return all
  // 默认跟随当前聚焦项目
  const inProject = all.filter((a) => a.isCurrentProject)
  if (inProject.length > 0 || snap?.focusedProjectId) return inProject
  return all.filter((a) => a.isCurrentWorkspace)
}

/** 渲染控制条、昼夜主题、范围按钮与窄屏抽屉态 */
function renderControls() {
  period = localLight()
  const theme = getResolvedTheme()
  const used = getActiveSnapshot()?.usage?.todayTokens ?? 0
  world.configure(state.prefs, period, used)
  els.stageRoot.dataset.quality = state.prefs.quality
  els.stageRoot.dataset.theme = theme
  els.stageRoot.dataset.skin = state.prefs.mode
  els.stageRoot.dataset.compactTab = state.compactTab
  world.setTheme(theme)
  world.setSnowMode(state.prefs.effect)

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    const selected = btn.dataset.mode === state.prefs.mode
    btn.classList.toggle('is-active', selected)
    btn.setAttribute('aria-pressed', String(selected))
  })

  const effectiveScope = state.prefs.demoMode ? 'all' : inTeam() ? state.prefs.scope : state.prefs.scope === 'all' ? 'all' : 'project'
  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.scope === effectiveScope)
    btn.setAttribute('aria-pressed', String(btn.dataset.scope === effectiveScope))
    btn.disabled = state.prefs.demoMode
  })

  els.effectCycleBtn.textContent = effects[state.prefs.effect]
  els.effectCycleBtn.classList.toggle('is-active', state.prefs.effect !== 'off')
  els.demoBtn.classList.toggle('is-active', Boolean(state.prefs.demoMode))

  // 窄屏 Tab 高亮与收起按钮文案
  els.compactTabs.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === state.compactTab
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-selected', String(active))
  })
  els.compactCollapseBtn.textContent = state.compactTab === 'none' ? '展开' : '收起'
}

/** 渲染左上猫猫花名册 + 项目切换列表 */
function renderRosterAndWorkspaces(snap) {
  const agents = getScopedAgents(snap)
  const projects = snap?.projects || []
  const now = Date.now()
  const isAllScope = state.prefs.demoMode || state.prefs.scope === 'all'

  // 顶部品牌条与 2.5D 工作室后墙门牌实时同步当前所属项目
  const team = inTeam()
  const rooms = inGroups() ? state.team?.groups : null
  state.rooms = []
  const summary = byId('botSummary')
  summary.hidden = !team
  els.workspaceList.parentElement.hidden = team
  if (team) {
    const leads = agents.filter(isLeader).length
    const linked = agents.filter(a => a.directoryLinked).length
    summary.title = '目录关联表示 AGY 在该机器人目录运行，不代表已确认派发。空闲后保留 30 分钟。'
    summary.textContent = !state.team ? '正在查找机器人…' : state.team.error ? '读取失败，稍后自动重试'
      : `主管 ${leads} · 直属 ${agents.length - leads - linked} · AGY ${linked}` + (state.team.partial ? ' · 数据不完整' : '')
  }
  if (inGroups() && state.team && !state.team.error) {
    summary.textContent = rooms ? rooms.length + ' 群 · ' + summary.textContent
      : '群组读取失败 · 暂时显示机器人'
  }
  const projectLabel = rooms ? '群组工作室' : team ? '机器人工作室' : state.prefs.demoMode
    ? '演示全员工作室'
    : isAllScope
      ? '全部项目总览'
      : snap?.focusedProjectName || snap?.focusedWorkspaceName || '猫猫工作室'
  if (els.focusedProjectBadge) {
    els.focusedProjectBadge.textContent = projectLabel
    els.focusedProjectBadge.title = projectLabel
  }
  world.setStudioTitle(projectLabel)

  els.agentCountBadge.textContent = String(agents.length)

  // 全局情绪徽章
  const attention = agents.filter((a) => a.state === 'waiting' || a.state === 'blocked').length
  const working = agents.filter((a) => a.state === 'working').length
  if (attention > 0) {
    els.stageRoot.dataset.mood = 'attention'
    els.moodBadge.textContent = `${attention} 举爪等你`
    els.moodBadge.className = 'mood-badge is-attention'
  } else if (working > 0) {
    els.stageRoot.dataset.mood = 'working'
    els.moodBadge.textContent = `${working} 干活中`
    els.moodBadge.className = 'mood-badge is-working'
  } else {
    els.stageRoot.dataset.mood = 'quiet'
    els.moodBadge.textContent = '暖炉打盹'
    els.moodBadge.className = 'mood-badge is-quiet'
  }

  const pendingCount = snap?.agents.filter(waiting).length || 0
  byId('pendingBtn').textContent = '待处理 ' + pendingCount
  byId('pendingBtn').classList.toggle('alert', pendingCount > 0)
  byId('pendingBtn').title = team ? '机器人与执行猫的待处理任务' : '所有项目的待处理任务'
  if (agents.length === 0 && !rooms?.length) {
    els.rosterList.innerHTML = team
      ? (state.team && !state.team.error ? '<div class="empty-hint">未发现本机机器人主工作区</div>' : '')
      : isAllScope
      ? '<div class="empty-hint">工作室暂时空荡荡的～<br/>打开任意助手或点右下角 <b>演示</b> 看满屋小猫 🐾</div>'
      : `<div class="empty-hint">项目「${escapeHtml(projectLabel)}」暂无在岗猫猫<br/>点上方 <b>全部</b> 可查看其他项目 🐾</div>`
  } else {
    // 同一份昵称用于花名册、场景、任务板和战报，置顶不改变工位。
    const pinned = new Set(state.prefs.pins)
    const pinnedFirst = (a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id))
    const renderRow = (item, localCount) => {
      const isWork = item.state === 'working'
      const isWait = item.state === 'waiting' || item.state === 'blocked'
      const dotClass = isWait ? 'is-attention' : isWork ? 'is-working' : 'is-done'
      // 根据任务状态为整张卡片附加高亮样式类，让干活中与等批示的猫猫一目了然
      const stateClass = isWait ? ' is-attention' : isWork ? ' is-working' : ''
      const elapsed = isWork || isWait ? formatElapsed(item.stateStartedAt, now) : ''
      const statusText = isWait ? '等你批示' : isWork ? '干活中' : item.directoryLinked ? '已空闲 · ' + formatClock(item.stateStartedAt) : isLeader(item) ? '空闲' : '摸鱼中'
      const selectedClass = state.selectedCat?.id === item.id ? ' is-selected' : ''
      const canQuickSwitch = !team && canJumpTo(item)
      const actionHint = team ? '点击聚焦猫猫' : item.terminalId
        ? '点击聚焦并直达终端标签页'
        : !item.isCurrentWorkspace
          ? '点击聚焦并切换到对应工作区'
          : '点击聚焦工作室猫猫（原生聊天标签请从顶部栏切换）'
      const displayName = (pinned.has(item.id) ? '★ ' : '') + nickname(item)
      return `
        <button
          type="button"
          class="roster-item${team ? isLeader(item) ? ' is-leader' : item.directoryLinked ? ' is-report is-agy' : ' is-report' : ''}${stateClass}${selectedClass}"
          ${team && isLeader(item) ? '' : 'role="listitem"'}
          data-agent-id="${escapeHtml(item.id)}"
          title="${escapeHtml(task(item))} · ${actionHint}（${escapeHtml(item.projectName || item.workspaceName)}）"
        >
          <div class="cat-avatar-wrap">${renderCatAvatarSvg(item.agentKind, isLeader(item))}</div>
          <div class="roster-meta">
            <div class="roster-top-line">
              ${team ? '<span class="role-tag">' + (isLeader(item) ? '主管' : item.directoryLinked ? '目录关联' : '执行') + '</span>' : ''}
              <span class="roster-name">${escapeHtml(displayName)}</span>
              <span class="roster-engine-tag">${escapeHtml(item.agent)}</span>
              ${canQuickSwitch ? '<span class="roster-jump-icon" aria-hidden="true">↗</span>' : ''}
            </div>
            <span class="task-line">${escapeHtml((isAllScope ? item.projectName + ' · ' : '') + task(item))}</span>
            <div class="roster-status-line">
              <span class="state-dot ${dotClass}" aria-hidden="true"></span>
              <span class="roster-state-text">${statusText}</span>
              ${isLeader(item) && !elapsed ? '<span>· ' + (rooms ? '下属 ' + localCount : item.reportCount ? '带队 ' + item.reportCount + ' 只' : '暂无派发') + '</span>' : ''}
              ${
                elapsed
                  ? `<span class="pulse-elapsed" data-started-at="${escapeHtml(item.stateStartedAt)}">${elapsed}</span>`
                  : ''
              }
            </div>
          </div>
        </button>
      `
    }
    if (team) {
      // 按稳定的主管 ID 组装卡片，直属猫和目录关联猫一起折叠，不改变场景与任务板。
      const groups = new Map(agents.filter(isLeader).map(lead => [lead.id, { lead, members: [] }]))
      for (const cat of agents) {
        if (!isLeader(cat)) groups.get(cat.leaderId)?.members.push(cat)
      }
      const isPinned = group => pinned.has(group.lead.id) || group.members.some(cat => pinned.has(cat.id))
      const teams = [...groups.values()].sort((a, b) => Number(isPinned(b)) - Number(isPinned(a)))
      const focused = document.activeElement?.id
      const renderTeam = ({ lead, members }, section = '') => {
        const key = section + ':' + lead.id
        const id = escapeHtml(key)
        const folded = state.foldedTeams.has(key)
        const count = members.length
        const label = escapeHtml(lead.botName) + '的下属列表（' + count + ' 只）'
        return `<div class="team-block" role="listitem">
          <div class="team-head">
            ${renderRow(lead, count)}
            <button type="button" class="team-fold" id="toggle-${id}" data-team-fold="${id}"
              aria-label="${label}" aria-expanded="${!!count && !folded}" aria-controls="reports-${id}"
              title="${count ? '展开或收起' + label : '暂无下属'}" ${count ? '' : 'disabled'}>
              ${count}<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
              </svg>
            </button>
          </div>
          <div class="team-members" role="list" id="reports-${id}" ${folded || !count ? 'hidden' : ''}>
            ${members.sort(pinnedFirst).map(cat => renderRow(cat)).join('')}
          </div>
        </div>`
      }
      if (rooms) {
        state.rooms = groupSections(teams, rooms)
        els.rosterList.innerHTML = state.rooms.map(({ id, name, rows, missing }) => {
          const folded = state.foldedRooms.has(id)
          return `<section class="room-block" role="listitem">
            <div class="room-head">
              <button type="button" class="room-focus" id="focus-${id}" data-room-focus="${id}"
                aria-pressed="${id === state.highlightedRoom}" title="高亮或取消高亮 · ${escapeHtml(name)}">
                <span>${escapeHtml(name)}</span><b>${rows.length}</b>
              </button>
              <button type="button" class="room-fold" id="toggle-${id}" data-room-fold="${id}"
                aria-expanded="${!folded}" aria-controls="room-${id}" aria-label="折叠或展开${escapeHtml(name)}">▾</button>
            </div>
            <div id="room-${id}" class="room-list" role="list" ${folded ? 'hidden' : ''}>
              ${rows.map(row => renderTeam(row, id)).join('')}
              ${missing ? '<small>' + missing + ' 位成员在本机不可见</small>' : !rows.length ? '<small>暂无成员</small>' : ''}
            </div>
          </section>`
        }).join('')
      } else {
        els.rosterList.innerHTML = teams.map(team => renderTeam(team)).join('')
      }
      if (focused?.startsWith('toggle-') || focused?.startsWith('focus-')) byId(focused)?.focus({ preventScroll: true })
    } else {
      els.rosterList.innerHTML = [...agents].sort(pinnedFirst).map(renderRow).join('')
    }
  }

  if (team) return
  if (projects.length === 0) {
    els.workspaceList.innerHTML = '<div class="empty-hint">暂无活跃项目</div>'
  } else {
    els.workspaceList.innerHTML = projects
      .map((proj) => {
        const currentClass = proj.isCurrent ? ' is-current' : ''
        return `
          <button
            type="button"
            class="ws-row${currentClass}"
            role="listitem"
            data-project-id="${escapeHtml(proj.id)}"
            data-workspace-id="${escapeHtml(proj.primaryWorkspaceId || '')}"
            title="点击切换到项目「${escapeHtml(proj.name)}」，猫猫工作室将自动跟随"
          >
            <span class="ws-row-name">${proj.isCurrent ? '<span class="ws-current-dot" aria-hidden="true"></span>' : ''}${escapeHtml(proj.name)}</span>
            <span class="ws-row-count">${proj.agentCount}</span>
          </button>
        `
      })
      .join('')
  }
}

/** 渲染右上真实 Token 与引擎消耗看板 */
function renderUsage(snap) {
  const usage = snap?.usage
  if (!usage || !usage.available) {
    els.usageHeadSummary.textContent = '统计未就绪'
    els.todayTokensVal.textContent = '0'
    els.weekTokensVal.textContent = '0'
    els.providerList.innerHTML = '<div class="empty-hint">等待 Orca 历史会话权限就绪…</div>'
    els.usageFootnote.textContent = '启用 history:read 权限后自动统计本机真实 Token'
    return
  }

  els.usageHeadSummary.textContent = `今日 ${formatTokens(usage.todayTokens)}`
  els.todayTokensVal.textContent = formatTokens(usage.todayTokens)
  els.weekTokensVal.textContent = formatTokens(usage.weekTokens)
  els.usageFootnote.textContent = state.prefs.demoMode
    ? '当前为演示数据 · 关闭「演示」即可切回本机真实统计'
    : `近 7 日 · ${usage.totalSessions7d} 会话 · ${usage.partial ? '部分数据' : '增量估算'}`

  if (!usage.providers.length) {
    els.providerList.innerHTML = '<div class="empty-hint">近 7 日暂无会话 Token 记录</div>'
    return
  }

  els.providerList.innerHTML = usage.providers
    .slice(0, 4)
    .map((p) => {
      const prof = CAT_PROFILES[p.agentKind] || CAT_PROFILES.other
      const weekCache = Number(p.cacheReadTokens) || 0
      const todayCache = Number(p.todayCacheReadTokens) || 0
      // 若该引擎带缓存读取统计，单独展示缓存量，方便区分净输入输出与缓存命中
      const cacheLine =
        weekCache > 0
          ? `<div class="provider-cache"><span>缓存读取</span><span>${
              todayCache > 0 ? `今日 ${formatTokens(todayCache)} · ` : ''
            }7日 ${formatTokens(weekCache)}</span></div>`
          : ''
      const rowTitle =
        weekCache > 0
          ? `${p.label}：近 7 日总计 ${formatTokens(p.weekTokens)}（含缓存读取 ${formatTokens(weekCache)}）`
          : `${p.label}：近 7 日总计 ${formatTokens(p.weekTokens)}`
      return `
        <div class="provider-row" title="${escapeHtml(rowTitle)}">
          <div class="provider-top">
            <span class="provider-name-wrap">
              <span class="provider-name">${escapeHtml(p.label)}</span>
              ${p.runningCount > 0 ? `<span class="provider-running">${p.runningCount} 在跑</span>` : ''}
            </span>
            <span class="provider-tokens">${formatTokens(p.weekTokens)}</span>
          </div>
          <div class="provider-sub">
            <span>今日 ${formatTokens(p.todayTokens)}</span>
            <span>${p.sessions7d} 会话 · ${p.sharePct}%</span>
          </div>
          ${cacheLine}
          <div class="provider-bar-track">
            <div class="provider-bar-fill" style="width:${Math.max(4, p.sharePct)}%;background:${prof.badgeColor}"></div>
          </div>
        </div>
      `
    })
    .join('')
}

/** 渲染左下实时小战报与在线心跳胶囊 */
function renderActivities(snap) {
  const items = (snap?.activities || []).filter(ev => inTeam() || state.prefs.demoMode || state.prefs.scope === 'all' ||
    (ev.projectId ? ev.projectId === snap.focusedProjectId : ev.workspaceId === snap.focusedWorkspaceId))
  const visibleAgents = getScopedAgents(snap)
  const projCount = snap?.projects?.length || snap?.workspaces?.length || 0
  const catCount = visibleAgents.length

  els.activityCountBadge.textContent = String(items.length)
  els.liveFooterText.textContent = state.prefs.demoMode
    ? `演示模式 · ${projCount} 个项目 · ${catCount} 只猫猫`
    : state.prefs.scope === 'all'
      ? `实时监工 · ${projCount} 个项目 · ${catCount} 只猫猫`
      : `跟随项目 · ${snap?.focusedProjectName || '当前项目'} · ${catCount} 只猫猫`

  if (inTeam()) els.liveFooterText.textContent = (inGroups() ? '群组工作室 · ' : '机器人工作室 · ') + catCount + ' 只猫 · 战报仅含主管工作区'
  if (snap?.coverage?.partial) els.liveFooterText.textContent += ` · 已查 ${snap.coverage.scanned}/${snap.coverage.total} 区`
  if (items.length === 0) {
    els.activityList.innerHTML = '<div class="empty-hint">小猫们静静值守中，有新动态会立刻记在这里 🐾</div>'
    return
  }

  els.activityList.innerHTML = items
    .slice(0, 10)
    .map(
      (ev) => `
        <button
          type="button"
          class="activity-row"
          role="listitem"
          data-workspace-id="${escapeHtml(ev.workspaceId || '')}"
          data-terminal-id="${escapeHtml(ev.terminalId || '')}"
          title="${escapeHtml(ev.text)}"
        >
          <span class="act-time">${escapeHtml(formatClock(ev.at))}</span>
          <span class="act-dot is-${escapeHtml(ev.kind)}" aria-hidden="true"></span>
          <span class="act-text">${escapeHtml(ev.text)}</span>
        </button>
      `
    )
    .join('')
}

/** 全量同步 UI 与 2.5D 猫猫工作室 */
function renderAll() {
  const snap = getActiveSnapshot()
  const visibleAgents = getScopedAgents(snap)
  renderControls()
  renderRosterAndWorkspaces(snap)
  renderUsage(snap)
  renderActivities(snap)
  state.floors = splitFloors(visibleAgents)
  state.selectedCat = visibleAgents.find(a => a.id === state.selectedCat?.id) || null
  if (state.selectedCat && state.selectedCat.state !== 'done') state.outside = false
  if (state.selectedCat) state.floor = state.floors.findIndex(f => f.includes(state.selectedCat))
  state.floor = Math.min(state.floor, state.floors.length - 1)
  renderFloor()
  renderSelectedCatBar()
  if (desk.open && desk.dataset.view === 'tasks') refreshBoard()
}

/** 每秒跳动刷新花名册脉搏时长，并让久干/久等的小猫在场景里主动冒泡 */
function tickPulse() {
  const now = Date.now()
  if (period !== localLight()) renderControls()
  els.stageRoot.querySelectorAll('.pulse-elapsed[data-started-at]').forEach((node) => {
    const started = Number(node.dataset.startedAt)
    if (started) node.textContent = formatElapsed(started, now)
  })

  if (state.prefs.demoMode) return
  const agents = getScopedAgents(getActiveSnapshot())
  const activeKeySet = new Set()
  for (const item of agents) {
    if (item.state !== 'working' && item.state !== 'waiting' && item.state !== 'blocked') continue
    const key = `${item.id}:${item.state}:${item.stateStartedAt}`
    activeKeySet.add(key)
    if (nudgedStateKeys.has(key) || !item.stateStartedAt || state.outside ||
      !state.floors[state.floor].some(cat => cat.id === item.id)) continue
    const elapsed = now - item.stateStartedAt
    const mins = Math.max(1, Math.floor(elapsed / 60000))
    if ((item.state === 'waiting' || item.state === 'blocked') && elapsed >= LONG_WAIT_MS) {
      nudgedStateKeys.add(key)
      world.triggerCatBubble(item.id, `等你 ${mins} 分钟啦，快来看看我 🐾`, 'attention', 5500, true)
      continue
    }
    if (item.state === 'working' && elapsed >= LONG_WORK_MS) {
      nudgedStateKeys.add(key)
      world.triggerCatBubble(item.id, `埋头敲了 ${mins} 分钟啦，冲刺中 💻`, 'working', 4800, false)
    }
  }
  for (const k of nudgedStateKeys) {
    if (!activeKeySet.has(k)) nudgedStateKeys.delete(k)
  }
}

/** 响应 Worker 推送的新状态动态，让对应小猫立刻冒泡/放星芒 */
function handleIncomingActivity(ev) {
  if (!ev || state.prefs.demoMode) return
  if (ev.kind === 'all_done') {
    if (inTeam()) return
    world.celebrateAll()
    showToast('全员收工啦！小猫们都去壁炉边打盹啦 ✨')
    return
  }
  const snap = getActiveSnapshot()
  if (inTeam()) {
    const lead = snap?.agents.find(a => isLeader(a) && a.workspaceId === ev.workspaceId)
    if (lead) {
      if (ev.kind === 'attention' && state.prefs.autoFocus && !desk.open) selectCat(lead)
      world.triggerCatBubble(lead.id, ev.text, ev.kind === 'attention' ? 'attention' : 'calm', 4800, false)
    }
    return
  }
  // 有唯一标识时绝不回退到同名工作区，防止同一项目多只 Codex 串台。
  const matched = getScopedAgents(snap).find(a => ev.agentId ? a.id === ev.agentId :
    ev.terminalId && ev.terminalId === a.terminalId && ev.workspaceId === a.workspaceId)
  if (!matched) return
  if (ev.kind === 'attention' && state.prefs.autoFocus && !desk.open) selectCat(matched)
  const tone = ev.kind === 'attention' ? 'attention' : ev.kind === 'done' ? 'celebrate' : 'calm'
  world.triggerCatBubble(matched.id, ev.text, tone, 4800, ev.kind === 'done' || ev.kind === 'attention')
}

/** 切换并持久化偏好设置 */
async function updatePrefs(patch) {
  state.prefs = { ...state.prefs, ...patch }
  if (inTeam() && ('scope' in patch || 'demoMode' in patch)) void refreshTeam(true)
  renderAll()
  try {
    await window.orca?.plugin?.request('stage.prefs.set', patch)
  } catch {
    showToast('设置暂未保存，当前面板仍可使用')
  }
}

/** 切换 DEMO 演示模式 */
function setDemoMode(enabled) {
  if (demoTimer) {
    clearInterval(demoTimer)
    demoTimer = null
  }
  if (enabled) {
    demoSnapshot = createDemoSnapshot()
    demoTimer = setInterval(stepDemoSimulation, 9000)
    showToast('已开启满员猫猫工作室演示模式 🐾')
  } else {
    showToast('已切回本机真实实时监控')
  }
  state.selectedCat = null
  state.floor = 0
  state.outside = false
  world.clearSelection()
  renderSelectedCatBar()
  void updatePrefs({ demoMode: enabled })
}

/** 绑定全部界面与宿主事件 */
function bindEvents() {
  bindDesk()
  // 监听 Orca 深浅主题变更
  if (window.orca?.on) {
    window.orca.on('theme', (theme) => {
      state.hostScheme = theme?.colorScheme === 'dark' ? 'dark' : 'light'
      renderControls()
    })
  }

  // 监听 Worker 实时推送
  if (window.orca?.plugin?.on) {
    window.orca.plugin.on('roster.changed', (snap) => {
      if (snap.updatedAt < (state.snapshot?.updatedAt ?? 0)) return
      state.snapshot = snap
      void refreshTeam()
      if (!state.prefs.demoMode) renderAll()
    })
    window.orca.plugin.on('roster.activity', (ev) => {
      handleIncomingActivity(ev)
    })
    window.orca.plugin.on('stage.modeSynced', ({ variant }) => {
      state.prefs.mode = variant
      renderControls()
    })
  }

  // HUD 卡片折叠/展开按钮
  document.querySelectorAll('.hud-fold-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.fold
      state.folded[key] = !state.folded[key]
      btn.setAttribute('aria-expanded', String(!state.folded[key]))
      const bodyMap = { roster: els.rosterBody, usage: els.usageBody, activity: els.activityBody }
      if (bodyMap[key]) bodyMap[key].hidden = state.folded[key]
    })
  })

  // 左上花名册：单击聚焦镜头到对应小猫；若具备终端标识或位于其他工作区，顺手一步直达对应窗口
  els.rosterList.addEventListener('click', (e) => {
    const roomToggle = e.target.closest('[data-room-fold]')
    if (roomToggle) {
      const id = roomToggle.dataset.roomFold
      const folded = !state.foldedRooms.has(id)
      if (folded) state.foldedRooms.add(id)
      else state.foldedRooms.delete(id)
      roomToggle.setAttribute('aria-expanded', String(!folded))
      byId('room-' + id).hidden = folded
      return
    }
    const room = e.target.closest('[data-room-focus]')
    if (room) {
      const id = room.dataset.roomFocus
      state.highlightedRoom = state.highlightedRoom === id ? null : id
      state.selectedCat = null
      world.clearSelection()
      world.fitView()
      renderRosterSelection()
      renderSelectedCatBar()
      return
    }
    // 折叠按钮与聚焦按钮并列，操作局部列表，保留滚动位置和键盘焦点。
    const toggle = e.target.closest('[data-team-fold]')
    if (toggle) {
      const id = toggle.dataset.teamFold
      const fold = !state.foldedTeams.has(id)
      if (fold) state.foldedTeams.add(id)
      else state.foldedTeams.delete(id)
      toggle.setAttribute('aria-expanded', String(!fold))
      byId('reports-' + id).hidden = fold
      return
    }
    const row = e.target.closest('.roster-item')
    if (!row) return
    const agentId = row.dataset.agentId
    const snap = getActiveSnapshot()
    const item = snap?.agents?.find((a) => a.id === agentId)
    if (!item) return
    selectCat(item)
    // 仅在非演示模式下自动切换：有 terminalId 可直切终端标签，跨工作区可直切工作区
    if (!inTeam() && !state.prefs.demoMode && canJumpTo(item)) {
      void focusCatTerminal(item)
    }
  })

  // 双击花名册：兜底尝试切换窗口；若为当前工作区内的原生聊天标签，则给出清晰提示
  els.rosterList.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.roster-item')
    if (!row) return
    const snap = getActiveSnapshot()
    const item = snap?.agents?.find((a) => a.id === row.dataset.agentId)
    if (!item) return
    if (!state.prefs.demoMode && !item.terminalId && item.isCurrentWorkspace) {
      showToast('原生聊天标签页暂未开放插件直切接口，请在顶部标签栏切换 🐾')
      return
    }
    void focusCatTerminal(item)
  })

  // 范围切换药丸（本项目自动跟随 / 全部项目）
  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.scope
      state.highlightedRoom = null
      if (nextScope === 'groups' || inGroups()) state.team = null
      state.floor = 0
      state.outside = false
      state.selectedCat = null
      world.clearSelection()
      renderSelectedCatBar()
      void updatePrefs({ scope: nextScope })
    })
  })

  // 左上项目列表：悬停高亮对应项目猫猫，点击切换到该项目
  els.workspaceList.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.ws-row')
    world.setHighlightProject(row?.dataset.projectId || null)
  })
  els.workspaceList.addEventListener('pointerleave', () => {
    world.setHighlightProject(null)
  })
  els.workspaceList.addEventListener('click', (e) => {
    const row = e.target.closest('.ws-row')
    const wsId = row?.dataset.workspaceId
    if (!wsId || state.prefs.demoMode) return
    void window.orca?.plugin?.request('stage.openWorkspace', { workspaceId: wsId }).catch(() => undefined)
  })

  // 左下小战报点击跳转
  els.activityList.addEventListener('click', (e) => {
    const row = e.target.closest('.activity-row')
    if (!row || state.prefs.demoMode) return
    const terminalId = row.dataset.terminalId || null
    const workspaceId = row.dataset.workspaceId || null
    if (!terminalId && !workspaceId) return
    void window.orca?.plugin?.request('stage.focusAgent', { terminalId, workspaceId }).catch(() => undefined)
  })

  // 底部选中猫猫「打开终端」按钮
  els.focusTerminalBtn.addEventListener('click', () => {
    void focusCatTerminal(state.selectedCat)
  })

  // 右下昼夜主题切换（联动全 Orca 主题）
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextMode = btn.dataset.mode
      await updatePrefs({ mode: nextMode })
      if (nextMode !== 'auto') {
        const res = await window.orca?.plugin
          ?.request('stage.applyTheme', { variant: nextMode })
          .catch(() => null)
        if (res?.message) showToast(res.message)
      } else {
        showToast('已切回自动跟随系统浅深色')
      }
    })
  })

  // 右下飘雪/星尘/关闭循环按钮
  els.effectCycleBtn.addEventListener('click', () => {
    const order = Object.keys(effects)
    const next = order[(order.indexOf(state.prefs.effect) + 1) % order.length]
    void updatePrefs({ effect: next })
  })

  // DEMO 演示模式开关
  els.demoBtn.addEventListener('click', () => {
    setDemoMode(!state.prefs.demoMode)
  })

  // 镜头缩放控制
  els.zoomInBtn.addEventListener('click', () => world.zoomIn())
  els.zoomOutBtn.addEventListener('click', () => world.zoomOut())
  els.zoomFitBtn.addEventListener('click', () => world.fitView(false))
  els.zoomResetBtn.addEventListener('click', () => world.zoomReset())

  // 窄屏底部抽屉 Tab 切换
  els.compactTabs.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]')
    if (tabBtn) {
      state.compactTab = tabBtn.dataset.tab
      renderControls()
      return
    }
    if (e.target.closest('#compactCollapseBtn')) {
      state.compactTab = state.compactTab === 'none' ? 'roster' : 'none'
      renderControls()
    }
  })
}

/** 启动初始化 */
async function init() {
  bindEvents()
  try {
    const [prefs, snap] = await Promise.all([
      window.orca.plugin.request('stage.prefs.get'),
      window.orca.plugin.request('roster.snapshot')
    ])
    if (prefs) state.prefs = { ...state.prefs, ...prefs }
    if (snap && (!state.snapshot || snap.updatedAt >= state.snapshot.updatedAt)) state.snapshot = snap
  } catch {
    // 保持优雅降级
  }
  if (state.prefs.demoMode) {
    demoSnapshot = createDemoSnapshot()
    demoTimer = setInterval(stepDemoSimulation, 9000)
  }
  renderAll()
  world.fitView(true)
  void refreshTeam(true)
  // Orca 后台窗口也允许用户显式切换，隐藏时暂停定时查询，恢复后立即重读群目录。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshTeam(inGroups() || !state.team)
  })

  // 短命令常在两次常规刷新之间结束。快查只比较摘要库时间戳，未变更不重绘。
  setInterval(() => { void refreshTeam(false, true) }, 3000)

  // 每秒跳动刷新活跃猫猫脉搏时长与超时提醒
  setInterval(() => {
    if (document.visibilityState === 'visible') tickPulse()
  }, 1000)

  // 状态事件负责实时性，面板可见时低频校准，跳过完全相同的数据。
  setInterval(async () => {
    if (document.visibilityState !== 'visible' || state.prefs.demoMode) return
    void refreshTeam()
    const snap = await window.orca?.plugin?.request?.('roster.snapshot').catch(() => null)
    if (!snap || snap.updatedAt <= (state.snapshot?.updatedAt ?? 0)) return
    const data = snap
    const old = state.snapshot || {}
    state.snapshot = snap
    if (JSON.stringify(data.usage?.providers) !== JSON.stringify(old.usage?.providers) ||
        data.usage?.partial !== old.usage?.partial || data.usage?.available !== old.usage?.available ||
        JSON.stringify(data.projects) !== JSON.stringify(old.projects) ||
        JSON.stringify(data.agents) !== JSON.stringify(old.agents) ||
        data.focusedWorkspaceId !== old.focusedWorkspaceId || data.activities?.[0]?.id !== old.activities?.[0]?.id ||
        data.coverage?.scanned !== old.coverage?.scanned || data.coverage?.total !== old.coverage?.total) renderAll()
  }, 30000)
}

void init()

/** 同步当前一层的实体，花名册和任务板始终可跳到其它楼层。 */
function renderFloor() {
  const button = byId('floorBtn')
  button.hidden = state.floors.length < 2
  button.textContent = `${state.floor + 1}/${state.floors.length}F`
  button.title = '切换下一层'
  byId('roofBtn').textContent = state.outside ? '回屋' : '天台'
  world.setTerrace(state.outside)
  const residents = state.floors[state.floor]
  world.syncAgents(state.outside ? residents.filter(cat => cat.state === 'done') : residents)
}

// 分组只是名单投影，使用同一份场景 ID 集合，切换高亮不会增加猫或重算用量。
function syncHighlights() {
  const room = state.rooms.find(r => r.id === state.highlightedRoom)
  if (!room) state.highlightedRoom = null
  const ids = new Set()
  if (room) {
    for (const { lead, members } of room.rows) {
      ids.add(lead.id)
      members.forEach(cat => ids.add(cat.id))
    }
  } else if (inTeam() && state.selectedCat && isLeader(state.selectedCat)) {
    for (const cat of state.team.agents) if (cat.leaderId === state.selectedCat.id) ids.add(cat.id)
  }
  world.setHighlightCats(ids.size ? ids : null)
  els.rosterList.querySelectorAll('[data-room-focus]').forEach(btn =>
    btn.setAttribute('aria-pressed', String(btn.dataset.roomFocus === state.highlightedRoom)))
}

function selectCat(cat) {
  state.highlightedRoom = null
  const floor = state.floors.findIndex(list => list.some(a => a.id === cat.id))
  if (floor < 0) return
  state.selectedCat = cat
  if (floor !== state.floor || (state.outside && cat.state !== 'done')) {
    if (cat.state !== 'done') state.outside = false
    state.floor = floor
    renderFloor()
  }
  world.focusCat(cat.id)
  renderRosterSelection()
  renderSelectedCatBar()
}

/** 三种低频视图共用一个对话框，不常驻图表和任务节点。 */
function openDesk(view, title, content) {
  desk.dataset.view = view
  byId('deskTitle').textContent = title
  body.innerHTML = content
  desk.showModal()
}

function openInsights() {
  openDesk('usage', state.prefs.demoMode ? '近 7 天 Token 用量 · 演示' : '近 7 天 Token 用量', '')
  showInsights(body, getActiveSnapshot()?.usage)
}

function openBoard(group = 'all') {
  const snap = getActiveSnapshot()
  if (!snap) return
  const options = (values) => [...new Set(values)].filter(Boolean).map(v => `<option>${escapeHtml(v)}</option>`).join('')
  openDesk('tasks', '任务看板', `
    <div class="filters">
      <select id="boardState" aria-label="任务状态"><option value="all">全部任务</option><option value="pending">待处理</option>
      <option value="working">工作中</option><option value="done">已收工</option><option value="history">时间轴</option></select>
      <select id="boardProject" aria-label="项目"><option value="">全部项目</option>${snap.projects.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('')}</select>
      <select id="boardEngine" aria-label="引擎"><option value="">全部引擎</option>${options(snap.agents.map(a => a.agent))}</select>
    </div>
    <div id="boardList"></div>`)
  byId('boardState').value = group
  byId('boardProject').hidden = inTeam()
  if (!inTeam() && group !== 'pending' && state.prefs.scope !== 'all' && !state.prefs.demoMode) {
    byId('boardProject').value = snap.focusedProjectId
  }
  body.querySelectorAll('select').forEach(el => el.onchange = refreshBoard)
  byId('boardList').onclick = e => {
    const button = e.target.closest('[data-go]')
    if (!button) return
    const item = getActiveSnapshot().agents.find(a => a.id === button.dataset.go)
    if (!item) return
    desk.close()
    if (button.dataset.open) return void focusCatTerminal(item)
    if (!inTeam() && !item.isCurrentProject && !state.prefs.demoMode) void updatePrefs({ scope: 'all' })
    selectCat(item)
  }
  refreshBoard()
}

function refreshBoard() {
  const snap = getActiveSnapshot()
  const group = byId('boardState').value
  const proj = byId('boardProject').value
  const engine = byId('boardEngine').value
  const list = byId('boardList')
  const coverage = snap.coverage
  const note = coverage?.partial ? `<p>已扫描 ${coverage.scanned}/${coverage.total} 个工作区，优先显示活跃任务。</p>` : ''
  let html = ''
  if (group === 'history') {
    html = snap.activities.filter(ev => (!engine || ev.agent === engine) &&
      (!proj || ev.projectId === proj || (!ev.projectId && snap.agents.some(a => a.workspaceId === ev.workspaceId && a.projectId === proj))))
      .map(ev => `<div class="log-line"><time>${formatClock(ev.at)}</time>${escapeHtml(ev.text)}</div>`).join('')
    html = '<p>当前运行期间的最近 120 条状态变化</p>' + (html || '<p>暂无匹配的战报</p>')
  } else {
    const agents = snap.agents.filter(a => (!proj || a.projectId === proj) && (!engine || a.agent === engine))
    for (const [key, label] of [['pending', '待处理'], ['working', '工作中'], ['done', '已收工']]) {
      if (group !== 'all' && group !== key) continue
      const matches = agents.filter(a => key === 'pending' ? waiting(a) : a.state === key)
      if (!matches.length) continue
      matches.sort((a,b) => Number(state.prefs.pins.includes(b.id)) - Number(state.prefs.pins.includes(a.id)) ||
        (key === 'pending' ? a.stateStartedAt - b.stateStartedAt : b.stateStartedAt - a.stateStartedAt))
      html += `<h3>${label} · ${matches.length}</h3>`
      for (const cat of matches) {
        const id = escapeHtml(cat.id)
        const flag = key === 'working' && Date.now() - cat.stateStartedAt > 1800000
        // 仅在能直达终端或切换其他工作区时显示“前往”按钮，避免原地无效跳转
        const canJump = !state.prefs.demoMode && canJumpTo(cat)
        html += `<div class="job">
          <button data-go="${id}"><strong>${escapeHtml(task(cat))}</strong>
          <small>${escapeHtml([nickname(cat), cat.agent, cat.directoryLinked ? '目录关联 · ' + cat.botName : cat.leaderId ? isLeader(cat) ? '主管' : '主管 ' + cat.botName : cat.projectName, cat.branch].filter(Boolean).join(' · '))}</small>
          ${flag ? '<small class="alert">已连续工作 30 分钟以上，可查看进度</small>' : ''}</button>
          <time class="pulse-elapsed" data-started-at="${Number(cat.stateStartedAt)}">${formatElapsed(cat.stateStartedAt)}</time>
          ${canJump ? `<button data-go="${id}" data-open="yes">前往 ↗</button>` : ''}</div>`
      }
    }
  }
  list.innerHTML = note + (html || '<div class="empty-hint">目前没有匹配的任务</div>')
}

/** 只在明确选择后改变偏好，不发送任何系统通知。 */
function bindDesk() {
  byId('closeDesk').onclick = () => desk.close()
  desk.onclose = () => { body.replaceChildren() }
  byId('tasksBtn').onclick = () => openBoard()
  byId('pendingBtn').onclick = () => openBoard('pending')
  byId('historyBtn').onclick = () => openBoard('history')
  byId('insightBtn').onclick = openInsights
  byId('roofBtn').onclick = () => {
    state.outside = !state.outside
    byId('dismissBtn').click()
    renderFloor()
    if (state.outside) showToast(state.floors[state.floor].some(c => c.state === 'done')
      ? '点一只猫，移动鼠标逗它玩' : '本层的猫还没收工，天台暂时没人')
  }
  byId('floorBtn').onclick = () => {
    state.floor = (state.floor + 1) % state.floors.length
    byId('dismissBtn').click()
    renderFloor()
  }
  byId('dismissBtn').onclick = () => {
    state.selectedCat = null
    world.clearSelection()
    world.fitView()
    renderSelectedCatBar()
    renderRosterSelection()
  }
  // 用户备注只用于本地展示，永远不修改宿主任务或会话标题。
  byId('noteBtn').onclick = () => {
    const { id } = state.selectedCat
    openDesk('note', '任务备注', `<form><label>仅本机显示<input name="note" maxlength="48" autocomplete="off" placeholder="留空删除备注"></label>
      <p>最多 48 个字。请勿填写密钥或密码。</p><button type="submit">保存</button></form>`)
    const field = body.querySelector('input')
    field.value = state.prefs.notes[id] || ''
    field.focus()
    body.querySelector('form').onsubmit = e => {
      e.preventDefault()
      const notes = { ...state.prefs.notes }
      delete notes[id]
      if (field.value.trim()) notes[id] = field.value.trim()
      void updatePrefs({ notes: Object.fromEntries(Object.entries(notes).slice(-100)) })
      desk.close()
    }
  }
  byId('pinBtn').onclick = () => {
    const id = state.selectedCat.id
    const pins = state.prefs.pins
    void updatePrefs({ pins: pins.includes(id) ? pins.filter(k => k !== id) : [id, ...pins].slice(0, 100) })
  }
  byId('feedBtn').onclick = () => world.feed(state.selectedCat.id)
  byId('optionsBtn').onclick = () => {
    const controls = {
      quality: ['性能', { eco: '节能 · 15 FPS', balanced: '均衡 · 30 FPS', smooth: '流畅 · 60 FPS' }],
      mode: ['工作室光影', { auto: '跟随 Orca', clock: '本地时间', day: '晨雪', night: '极夜', veil: '星帷', moon: '月白' }],
      effect: ['窗外天气', effects]
    }
    openDesk('options', '工作室设置', Object.entries(controls).map(([key,[label,opts]]) =>
      `<label>${label}<select name="${key}">${Object.entries(opts).map(([v, t]) =>
        `<option value="${v}" ${state.prefs[key] === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>`).join('') +
      `<label>新求助时聚焦猫猫<input type="checkbox" name="autoFocus" ${state.prefs.autoFocus ? 'checked' : ''}></label>
      <p>设置即时生效。光影仅影响工作室。主工具栏的四款皮肤会同步切换 Orca 界面和终端配色。</p>
      <p>均衡档在空房间降到 15 FPS。关闭侧栏会释放画布，状态栏仍可提醒你。</p>`)
    for (const el of body.querySelectorAll('input,select')) {
      el.onchange = () => void updatePrefs({ [el.name]: el.type === 'checkbox' ? el.checked : el.value })
    }
  }
}
