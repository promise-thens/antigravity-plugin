/**
 * 对话归档侧边栏交互控制器
 * 负责与 Worker 通信、实时过滤排序、按时间分组渲染、对话阅读与导出 Markdown、
 * 以及安全删除确认（移入系统废纸篓）和 Toast 状态反馈。
 */

/** 界面按系统使用对应的回收位置名称。 */
const isWindows = navigator.platform.startsWith('Win')
const trashName = isWindows ? '回收站' : '废纸篓'

/** AI 助手中文名称映射 */
const AGENT_LABELS = {
  antigravity: '反重力',
  claude: 'Claude',
  codex: 'Codex',
  grok: 'Grok'
}

/** 助手展示顺序（用于顶部空间占比条与图例） */
const AGENT_ORDER = ['antigravity', 'codex', 'claude', 'grok']

/** 大体积会话提醒阈值（3 MB 及以上高亮提示，便于清理） */
const HEAVY_SESSION_BYTES = 3 * 1024 * 1024

/** 返回各 AI 助手专属极简 SVG 图腾，替代千篇一律的气泡图标 */
function renderAgentIconSvg(agent) {
  if (agent === 'antigravity') {
    // 反重力：星轨与双星
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(-28 12 12)" /><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" /><circle cx="18.2" cy="7.4" r="1.3" fill="currentColor" stroke="none" /></svg>`
  }
  if (agent === 'codex') {
    // Codex：终端命令提示符
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 8 10 12 5 16" /><line x1="12" y1="16" x2="19" y2="16" /></svg>`
  }
  if (agent === 'claude') {
    // Claude：八芒星芒
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.8 5.8l12.4 12.4M18.2 5.8 5.8 18.2" /></svg>`
  }
  // Grok 及其他：斜杠轨道环
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="7" /><path d="M7 17 17 7" /></svg>`
}

/** 全局界面状态 */
const state = {
  sessions: [],
  counts: { all: 0, antigravity: 0, claude: 0, codex: 0, grok: 0 },
  totalSizeBytes: 0,
  loading: true,
  activeAgent: 'all',
  query: '',
  sortBy: 'newest',
  hideSubagents: false,
  selectMode: false,
  selectedUids: new Set(),
  // 详情页状态
  currentDetail: null,
  detailLoading: false,
  detailFilter: '',
  // 待确认删除的会话列表
  pendingDeleteSessions: []
}

/** DOM 引用集合 */
const els = {
  listView: document.getElementById('listView'),
  detailView: document.getElementById('detailView'),
  headerMeta: document.getElementById('headerMeta'),
  storageBar: document.getElementById('storageBar'),
  storageLegend: document.getElementById('storageLegend'),
  toggleSelectBtn: document.getElementById('toggleSelectBtn'),
  toggleSelectLabel: document.querySelector('#toggleSelectBtn span'),
  refreshBtn: document.getElementById('refreshBtn'),
  searchInput: document.getElementById('searchInput'),
  clearSearchBtn: document.getElementById('clearSearchBtn'),
  agentTabs: document.getElementById('agentTabs'),
  hideSubagentsChk: document.getElementById('hideSubagentsChk'),
  sortSelect: document.getElementById('sortSelect'),
  sessionList: document.getElementById('sessionList'),
  bulkBar: document.getElementById('bulkBar'),
  selectAllBtn: document.getElementById('selectAllBtn'),
  bulkCount: document.getElementById('bulkCount'),
  cancelSelectBtn: document.getElementById('cancelSelectBtn'),
  bulkDeleteBtn: document.getElementById('bulkDeleteBtn'),
  // 详情页 DOM
  backBtn: document.getElementById('backBtn'),
  resumeBtn: document.getElementById('resumeBtn'),
  exportBtn: document.getElementById('exportBtn'),
  revealBtn: document.getElementById('revealBtn'),
  detailDeleteBtn: document.getElementById('detailDeleteBtn'),
  detailAgentPill: document.getElementById('detailAgentPill'),
  detailOriginTag: document.getElementById('detailOriginTag'),
  detailRunningPill: document.getElementById('detailRunningPill'),
  detailTitle: document.getElementById('detailTitle'),
  detailSubMeta: document.getElementById('detailSubMeta'),
  detailFilterInput: document.getElementById('detailFilterInput'),
  detailMatchCount: document.getElementById('detailMatchCount'),
  detailBanner: document.getElementById('detailBanner'),
  messageList: document.getElementById('messageList'),
  detailScroller: document.getElementById('detailScroller'),
  // 弹窗与提示
  deleteDialog: document.getElementById('deleteDialog'),
  deleteDialogDesc: document.getElementById('deleteDialogDesc'),
  deletePreviewList: document.getElementById('deletePreviewList'),
  toastEl: document.getElementById('toastEl'),
  toastText: document.getElementById('toastText'),
  liveAnnouncer: document.getElementById('liveAnnouncer')
}

// Windows 仍由系统决定是否允许回收，提示用户留意系统确认框。
if (isWindows) {
  els.bulkDeleteBtn.textContent = '移入回收站'
  els.detailDeleteBtn.setAttribute('aria-label', '移入回收站')
  document.getElementById('deleteDialogTitle').textContent = '移入系统回收站？'
  els.deleteDialog.querySelector('.dialog-safety-note').textContent =
    '如 Windows 提示永久删除，请取消操作。'
  els.deleteDialog.querySelector('[value="confirm"]').textContent = '确认移入回收站'
}

let toastTimer = null

/** 严格 HTML 转义，防止聊天正文中的特殊标签触发 XSS */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 格式化文件体积（自动晋级 B / KB / MB / GB） */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/** 格式化友好的中文相对时间 */
function formatRelativeTime(ms) {
  if (!ms) return ''
  const diff = Date.now() - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`

  const date = new Date(ms)
  const now = new Date()
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')

  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hh}:${mm}`
  }

  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  if (date.getFullYear() === now.getFullYear()) {
    return `${m}/${d} ${hh}:${mm}`
  }
  return `${date.getFullYear()}/${m}/${d}`
}

/** 格式化完整时间戳（详情页使用） */
function formatFullTime(ms) {
  if (!ms) return ''
  const date = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 按时间将记录分为“今天 / 昨天 / 近 7 天 / 近 30 天 / 更早” */
function getTimeBucket(ms) {
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dayMs = 86_400_000
  if (ms >= startOfToday) return '今天'
  if (ms >= startOfToday - dayMs) return '昨天'
  if (ms >= startOfToday - 7 * dayMs) return '近 7 天'
  if (ms >= startOfToday - 30 * dayMs) return '近 30 天'
  return '更早'
}

/** 展示轻量 Toast 提示（模态弹窗打开时延后，遵循可访问性规范） */
function showToast(message, isError = false) {
  if (!els.toastEl || els.deleteDialog.open) return
  els.toastText.textContent = message
  els.toastEl.classList.toggle('is-error', isError)

  if (typeof els.toastEl.showPopover === 'function') {
    try {
      if (els.toastEl.matches(':popover-open')) {
        els.toastEl.hidePopover()
      }
      els.toastEl.showPopover()
    } catch {
      els.toastEl.style.display = 'flex'
    }
  } else {
    els.toastEl.style.display = 'flex'
  }

  // 无障碍播报（优先 ariaNotify，回退 ARIA live region）
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message)
  } else if (els.liveAnnouncer) {
    els.liveAnnouncer.textContent = ''
    requestAnimationFrame(() => {
      els.liveAnnouncer.textContent = message
    })
  }

  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    // 若用户焦点停留在 Toast 按钮上，不强制抢走
    if (els.toastEl.contains(document.activeElement)) return
    if (typeof els.toastEl.hidePopover === 'function') {
      try {
        if (els.toastEl.matches(':popover-open')) els.toastEl.hidePopover()
      } catch {
        els.toastEl.style.display = 'none'
      }
    } else {
      els.toastEl.style.display = 'none'
    }
  }, 3600)
}

/** 安全地将消息正文渲染为轻量排版 HTML（支持代码块、行内代码、加粗与搜索高亮） */
function renderMessageBody(rawText, highlightQuery) {
  const text = String(rawText || '')
  const codeBlockRegex = /```([\w-]*)\n?([\s\S]*?)```/g
  const segments = []
  let lastIndex = 0
  let match

  while ((match = codeBlockRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) })
    }
    segments.push({ type: 'code', value: match[2].replace(/\n$/, '') })
    lastIndex = codeBlockRegex.lastIndex
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) })
  }

  const applyHighlight = (safeHtml) => {
    if (!highlightQuery) return safeHtml
    const escapedNeedle = escapeHtml(highlightQuery).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (!escapedNeedle) return safeHtml
    // 仅在 HTML 标签外执行高亮替换，避免破坏标签结构
    return safeHtml.replace(
      new RegExp(`(?![^<]*>)(${escapedNeedle})`, 'gi'),
      '<mark>$1</mark>'
    )
  }

  return segments
    .map((seg) => {
      if (seg.type === 'code') {
        return `<pre><code>${applyHighlight(escapeHtml(seg.value))}</code></pre>`
      }
      // 按双换行分段，支持行内代码与加粗
      const paragraphs = seg.value.split(/\n{2,}/).filter((p) => p.trim().length > 0)
      return paragraphs
        .map((para) => {
          let html = escapeHtml(para)
          html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>')
          html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          html = html.replace(/\n/g, '<br />')
          return `<p>${applyHighlight(html)}</p>`
        })
        .join('')
    })
    .join('')
}

/** 计算经过搜索、助手分类、子任务过滤和排序后的可见列表 */
function getVisibleSessions() {
  const q = state.query.trim().toLowerCase()
  const filtered = state.sessions.filter((s) => {
    if (state.activeAgent !== 'all' && s.agent !== state.activeAgent) return false
    if (state.hideSubagents && s.isSubagent) return false
    if (!q) return true
    const haystack = [
      s.title,
      s.projectName || '',
      s.cwd || '',
      s.originLabel || '',
      AGENT_LABELS[s.agent] || s.agent,
      s.branch || ''
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  })

  filtered.sort((a, b) => {
    if (state.sortBy === 'messages') {
      return (b.messageCount || 0) - (a.messageCount || 0) || b.updatedAt - a.updatedAt
    }
    if (state.sortBy === 'size') {
      return b.sizeBytes - a.sizeBytes || b.updatedAt - a.updatedAt
    }
    return b.updatedAt - a.updatedAt
  })

  return filtered
}

/** 渲染顶部分色空间占比条与精简助手图例 */
function renderStorageOverview() {
  if (!els.storageBar || !els.storageLegend) return

  // 统计各助手占用的真实磁盘字节数
  const bytesByAgent = { antigravity: 0, codex: 0, claude: 0, grok: 0 }
  for (const s of state.sessions) {
    if (s.agent in bytesByAgent) {
      bytesByAgent[s.agent] += Math.max(0, s.sizeBytes || 0)
    }
  }

  const totalBytes = Object.values(bytesByAgent).reduce((sum, n) => sum + n, 0)
  const activeAgents = AGENT_ORDER.filter((key) => (state.counts[key] || 0) > 0)

  if (totalBytes <= 0 || activeAgents.length === 0) {
    els.storageBar.innerHTML = ''
    els.storageLegend.innerHTML = state.loading
      ? '<span class="legend-item">正在统计各助手占用…</span>'
      : '<span class="legend-item">暂无本地归档</span>'
    return
  }

  els.storageBar.innerHTML = activeAgents
    .filter((key) => bytesByAgent[key] > 0)
    .map((key) => {
      const pct = Math.max(2, (bytesByAgent[key] / totalBytes) * 100)
      const label = AGENT_LABELS[key] || key
      const tip = `${label}：${state.counts[key] || 0} 条 · ${formatBytes(bytesByAgent[key])}`
      return `<span class="storage-seg agent-${escapeHtml(key)}" style="width:${pct.toFixed(2)}%" title="${escapeHtml(tip)}"></span>`
    })
    .join('')

  els.storageLegend.innerHTML = activeAgents
    .slice(0, 3)
    .map((key) => {
      const label = AGENT_LABELS[key] || key
      const count = state.counts[key] || 0
      const tip = `${label} 共占用 ${formatBytes(bytesByAgent[key])}`
      return `<span class="legend-item agent-${escapeHtml(key)}" title="${escapeHtml(tip)}"><span class="legend-dot" aria-hidden="true"></span>${escapeHtml(label)} ${count}</span>`
    })
    .join('')
}

/** 渲染顶部计数、各分类角标、空间分布及批量操作栏状态 */
function renderHeaderAndTabs() {
  if (state.loading && state.sessions.length === 0) {
    els.headerMeta.textContent = '正在扫描本地记录…'
  } else {
    els.headerMeta.textContent = `${state.sessions.length} 条记录 · ${formatBytes(state.totalSizeBytes)}`
  }

  renderStorageOverview()

  for (const key of ['all', 'antigravity', 'claude', 'codex', 'grok']) {
    const countNode = els.agentTabs.querySelector(`[data-count="${key}"]`)
    if (countNode) countNode.textContent = String(state.counts[key] ?? 0)
  }

  els.agentTabs.querySelectorAll('.agent-tab').forEach((btn) => {
    const active = btn.dataset.agent === state.activeAgent
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-pressed', String(active))
  })

  els.toggleSelectBtn.setAttribute('aria-pressed', String(state.selectMode))
  els.toggleSelectLabel.textContent = state.selectMode ? '完成' : '多选'
  els.bulkBar.hidden = !state.selectMode

  const selectedCount = state.selectedUids.size
  els.bulkCount.textContent = `已选 ${selectedCount} 项`
  els.bulkDeleteBtn.disabled = selectedCount === 0
}

/** 渲染单条冰川霜雾会话卡：左侧专属助手图腾，右侧时间/体积与悬浮快捷操作 */
function renderSessionRowHtml(s) {
  const isSelected = state.selectedUids.has(s.uid)
  const agentName = AGENT_LABELS[s.agent] || s.agent
  const agentClass = `agent-${escapeHtml(s.agent)}`
  const rawTitle = String(s.title || '').trim()
  const title = escapeHtml(rawTitle)
  const isUnnamed = rawTitle.startsWith('未命名')
  const isPathTitle = rawTitle.startsWith('/') || rawTitle.startsWith('~/')
  const titleClasses = ['row-title', isUnnamed ? 'is-unnamed' : '', isPathTitle ? 'is-path' : '']
    .filter(Boolean)
    .join(' ')

  // 合并项目名与 Git 分支为一个紧凑标签，减少碎片视觉干扰
  const projectLabel = s.projectName || s.originLabel || ''
  const contextChip = projectLabel && s.branch
    ? `${projectLabel} · ${s.branch}`
    : projectLabel || s.branch || ''

  const stats = []
  if (s.messageCount !== null) stats.push(`${s.messageCount} 条`)
  stats.push(formatBytes(s.sizeBytes))
  const isHeavy = s.sizeBytes >= HEAVY_SESSION_BYTES

  const rowLeadingHtml = state.selectMode
    ? `<div class="row-check">
        <input
          type="checkbox"
          data-action="toggle-check"
          data-uid="${escapeHtml(s.uid)}"
          ${isSelected ? 'checked' : ''}
          ${s.running ? 'disabled title="对话运行中，无法批量删除"' : ''}
          aria-label="选择 ${title}"
        />
      </div>`
    : `<span class="row-icon ${agentClass}" aria-hidden="true">${renderAgentIconSvg(s.agent)}</span>`

  const hoverActionsHtml = state.selectMode
    ? ''
    : `<div class="row-actions">
        <button
          type="button"
          class="row-action-btn"
          data-action="reveal"
          data-uid="${escapeHtml(s.uid)}"
          title="打开文件位置"
          aria-label="打开文件位置"
        >
          <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
          </svg>
        </button>
        <button
          type="button"
          class="row-action-btn is-danger"
          data-action="delete"
          data-uid="${escapeHtml(s.uid)}"
          ${s.running ? 'disabled title="运行中的对话暂不可删除"' : `title="移入系统${trashName}"`}
          aria-label="删除聊天记录"
        >
          <svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 6h18" />
            <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
          </svg>
        </button>
      </div>`

  const rowClasses = [
    'session-row',
    agentClass,
    s.running ? 'is-running' : '',
    isSelected ? 'is-selected' : ''
  ]
    .filter(Boolean)
    .join(' ')

  return `
    <article
      class="${rowClasses}"
      data-uid="${escapeHtml(s.uid)}"
    >
      ${rowLeadingHtml}
      <div class="row-body">
        <div class="row-top">
          <h3 class="${titleClasses}" title="${title}">
            ${state.selectMode ? title : `<button type="button" class="row-open">${title}</button>`}
          </h3>
          <time class="row-time" title="${escapeHtml(formatFullTime(s.updatedAt))}">${escapeHtml(formatRelativeTime(s.updatedAt))}</time>
        </div>
        <div class="row-bottom">
          <div class="row-meta">
            <span class="agent-label ${agentClass}">${escapeHtml(agentName)}</span>
            ${s.running ? '<span class="running-pill" title="对话正在运行或刚刚更新"><span class="live-dot" aria-hidden="true"></span><span>运行中</span></span>' : ''}
            ${s.isSubagent ? '<span class="subagent-tag">子任务</span>' : ''}
            ${contextChip ? `<span class="project-chip" title="${escapeHtml(s.cwd || contextChip)}">${escapeHtml(contextChip)}</span>` : ''}
          </div>
          <span class="row-stats ${isHeavy ? 'is-heavy' : ''}" title="${isHeavy ? '体积较大，可按需整理回收' : ''}">${escapeHtml(stats.join(' · '))}</span>
        </div>
      </div>
      ${hoverActionsHtml}
    </article>
  `
}

/** 渲染列表视图（骨架屏、空状态和时间分组）。 */
function renderSessionList() {
  renderHeaderAndTabs()

  if (state.loading && state.sessions.length === 0) {
    els.sessionList.innerHTML = Array.from({ length: 5 }, () => '<div class="skeleton-card"></div>').join('')
    return
  }

  const visible = getVisibleSessions()
  if (visible.length === 0) {
    const hasFilter = Boolean(state.query.trim() || state.activeAgent !== 'all' || state.hideSubagents)
    els.sessionList.innerHTML = `
      <div class="empty-state">
        <span class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 4v-4H6a2 2 0 0 1-2-2V6" />
          </svg>
        </span>
        <p class="empty-title">${hasFilter ? '没有找到匹配的聊天记录' : '暂时还没有本地聊天记录'}</p>
        <p class="empty-desc">${hasFilter ? '换个关键词试试，或切回「全部」助手查看。' : '在 Orca 或其他本地 AI 助手聊过之后，点击右上角刷新即可查看。'}</p>
      </div>
    `
    return
  }

  // 按最新排序时开启时间分组；按消息数/体积排序时直接平铺展示更直观
  if (state.sortBy !== 'newest') {
    els.sessionList.innerHTML = `
      <div class="time-group">
        <div class="group-header">
          <h2>排序结果</h2>
          <span class="group-count">${visible.length} 条</span>
        </div>
        ${visible.map(renderSessionRowHtml).join('')}
      </div>
    `
    return
  }

  const buckets = new Map()
  for (const s of visible) {
    const label = getTimeBucket(s.updatedAt)
    if (!buckets.has(label)) buckets.set(label, [])
    buckets.get(label).push(s)
  }

  const html = []
  for (const [label, items] of buckets.entries()) {
    html.push(`
      <div class="time-group">
        <div class="group-header">
          <h2>${escapeHtml(label)}</h2>
          <span class="group-count">${items.length} 条</span>
        </div>
        ${items.map(renderSessionRowHtml).join('')}
      </div>
    `)
  }
  els.sessionList.innerHTML = html.join('')
}

/** 渲染聊天详情阅读器 */
function renderDetailView() {
  if (!state.currentDetail) {
    els.detailView.hidden = true
    els.listView.hidden = false
    return
  }

  els.listView.hidden = true
  els.detailView.hidden = false

  const { session, messages, truncated, totalMessages } = state.currentDetail
  const agentName = AGENT_LABELS[session.agent] || session.agent

  els.detailAgentPill.className = `agent-label agent-${session.agent}`
  els.detailAgentPill.textContent = agentName
  els.detailOriginTag.textContent = session.originLabel || agentName
  els.detailRunningPill.hidden = !session.running
  els.detailTitle.textContent = session.title

  const metaParts = [
    formatFullTime(session.updatedAt),
    `${totalMessages} 条消息`,
    formatBytes(session.sizeBytes)
  ]
  if (session.cwd) metaParts.push(session.cwd)
  els.detailSubMeta.textContent = metaParts.join(' · ')

  els.detailDeleteBtn.disabled = session.running
  els.detailDeleteBtn.title = session.running ? '对话运行中，请先关闭对应标签页后再删除' : `移入系统${trashName}`

  if (state.detailLoading) {
    els.detailBanner.hidden = true
    els.messageList.innerHTML = Array.from({ length: 4 }, () => '<div class="skeleton-card"></div>').join('')
    return
  }

  if (truncated) {
    els.detailBanner.hidden = false
    els.detailBanner.textContent = `对话内容较长（共 ${totalMessages} 条），当前已展示开场与最新 ${messages.length} 条消息。`
  } else {
    els.detailBanner.hidden = true
  }

  const needle = state.detailFilter.trim()
  const filteredMsgs = needle
    ? messages.filter((m) => m.text.toLowerCase().includes(needle.toLowerCase()))
    : messages

  els.detailMatchCount.textContent = needle ? `命中 ${filteredMsgs.length} 条` : ''

  if (filteredMsgs.length === 0) {
    els.messageList.innerHTML = `
      <div class="empty-state">
        <p class="empty-title">${needle ? '未在当前对话中搜到匹配内容' : '这条记录暂无可展示的对话文本'}</p>
        <p class="empty-desc">${needle ? '试试缩短或更换筛选词。' : '可能仅包含工具调用日志，可点右上角打开源文件位置。'}</p>
      </div>
    `
    return
  }

  const agentClass = `agent-${escapeHtml(session.agent)}`
  els.messageList.innerHTML = filteredMsgs
    .map((msg, idx) => {
      const isUser = msg.role === 'user'
      const roleLabel = isUser ? '我' : agentName
      const timeStr = msg.timestamp ? formatRelativeTime(msg.timestamp) : ''
      return `
        <article class="msg-card ${isUser ? 'msg-user' : `msg-assistant ${agentClass}`}">
          <div class="msg-head">
            <span class="msg-role">
              <span>${escapeHtml(roleLabel)}</span>
              ${timeStr ? `<span class="msg-time">${escapeHtml(timeStr)}</span>` : ''}
            </span>
            <button type="button" class="msg-copy-btn" data-copy-idx="${idx}">复制</button>
          </div>
          <div class="msg-content">${renderMessageBody(msg.text, needle)}</div>
        </article>
      `
    })
    .join('')

  // 缓存当前可见消息供复制使用
  els.messageList._renderedMessages = filteredMsgs
}

/** 从 Worker 拉取全量聊天记录 */
async function fetchSessions(refresh = false) {
  state.loading = true
  els.refreshBtn.classList.add('is-spinning')
  renderSessionList()

  try {
    const res = await window.orca.plugin.request('sessions.list', { refresh })
    state.sessions = res.sessions || []
    state.counts = res.counts || { all: 0, antigravity: 0, claude: 0, codex: 0, grok: 0 }
    state.totalSizeBytes = res.totalSizeBytes || 0

    // 清理已不存在的选中项
    const existing = new Set(state.sessions.map((s) => s.uid))
    for (const uid of [...state.selectedUids]) {
      if (!existing.has(uid)) state.selectedUids.delete(uid)
    }

    if (refresh) {
      showToast(`已刷新，共扫描到 ${state.sessions.length} 条记录`)
    }
  } catch (err) {
    showToast(`加载失败：${err?.message || '未知错误'}`, true)
  } finally {
    state.loading = false
    els.refreshBtn.classList.remove('is-spinning')
    renderSessionList()
  }
}

/** 打开单条会话详情阅读器 */
async function openSessionDetail(uid) {
  const summary = state.sessions.find((s) => s.uid === uid)
  if (!summary) return

  state.detailFilter = ''
  els.detailFilterInput.value = ''
  els.detailMatchCount.textContent = ''
  state.detailLoading = true
  const pendingDetail = { session: summary, messages: [], truncated: false, totalMessages: summary.messageCount || 0 }
  state.currentDetail = pendingDetail
  renderDetailView()
  els.backBtn.focus({ preventScroll: true })
  els.detailScroller.scrollTop = 0

  try {
    const detail = await window.orca.plugin.request('sessions.read', { uid })
    if (state.currentDetail !== pendingDetail) return
    state.currentDetail = detail
  } catch (err) {
    if (state.currentDetail !== pendingDetail) return
    showToast(`读取详情失败：${err?.message || '未知错误'}`, true)
  }
  state.detailLoading = false
  renderDetailView()
}

/** 从详情返回时，把键盘焦点还给打开过的记录。 */
function returnToSessionList() {
  const uid = state.currentDetail?.session.uid
  state.currentDetail = null
  renderDetailView()
  const rowButton = els.sessionList.querySelector(`.session-row[data-uid="${CSS.escape(uid || '')}"] .row-open`)
  const focusTarget = rowButton || els.searchInput
  focusTarget.focus({ preventScroll: true })
}

/** 弹出删除确认框（移入废纸篓前二次确认） */
function requestDeleteSessions(sessions) {
  const deletable = sessions.filter((s) => !s.running)
  const skippedRunning = sessions.length - deletable.length

  if (deletable.length === 0) {
    showToast('选中的对话正在运行中，请先关闭对应标签页后再清理', true)
    return
  }

  state.pendingDeleteSessions = deletable
  const totalBytes = deletable.reduce((acc, s) => acc + s.sizeBytes, 0)
  const extraTip = skippedRunning > 0 ? `（已自动跳过 ${skippedRunning} 条运行中的对话）` : ''

  els.deleteDialogDesc.textContent =
    deletable.length === 1
      ? `确定将这条聊天记录（约 ${formatBytes(totalBytes)}）移入系统${trashName}吗？`
      : `确定将这 ${deletable.length} 条聊天记录（共约 ${formatBytes(totalBytes)}）移入系统${trashName}吗？${extraTip}`

  const previewItems = deletable.slice(0, 6).map((s) => {
    const label = AGENT_LABELS[s.agent] || s.agent
    return `<li>[${escapeHtml(label)}] ${escapeHtml(s.title)}</li>`
  })
  if (deletable.length > 6) {
    previewItems.push(`<li>… 以及其余 ${deletable.length - 6} 条记录</li>`)
  }
  els.deletePreviewList.innerHTML = previewItems.join('')

  els.deleteDialog.returnValue = ''
  els.deleteDialog.showModal()
}

/** 执行移入废纸篓操作并更新界面 */
async function executePendingDelete() {
  const targets = state.pendingDeleteSessions
  state.pendingDeleteSessions = []
  if (!targets.length) return

  try {
    const res = await window.orca.plugin.request('sessions.delete', {
      uids: targets.map((s) => s.uid)
    })

    if (res.deletedUids.length > 0) {
      const removedSet = new Set(res.deletedUids)
      state.sessions = state.sessions.filter((s) => !removedSet.has(s.uid))
      for (const uid of res.deletedUids) state.selectedUids.delete(uid)

      // 重新统计分类计数和占用空间
      const counts = { all: state.sessions.length, antigravity: 0, claude: 0, codex: 0, grok: 0 }
      let totalSize = 0
      for (const s of state.sessions) {
        counts[s.agent] = (counts[s.agent] || 0) + 1
        totalSize += s.sizeBytes
      }
      state.counts = counts
      state.totalSizeBytes = totalSize

      // 如果正在看的详情被删了，自动退回列表
      if (state.currentDetail && removedSet.has(state.currentDetail.session.uid)) {
        state.currentDetail = null
        renderDetailView()
      }
      renderSessionList()

      const freedText = formatBytes(res.freedBytes)
      if (res.failed.length > 0) {
        showToast(`已移入${trashName} ${res.deletedUids.length} 条（共 ${freedText}），${res.failed.length} 条跳过`)
      } else {
        showToast(`已将 ${res.deletedUids.length} 条记录移入${trashName}，共 ${freedText}`)
      }
    } else if (res.failed.length > 0) {
      showToast(res.failed[0].reason || `未能移入${trashName}`, true)
    }
  } catch (err) {
    showToast(`删除失败：${err?.message || '未知错误'}`, true)
  }
}

/** 将当前详情页聊天记录导出为标准 Markdown（走 Orca 官方 files.saveAs） */
async function exportCurrentDetailAsMarkdown() {
  if (!state.currentDetail) return
  const { session, messages } = state.currentDetail
  const agentName = AGENT_LABELS[session.agent] || session.agent
  const lines = [
    `# ${session.title}`,
    '',
    `- 助手：${agentName} (${session.originLabel})`,
    `- 时间：${formatFullTime(session.updatedAt)}`,
    session.cwd ? `- 项目：${session.cwd}` : null,
    `- 消息数：${messages.length}`,
    '',
    '---',
    ''
  ].filter((line) => line !== null)

  for (const msg of messages) {
    const who = msg.role === 'user' ? '## 我' : `## ${agentName}`
    lines.push(who, '', msg.text, '')
  }

  const safeName = session.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 48) || 'chat-archive'
  if (window.orca?.files?.saveAs) {
    const res = await window.orca.files.saveAs({
      suggestedName: `${safeName}.md`,
      mimeType: 'text/markdown',
      data: lines.join('\n')
    })
    if (res.status === 'saved') {
      showToast('已导出为 Markdown 文件')
    }
  } else {
    showToast('当前环境不支持文件导出对话框', true)
  }
}

/** 绑定所有界面交互事件 */
function bindEvents() {
  // 监听 Orca 主题切换，动态同步 html class
  if (window.orca?.on) {
    window.orca.on('theme', (theme) => {
      document.documentElement.classList.toggle('dark', theme?.colorScheme === 'dark')
      document.documentElement.classList.toggle('light', theme?.colorScheme === 'light')
    })
  }

  // 监听 Worker 推送的变更通知（例如其他视图删完后同步刷新）
  if (window.orca?.plugin?.on) {
    window.orca.plugin.on('sessions.updated', () => {
      if (!state.loading) void fetchSessions(false)
    })
  }

  // 刷新按钮
  els.refreshBtn.addEventListener('click', () => {
    void fetchSessions(true)
  })

  // 多选模式切换
  els.toggleSelectBtn.addEventListener('click', () => {
    state.selectMode = !state.selectMode
    if (!state.selectMode) state.selectedUids.clear()
    renderSessionList()
  })

  els.cancelSelectBtn.addEventListener('click', () => {
    state.selectMode = false
    state.selectedUids.clear()
    renderSessionList()
  })

  // 全选 / 取消全选当前筛选结果（自动跳过运行中的会话）
  els.selectAllBtn.addEventListener('click', () => {
    const deletableVisible = getVisibleSessions().filter((s) => !s.running)
    const allSelected = deletableVisible.length > 0 && deletableVisible.every((s) => state.selectedUids.has(s.uid))
    if (allSelected) {
      for (const s of deletableVisible) state.selectedUids.delete(s.uid)
    } else {
      for (const s of deletableVisible) state.selectedUids.add(s.uid)
    }
    renderSessionList()
  })

  // 批量移入废纸篓
  els.bulkDeleteBtn.addEventListener('click', () => {
    const selected = state.sessions.filter((s) => state.selectedUids.has(s.uid))
    requestDeleteSessions(selected)
  })

  // 搜索框输入与清空
  els.searchInput.addEventListener('input', () => {
    state.query = els.searchInput.value
    els.clearSearchBtn.hidden = !state.query
    renderSessionList()
  })

  els.clearSearchBtn.addEventListener('click', () => {
    state.query = ''
    els.searchInput.value = ''
    els.clearSearchBtn.hidden = true
    els.searchInput.focus()
    renderSessionList()
  })

  // 按 / 快捷聚焦搜索框，按 Esc 从详情页返回列表
  document.addEventListener('keydown', (e) => {
    if (els.deleteDialog.open) return
    if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && !state.currentDetail) {
      e.preventDefault()
      els.searchInput.focus()
    } else if (e.key === 'Escape' && state.currentDetail && document.activeElement !== els.detailFilterInput) {
      returnToSessionList()
    }
  })

  // 助手分类切换
  els.agentTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.agent-tab')
    if (!tab) return
    state.activeAgent = tab.dataset.agent || 'all'
    renderSessionList()
  })

  // 隐藏子任务开关
  els.hideSubagentsChk.addEventListener('change', () => {
    state.hideSubagents = els.hideSubagentsChk.checked
    renderSessionList()
  })

  // 排序切换
  els.sortSelect.addEventListener('change', () => {
    state.sortBy = els.sortSelect.value
    renderSessionList()
  })

  // 归档行和行内操作共用点击代理，原生按钮也能通过键盘打开。
  els.sessionList.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-action]')
    if (actionBtn) {
      e.stopPropagation()
      const uid = actionBtn.dataset.uid
      const action = actionBtn.dataset.action
      if (action === 'toggle-check') {
        if (actionBtn.checked) state.selectedUids.add(uid)
        else state.selectedUids.delete(uid)
        renderSessionList()
        els.sessionList.querySelector(`input[data-uid="${CSS.escape(uid)}"]`)?.focus({ preventScroll: true })
        return
      }
      if (action === 'delete') {
        const target = state.sessions.find((s) => s.uid === uid)
        if (target) requestDeleteSessions([target])
        return
      }
      if (action === 'reveal') {
        const res = await window.orca.plugin.request('sessions.reveal', { uid })
        showToast(res.message, !res.ok)
        return
      }
    }

    const row = e.target.closest('.session-row')
    if (!row) return
    const uid = row.dataset.uid
    const session = state.sessions.find((s) => s.uid === uid)
    if (!session) return

    if (state.selectMode) {
      if (session.running) {
        showToast('运行中的对话暂不可勾选删除', true)
        return
      }
      if (state.selectedUids.has(uid)) state.selectedUids.delete(uid)
      else state.selectedUids.add(uid)
      renderSessionList()
    } else {
      void openSessionDetail(uid)
    }
  })

  // 详情页返回
  els.backBtn.addEventListener('click', returnToSessionList)

  // 详情页内搜索过滤
  els.detailFilterInput.addEventListener('input', () => {
    state.detailFilter = els.detailFilterInput.value
    renderDetailView()
  })

  // 详情页：一键继续对话
  els.resumeBtn.addEventListener('click', async () => {
    if (!state.currentDetail) return
    const res = await window.orca.plugin.request('sessions.resume', {
      uid: state.currentDetail.session.uid
    })
    showToast(res.message, !res.ok)
  })

  // 详情页：导出 Markdown
  els.exportBtn.addEventListener('click', () => {
    void exportCurrentDetailAsMarkdown()
  })

  // 详情页：定位源文件
  els.revealBtn.addEventListener('click', async () => {
    if (!state.currentDetail) return
    const res = await window.orca.plugin.request('sessions.reveal', {
      uid: state.currentDetail.session.uid
    })
    showToast(res.message, !res.ok)
  })

  // 详情页：删除当前会话
  els.detailDeleteBtn.addEventListener('click', () => {
    if (!state.currentDetail) return
    requestDeleteSessions([state.currentDetail.session])
  })

  // 详情页：复制单条消息
  els.messageList.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy-idx]')
    if (!btn) return
    const idx = Number(btn.dataset.copyIdx)
    const msg = els.messageList._renderedMessages?.[idx]
    if (!msg) return
    try {
      await navigator.clipboard.writeText(msg.text)
      showToast('已复制该条消息')
    } catch {
      showToast('复制失败，请手动选中文本复制', true)
    }
  })

  // 原生 <dialog> 关闭监听：读取 returnValue 后必须清零，防止残留状态
  els.deleteDialog.addEventListener('close', () => {
    const choice = els.deleteDialog.returnValue
    els.deleteDialog.returnValue = ''
    if (choice === 'confirm') {
      void executePendingDelete()
    } else {
      state.pendingDeleteSessions = []
    }
  })

  // 不支持 closedby="any" 的浏览器降级：点击背景遮罩区域可轻触关闭
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    let pressedOutside = false
    els.deleteDialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e, els.deleteDialog)
    })
    els.deleteDialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e, els.deleteDialog)) {
        els.deleteDialog.close('cancel')
      }
    })
  }
}

// 初始化入口
bindEvents()
void fetchSessions(false)
