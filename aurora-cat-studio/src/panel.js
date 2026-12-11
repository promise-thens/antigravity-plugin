/**
 * 极光猫猫工作室 · 2.5D 活世界监控台主控制器
 * 负责连接 Orca Worker 实时数据与 2.5D 工作室引擎，驱动四象限 HUD 渲染、
 * 每秒脉搏计时、本机真实 Token 看板、满员 DEMO 演示模式，以及昼夜全局主题联动。
 */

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
    demoMode: false
  },
  snapshot: null,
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
function getResolvedTheme() {
  if (state.prefs.mode === 'day') return 'day'
  if (state.prefs.mode === 'night') return 'night'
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
  if (!state.prefs.demoMode || !demoSnapshot) return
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

/** 获取当前应展示的有效快照（真实数据或 DEMO 数据） */
function getActiveSnapshot() {
  if (state.prefs.demoMode) {
    if (!demoSnapshot) demoSnapshot = createDemoSnapshot()
    return demoSnapshot
  }
  return state.snapshot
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
  onCatSelect(cat) {
    state.selectedCat = cat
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
  if (state.prefs.demoMode) {
    showToast(`演示模式：${cat.agent}（${cat.workspaceName}）正在卖力演出中 🐾`)
    return
  }
  await window.orca?.plugin
    ?.request('stage.focusAgent', {
      terminalId: cat.terminalId || null,
      workspaceId: cat.workspaceId || null
    })
    .catch(() => undefined)
}

/** 渲染底部选中猫猫快捷条 */
function renderSelectedCatBar() {
  const cat = state.selectedCat
  if (!cat) {
    els.selectedCatBar.hidden = true
    return
  }
  const stText =
    cat.state === 'working' ? '敲代码中' : cat.state === 'waiting' || cat.state === 'blocked' ? '举爪等你' : '摸鱼休息中'
  const prof = CAT_PROFILES[cat.agentKind] || CAT_PROFILES.other
  els.selectedCatInfo.textContent = `${cat.agent} · ${prof.name} · ${cat.workspaceName}（${stText}）`
  els.focusTerminalBtn.hidden = Boolean(state.prefs.demoMode)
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
  if (state.prefs.demoMode || state.prefs.scope === 'all') return all
  // 默认跟随当前聚焦项目
  const inProject = all.filter((a) => a.isCurrentProject)
  if (inProject.length > 0 || snap?.focusedProjectId) return inProject
  return all.filter((a) => a.isCurrentWorkspace)
}

/** 渲染控制条、昼夜主题、范围按钮与窄屏抽屉态 */
function renderControls() {
  const theme = getResolvedTheme()
  els.stageRoot.dataset.theme = theme
  els.stageRoot.dataset.compactTab = state.compactTab
  world.setTheme(theme)
  world.setSnowMode(state.prefs.effect)

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.mode === state.prefs.mode)
  })

  const effectiveScope = state.prefs.scope === 'all' ? 'all' : 'project'
  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.scope === effectiveScope)
  })

  const effectLabels = { snow: '❄ 飘雪', stardust: '✦ 星尘', off: '❄ 关闭' }
  els.effectCycleBtn.textContent = effectLabels[state.prefs.effect] || '❄ 飘雪'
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
  const projectLabel = state.prefs.demoMode
    ? '演示全员工作室'
    : isAllScope
      ? '全部项目总览'
      : snap?.focusedProjectName || snap?.focusedWorkspaceName || '猫猫工作室'
  if (els.focusedProjectBadge) {
    els.focusedProjectBadge.textContent = projectLabel
    els.focusedProjectBadge.title = `当前项目：${projectLabel}`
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

  if (agents.length === 0) {
    els.rosterList.innerHTML = isAllScope
      ? '<div class="empty-hint">工作室暂时空荡荡的～<br/>打开任意助手或点右下角 <b>演示</b> 看满屋小猫 🐾</div>'
      : `<div class="empty-hint">项目「${escapeHtml(projectLabel)}」暂无在岗猫猫<br/>点上方 <b>全部</b> 可查看其他项目 🐾</div>`
  } else {
    // 同名工作区自动编号，方便一眼分清多只分身
    const nameTotals = new Map()
    for (const a of agents) {
      const base = isAllScope && a.projectName && a.projectName !== a.workspaceName
        ? `${a.projectName} · ${a.workspaceName}`
        : a.workspaceName || a.title
      nameTotals.set(base, (nameTotals.get(base) || 0) + 1)
    }
    const nameSeen = new Map()

    els.rosterList.innerHTML = agents
      .map((item) => {
        const isWork = item.state === 'working'
        const isWait = item.state === 'waiting' || item.state === 'blocked'
        const dotClass = isWait ? 'is-attention' : isWork ? 'is-working' : 'is-done'
        const elapsed = isWork || isWait ? formatElapsed(item.stateStartedAt, now) : ''
        const statusText = isWait ? '等你批示' : isWork ? '干活中' : '摸鱼中'
        const selectedClass = state.selectedCat?.id === item.id ? ' is-selected' : ''

        const baseName =
          isAllScope && item.projectName && item.projectName !== item.workspaceName
            ? `${item.projectName} · ${item.workspaceName}`
            : item.workspaceName || item.title
        const seenCount = (nameSeen.get(baseName) || 0) + 1
        nameSeen.set(baseName, seenCount)
        const displayName = (nameTotals.get(baseName) || 0) > 1 ? `${baseName} #${seenCount}` : baseName

        return `
          <button
            type="button"
            class="roster-item${selectedClass}"
            role="listitem"
            data-agent-id="${escapeHtml(item.id)}"
            title="单击聚焦这只小猫，双击打开终端（${escapeHtml(item.projectName || item.workspaceName)}）"
          >
            <div class="cat-avatar-wrap">${renderCatAvatarSvg(item.agentKind)}</div>
            <div class="roster-meta">
              <div class="roster-top-line">
                <span class="roster-name">${escapeHtml(displayName)}</span>
                <span class="roster-engine-tag">${escapeHtml(item.agent)}</span>
              </div>
              <div class="roster-status-line">
                <span class="state-dot ${dotClass}" aria-hidden="true"></span>
                <span>${statusText}</span>
                ${
                  elapsed
                    ? `<span class="pulse-elapsed" data-started-at="${escapeHtml(item.stateStartedAt)}">${elapsed}</span>`
                    : ''
                }
              </div>
            </div>
          </button>
        `
      })
      .join('')
  }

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
  const hasCacheBreakdown = usage.providers.some((p) => (p.cacheReadTokens || 0) > 0)
  els.usageFootnote.textContent = state.prefs.demoMode
    ? '当前为演示数据 · 关闭「演示」即可切回本机真实统计'
    : hasCacheBreakdown
      ? `本机近 7 日共 ${usage.totalSessions7d} 个 Orca 会话 · 含反重力本地缓存统计`
      : `本机近 7 日共 ${usage.totalSessions7d} 个 Orca 会话（不含独立 IDE 外部记录）`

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
  const items = snap?.activities || []
  const visibleAgents = getScopedAgents(snap)
  const projCount = snap?.projects?.length || snap?.workspaces?.length || 0
  const catCount = visibleAgents.length

  els.activityCountBadge.textContent = String(items.length)
  els.liveFooterText.textContent = state.prefs.demoMode
    ? `演示模式 · ${projCount} 个项目 · ${catCount} 只猫猫`
    : state.prefs.scope === 'all'
      ? `实时监工 · ${projCount} 个项目 · ${catCount} 只猫猫`
      : `跟随项目 · ${snap?.focusedProjectName || '当前项目'} · ${catCount} 只猫猫`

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
  world.syncAgents(visibleAgents)
}

/** 每秒跳动刷新花名册脉搏时长，并让久干/久等的小猫在场景里主动冒泡 */
function tickPulse() {
  const now = Date.now()
  els.rosterList.querySelectorAll('.pulse-elapsed[data-started-at]').forEach((node) => {
    const started = Number(node.dataset.startedAt)
    if (started) node.textContent = formatElapsed(started, now)
  })

  if (state.prefs.demoMode) return
  const agents = state.snapshot?.agents || []
  const activeKeySet = new Set()
  for (const item of agents) {
    if (item.state !== 'working' && item.state !== 'waiting' && item.state !== 'blocked') continue
    const key = `${item.id}:${item.state}:${item.stateStartedAt}`
    activeKeySet.add(key)
    if (nudgedStateKeys.has(key) || !item.stateStartedAt) continue
    const elapsed = now - item.stateStartedAt
    const mins = Math.max(1, Math.floor(elapsed / 60000))
    if ((item.state === 'waiting' || item.state === 'blocked') && elapsed >= LONG_WAIT_MS) {
      nudgedStateKeys.add(key)
      world.triggerCatBubble(item.id, `等你 ${mins} 分钟啦，快来看看我 🐾`, 'attention', 5500, true)
      break
    }
    if (item.state === 'working' && elapsed >= LONG_WORK_MS) {
      nudgedStateKeys.add(key)
      world.triggerCatBubble(item.id, `埋头敲了 ${mins} 分钟啦，冲刺中 💻`, 'working', 4800, false)
      break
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
    world.celebrateAll()
    showToast('全员收工啦！小猫们都去壁炉边打盹啦 ✨')
    return
  }
  const snap = state.snapshot
  const matched = snap?.agents?.find(
    (a) =>
      (ev.terminalId && a.terminalId === ev.terminalId) ||
      (a.agent === ev.agent && a.workspaceName === ev.workspaceName)
  )
  if (!matched) return
  const tone = ev.kind === 'attention' ? 'attention' : ev.kind === 'done' ? 'celebrate' : 'calm'
  world.triggerCatBubble(matched.id, ev.text, tone, 4800, ev.kind === 'done' || ev.kind === 'attention')
}

/** 切换并持久化偏好设置 */
async function updatePrefs(patch) {
  state.prefs = { ...state.prefs, ...patch }
  renderAll()
  try {
    await window.orca?.plugin?.request('stage.prefs.set', patch)
  } catch {
    // 忽略瞬时存储失败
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
  renderSelectedCatBar()
  void updatePrefs({ demoMode: enabled })
}

/** 绑定全部界面与宿主事件 */
function bindEvents() {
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
      state.snapshot = snap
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

  // 左上花名册：单击聚焦镜头到对应小猫，双击直达终端
  els.rosterList.addEventListener('click', (e) => {
    const row = e.target.closest('.roster-item')
    if (!row) return
    const agentId = row.dataset.agentId
    const snap = getActiveSnapshot()
    const item = snap?.agents?.find((a) => a.id === agentId)
    if (!item) return
    state.selectedCat = item
    world.focusCat(agentId)
    renderSelectedCatBar()
    renderRosterSelection()
  })

  els.rosterList.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.roster-item')
    if (!row) return
    const snap = getActiveSnapshot()
    const item = snap?.agents?.find((a) => a.id === row.dataset.agentId)
    if (item) void focusCatTerminal(item)
  })

  // 范围切换药丸（本项目自动跟随 / 全部项目）
  document.querySelectorAll('[data-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScope = btn.dataset.scope === 'all' ? 'all' : 'project'
      state.selectedCat = null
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
      if (nextMode === 'day' || nextMode === 'night') {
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
    const order = ['snow', 'stardust', 'off']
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
    if (snap) state.snapshot = snap
  } catch {
    // 保持优雅降级
  }
  if (state.prefs.demoMode) {
    demoSnapshot = createDemoSnapshot()
    demoTimer = setInterval(stepDemoSimulation, 9000)
  }
  renderAll()
  world.fitView(true)

  // 每秒跳动刷新活跃猫猫脉搏时长与超时提醒
  setInterval(() => {
    if (document.visibilityState === 'visible') tickPulse()
  }, 1000)

  // 可见时每 15 秒静默同步一次快照兜底
  setInterval(async () => {
    if (document.visibilityState !== 'visible' || state.prefs.demoMode) return
    const snap = await window.orca?.plugin?.request?.('roster.snapshot').catch(() => null)
    if (snap) {
      state.snapshot = snap
      renderAll()
    }
  }, 15000)
}

void init()
