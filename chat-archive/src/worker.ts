/**
 * 对话归档插件 Worker 进程入口
 * 负责响应面板请求（扫描会话、读取聊天全文、安全移入废纸篓、一键恢复会话、文件定位），
 * 并维护状态栏计数徽标与打开面板快捷键命令。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentKind, SessionsListResult, SessionSummary } from './protocol'
import {
  getDefaultRoots,
  readSessionDetail,
  revealSessionFile,
  scanAllSessions,
  trashSessions,
  type HostSessionMeta
} from './scanner'

const execFileAsync = promisify(execFile)

/** 内存缓存：避免面板重复切换时频繁全盘扫描 */
let cachedSessions: SessionSummary[] = []
let lastScannedAt = 0
const CACHE_TTL_MS = 12_000

/** 从 Orca 宿主安全获取历史会话索引元数据（用于标记 running 状态与工作区归属） */
async function fetchHostSessions(orca: OrcaWorkerApi): Promise<HostSessionMeta[]> {
  if (!orca.host.has('agent.listSessions')) return []
  try {
    const res = await orca.host.call('agent.listSessions', { limit: 200 })
    return res.sessions.map((s) => ({
      sessionId: s.sessionId,
      agent: s.agent,
      title: s.title,
      workspaceId: s.workspaceId,
      branch: s.branch,
      messageCount: s.messageCount,
      totalTokens: s.totalTokens,
      running: s.running
    }))
  } catch (err) {
    orca.log(`读取宿主历史元数据跳过: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/** 汇总统计列表输出，并顺手刷新底部状态栏的会话数量显示 */
function buildListResult(sessions: SessionSummary[], scanMs: number, scannedAt: number): SessionsListResult {
  const counts: Record<'all' | AgentKind, number> = {
    all: sessions.length,
    antigravity: 0,
    claude: 0,
    codex: 0,
    grok: 0
  }
  let totalSizeBytes = 0
  for (const s of sessions) {
    counts[s.agent] += 1
    totalSizeBytes += s.sizeBytes
  }
  return {
    sessions,
    counts,
    totalSizeBytes,
    scanMs,
    scannedAt
  }
}

/** 更新底部状态栏按钮上的会话数量徽标 */
async function syncStatusBar(orca: OrcaWorkerApi, total: number): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    await orca.host.call('statusBar.update', {
      id: 'chat-archive-entry',
      text: total > 0 ? `对话归档 · ${total}` : '对话归档',
      tooltip: `共索引 ${total} 条本地聊天记录，点击打开对话归档面板 (⌘⌥H)`
    })
  } catch {
    // 忽略非桌面端或暂不可用时的状态栏更新异常
  }
}

/** 加载（或按需刷新）全量本地聊天记录 */
async function loadSessions(orca: OrcaWorkerApi, forceRefresh = false): Promise<SessionsListResult> {
  const now = Date.now()
  if (!forceRefresh && cachedSessions.length > 0 && now - lastScannedAt < CACHE_TTL_MS) {
    return buildListResult(cachedSessions, 0, lastScannedAt)
  }

  const start = Date.now()
  const hostSessions = await fetchHostSessions(orca)
  const sessions = await scanAllSessions(getDefaultRoots(), hostSessions)
  const scanMs = Date.now() - start

  cachedSessions = sessions
  lastScannedAt = Date.now()

  void syncStatusBar(orca, sessions.length)
  return buildListResult(sessions, scanMs, lastScannedAt)
}

/** 精准唤起右侧边栏的「对话归档」面板 */
async function openArchivePanel(orca: OrcaWorkerApi): Promise<void> {
  const cliBin = process.env.ORCA_CLI_COMMAND || 'orca'
  try {
    await execFileAsync(cliBin, ['plugin', 'open', 'local.chat-archive', '--panel', 'chat-archive', '--json'], {
      timeout: 4000
    })
    return
  } catch {
    // 如果 CLI 暂不可达，则退化为切换右侧边栏
  }
  if (orca.host.has('commands.run')) {
    await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
  }
}

/** Worker 激活主入口（必须是默认导出） */
export default function activate(orca: OrcaWorkerApi): void {
  // 启动后异步预热一次计数，让底部状态栏立即展示真实条数
  void loadSessions(orca, true).catch(() => undefined)

  // 注册快捷命令：点击底部状态栏或按 ⌘⌥H 时直接展开对话归档面板
  orca.commands.register('chat-archive.open', async () => {
    await openArchivePanel(orca)
    return '已打开对话归档面板'
  })

  // 1. 获取全部聊天记录列表
  orca.panels.handle('sessions.list', async (input) => {
    const refresh = Boolean(input && typeof input === 'object' && input.refresh)
    return loadSessions(orca, refresh)
  })

  // 2. 读取单条聊天记录的完整消息内容
  orca.panels.handle('sessions.read', async (input) => {
    if (!input?.uid) {
      const err = new Error('缺少会话 uid') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }
    if (cachedSessions.length === 0) {
      await loadSessions(orca, true)
    }
    const target = cachedSessions.find((s) => s.uid === input.uid)
    if (!target) {
      const err = new Error('未找到对应的聊天记录，请刷新列表后重试') as Error & { code: string }
      err.code = 'action_failed'
      throw err
    }
    return readSessionDetail(target)
  })

  // 3. 安全删除（移入系统废纸篓或回收站）单条或多条聊天记录
  orca.panels.handle('sessions.delete', async (input) => {
    const uids = Array.isArray(input?.uids) ? input.uids.filter((id): id is string => typeof id === 'string') : []
    if (uids.length === 0) {
      const err = new Error('请先选择至少一条要删除的聊天记录') as Error & { code: string }
      err.code = 'invalid_params'
      throw err
    }

    // 删除前先刷新一次宿主运行状态，最大程度避免误删刚打开的活跃会话
    const latestHost = await fetchHostSessions(orca)
    const runningSet = new Set(latestHost.filter((s) => s.running).map((s) => `${s.agent}:${s.sessionId}`))

    if (cachedSessions.length === 0) {
      await loadSessions(orca, true)
    }

    const uidSet = new Set(uids)
    const targets = cachedSessions
      .filter((s) => uidSet.has(s.uid))
      .map((s) => ({
        ...s,
        running: s.running || runningSet.has(`${s.agent}:${s.sessionId}`)
      }))

    const result = await trashSessions(targets, getDefaultRoots())

    // 同步移除已删除的内存缓存条目，并广播通知面板与状态栏刷新
    if (result.deletedUids.length > 0) {
      const deletedSet = new Set(result.deletedUids)
      cachedSessions = cachedSessions.filter((s) => !deletedSet.has(s.uid))
      lastScannedAt = Date.now()
      void syncStatusBar(orca, cachedSessions.length)
      orca.panels.post('sessions.updated', { total: cachedSessions.length })
    }

    return result
  })

  // 4. 在 Orca 中一键恢复支持的会话继续聊天
  orca.panels.handle('sessions.resume', async (input) => {
    const target = cachedSessions.find((s) => s.uid === input?.uid)
    if (!target) {
      return { ok: false, message: '未找到该聊天记录，请刷新列表后重试' }
    }
    if (!orca.host.has('agent.resume')) {
      return { ok: false, message: '当前 Orca 版本不支持自动恢复该会话' }
    }

    // 优先使用会话记录的 workspaceId，否则回退到当前聚焦的工作区
    let workspaceId = target.workspaceId
    if (!workspaceId && orca.host.has('workspace.readContext')) {
      const ctx = await orca.host.call('workspace.readContext').catch(() => null)
      workspaceId = ctx?.workspaceId ?? null
    }
    if (!workspaceId) {
      return { ok: false, message: '请先在左侧选中一个工作区，再点击继续对话' }
    }

    try {
      const res = await orca.host.call('agent.resume', {
        workspaceId,
        agent: target.agent,
        sessionId: target.sessionId
      })
      return {
        ok: true,
        message: res.started ? '已在新终端标签中为你恢复该对话' : '该对话已在现有标签页中运行'
      }
    } catch (err) {
      return {
        ok: false,
        message: `恢复失败：${err instanceof Error ? err.message : String(err)}`
      }
    }
  })

  // 5. 在系统文件管理器中定位原聊天文件
  orca.panels.handle('sessions.reveal', async (input) => {
    const target = cachedSessions.find((s) => s.uid === input?.uid)
    if (!target) {
      return { ok: false, message: '未找到该聊天记录' }
    }
    try {
      await revealSessionFile(target.primaryPath)
      return { ok: true, message: '已请求定位该记录文件' }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : '无法打开文件位置'
      }
    }
  })
}
