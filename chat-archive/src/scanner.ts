/**
 * 本机 AI 助手聊天记录扫描、解析与安全回收核心模块
 * 支持扫描 Antigravity（原生与 Orca 托管）、Claude Code、Codex、Grok 四类本地会话，
 * 提供轻量列表扫描、完整对话解析，以及基于路径白名单校验的“移入废纸篓”安全删除能力。
 */

import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  AgentKind,
  ChatMessage,
  SessionDetailResult,
  SessionsDeleteResult,
  SessionSummary
} from './protocol'

const execFileAsync = promisify(execFile)

/** 可配置扫描根目录（默认指向当前用户的真实路径，测试时可替换为临时目录） */
export interface ScannerRoots {
  agyNativeRoot: string
  agyOrcaRoots: string[]
  claudeRoot: string
  codexRoot: string
  grokRoot: string
  /** Windows 交给系统回收站，测试与 macOS 使用指定目录 */
  trashDir: string | null
}

/** Orca 官方 history:read 接口补充的会话元数据 */
export interface HostSessionMeta {
  sessionId: string
  agent: string
  title?: string
  workspaceId?: string | null
  branch?: string | null
  messageCount?: number
  totalTokens?: number
  running?: boolean
}

/** 列表快速扫描时单个大文件最多读取前 128KB，Codex 因头部含大段工具定义放宽到 512KB */
const QUICK_HEAD_BYTES = 128 * 1024
const CODEX_HEAD_BYTES = 512 * 1024
/** 仅读取文件尾部字节以抓取写在末尾的 custom-title 等元信息 */
const QUICK_TAIL_BYTES = 24 * 1024
/** 详情阅读最多返回的消息条数（防止极端超长对话撑爆面板内存） */
const MAX_DETAIL_MESSAGES = 300
/** 正在活跃写入保护窗口（15 秒内有写入的会话默认禁止删除） */
const ACTIVE_WRITE_GUARD_MS = 15_000

/** 获取默认本机扫描路径配置 */
export function getDefaultRoots(
  homeDir = os.homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): ScannerRoots {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const appData = windows
    ? env.APPDATA || paths.join(homeDir, 'AppData', 'Roaming')
    : paths.join(homeDir, 'Library', 'Application Support')
  // 优先使用 Windows 宿主提供的实际配置目录，兼容重定向的漫游目录。
  const profile = windows && env.ORCA_USER_DATA_PATH && paths.isAbsolute(env.ORCA_USER_DATA_PATH)
    ? env.ORCA_USER_DATA_PATH
    : paths.join(appData, 'orca')
  const managed = paths.join(profile, 'agy-sessions')
  const agyOrcaRoots = [managed]
  // 跨盘时 Orca 无法用相对路径指向托管目录，会在 .gemini 下另建 sessions。
  const gemini = paths.join(homeDir, '.gemini')
  if (windows && paths.isAbsolute(paths.relative(gemini, managed))) {
    agyOrcaRoots.push(paths.join(gemini, 'sessions'))
  }
  return {
    agyNativeRoot: paths.join(gemini, 'antigravity'),
    agyOrcaRoots,
    claudeRoot: paths.join(homeDir, '.claude', 'projects'),
    codexRoot: paths.join(homeDir, '.codex', 'sessions'),
    grokRoot: paths.join(homeDir, '.grok', 'sessions'),
    trashDir: windows ? null : paths.join(homeDir, '.Trash')
  }
}

/** 安全检查路径是否存在，返回 stat 或 null */
async function safeStat(targetPath: string) {
  try {
    return await fs.stat(targetPath)
  } catch {
    return null
  }
}

/** 仅读取文件头部若干字节，提升几百条会话列表的扫描速度 */
async function readHeadText(
  filePath: string,
  maxBytes = QUICK_HEAD_BYTES
): Promise<{ text: string; truncated: boolean }> {
  const handle = await fs.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    const length = Math.min(stat.size, maxBytes)
    if (length <= 0) return { text: '', truncated: false }
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, 0)
    return {
      text: buf.subarray(0, bytesRead).toString('utf8'),
      truncated: stat.size > maxBytes
    }
  } finally {
    await handle.close()
  }
}

/** 读取文件尾部若干字节（用于捕获 Claude 写在文件末尾的 custom-title） */
async function readTailText(filePath: string, maxBytes = QUICK_TAIL_BYTES): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    if (stat.size <= 0) return ''
    const length = Math.min(stat.size, maxBytes)
    const start = Math.max(0, stat.size - length)
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, start)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await handle.close()
  }
}

/** 递归统计目录占用空间（限制最大深度，防止符号链接循环） */
async function getPathSizeBytes(targetPath: string, depth = 0): Promise<number> {
  if (depth > 4) return 0
  try {
    const stat = await fs.lstat(targetPath)
    if (stat.isSymbolicLink()) return 0
    if (stat.isFile()) return stat.size
    if (!stat.isDirectory()) return 0
    const entries = await fs.readdir(targetPath)
    let total = 0
    for (const name of entries) {
      total += await getPathSizeBytes(path.join(targetPath, name), depth + 1)
    }
    return total
  } catch {
    return 0
  }
}

/** 清洗并规范化标题文本：去掉多余空白和换行，截断过长字符 */
function normalizeTitle(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback
  const cleaned = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  return cleaned.length > 84 ? `${cleaned.slice(0, 84)}…` : cleaned
}

/** 从工作目录路径提炼简洁易读的项目名 */
function extractProjectName(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const normalized = cwd.replace(/\/+$/, '')
  if (!normalized) return null
  const base = path.basename(normalized)
  return base || normalized
}

/** 将时间戳字符串或数字安全转为毫秒时间戳 */
function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** 清洗消息正文中的系统上下文注入块（如 Orca Bot 摘要块、user_info、system-reminder） */
export function cleanMessageText(raw: string): string {
  return raw
    // 剔除 Orca Bot 自动附加的历史聊天参考块
    .replace(/\[Orca:[^\n]*\]\s*<<<[\s\S]*?>>>\s*/g, '')
    // 剔除单行或括弧包裹的 Orca 首轮运行指令
    .replace(/\[Orca: you are in your first run[\s\S]*?\]\s*/g, '')
    // 剔除常见的隐式系统 XML 标签块
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<git_status>[\s\S]*?<\/git_status>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    // 简化内嵌图片路径标签（含闭合标签），避免冗长本机路径污染标题与阅读器
    .replace(/<\/?image(?:\s+[^>]*)?>/gi, '')
    .trim()
}

/** 提取 Antigravity USER_INPUT 中真实的用户提问正文，剔除元数据与 Orca Bot 注入块 */
export function extractAntigravityUserText(raw: string): string {
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  const base = reqMatch && reqMatch[1].trim() ? reqMatch[1].trim() : raw.replace(/<\/?USER_REQUEST>/gi, '')
  return cleanMessageText(base)
}

/** 判断文本是否为自动注入的系统上下文（用于 Codex / Claude / Grok 降噪） */
function isInjectedSystemContext(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  const prefixes = [
    '# AGENTS.md instructions',
    '<INSTRUCTIONS>',
    '<environment_context>',
    '<permissions instructions>',
    '<system-reminder>',
    '[Orca: you are in your first run',
    '<local-command-caveat>',
    '<command-name>'
  ]
  if (prefixes.some((p) => trimmed.startsWith(p))) return true
  // 如果全文被 <system-reminder> 包裹也跳过
  if (/^<system-reminder>[\s\S]*<\/system-reminder>$/i.test(trimmed)) return true
  return false
}

/** 从多样化的消息 content 字段（字符串或内容块数组）中提取可读纯文本 */
function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    const type = typeof block.type === 'string' ? block.type : ''
    // 跳过工具调用、工具返回和内部思考块
    if (type === 'tool_use' || type === 'tool_result' || type === 'thinking') continue
    if (typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/** 解析单个 Antigravity 会话文件（支持轻量列表模式与全量详情模式） */
async function parseAntigravityTranscript(
  transcriptPath: string,
  full: boolean
): Promise<{
  title: string
  createdAt: number | null
  messageCount: number | null
  messages: ChatMessage[]
}> {
  const readRes = full
    ? { text: await fs.readFile(transcriptPath, 'utf8'), truncated: false }
    : await readHeadText(transcriptPath)
  const lines = readRes.text.split('\n')
  const messages: ChatMessage[] = []
  let firstUserText = ''
  let createdAt: number | null = null
  let turnCount = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    const ts = parseTimestamp(entry.created_at)
    if (createdAt === null && ts !== null) createdAt = ts

    const type = entry.type
    if (type === 'USER_INPUT' && typeof entry.content === 'string') {
      const text = extractAntigravityUserText(entry.content)
      if (!text) continue
      turnCount += 1
      if (!firstUserText) firstUserText = text
      if (full) {
        messages.push({ role: 'user', text, timestamp: ts })
      }
    } else if (type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') {
      const text = entry.content.trim()
      if (!text) continue
      turnCount += 1
      if (full) {
        messages.push({
          role: 'assistant',
          text,
          timestamp: ts,
          model: typeof entry.model === 'string' ? entry.model : null
        })
      }
    }
  }

  return {
    title: normalizeTitle(firstUserText, '未命名反重力对话'),
    createdAt,
    messageCount: readRes.truncated ? null : turnCount || null,
    messages
  }
}

/** 扫描 Antigravity（原生 + Orca 托管）会话列表 */
async function scanAntigravitySessions(
  roots: ScannerRoots,
  hostMap: Map<string, HostSessionMeta>
): Promise<SessionSummary[]> {
  const results: SessionSummary[] = []
  const now = Date.now()

  // 辅助函数：扫描某个 brain 目录下的所有会话子目录
  async function scanBrainDir(
    brainDir: string,
    originLabel: string,
    isNative: boolean
  ): Promise<void> {
    const brainStat = await safeStat(brainDir)
    if (!brainStat?.isDirectory()) return
    const dirs = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => [])

    await Promise.all(
      dirs.map(async (dirent) => {
        if (!dirent.isDirectory()) return
        const sessionId = dirent.name
        const sessionDir = path.join(brainDir, sessionId)
        const logsDir = path.join(sessionDir, '.system_generated', 'logs')
        const compactPath = path.join(logsDir, 'transcript.jsonl')
        const fullPath = path.join(logsDir, 'transcript_full.jsonl')

        const compactStat = await safeStat(compactPath)
        const fullStat = compactStat ? null : await safeStat(fullPath)
        const activeTranscript = compactStat ? compactPath : fullStat ? fullPath : null
        const fileStat = compactStat || fullStat
        if (!activeTranscript || !fileStat) return

        const parsed = await parseAntigravityTranscript(activeTranscript, false).catch(() => ({
          title: '未命名反重力对话',
          createdAt: null,
          messageCount: 0,
          messages: []
        }))

        // 收集关联的磁盘清理目标（原生会话额外附带 conversations/<id>.db 与 annotations/<id>*）
        const trashTargets: string[] = [sessionDir]
        let totalSize = await getPathSizeBytes(sessionDir)

        if (isNative) {
          const convBase = path.join(roots.agyNativeRoot, 'conversations')
          for (const suffix of ['.db', '.db-shm', '.db-wal', '.pb']) {
            const p = path.join(convBase, `${sessionId}${suffix}`)
            const st = await safeStat(p)
            if (st) {
              trashTargets.push(p)
              totalSize += st.size
            }
          }
          const annBase = path.join(roots.agyNativeRoot, 'annotations')
          for (const suffix of ['', '.pbtxt', '.json']) {
            const p = path.join(annBase, `${sessionId}${suffix}`)
            const st = await safeStat(p)
            if (st) {
              trashTargets.push(p)
              totalSize += await getPathSizeBytes(p)
            }
          }
        }

        const hostMeta = hostMap.get(`antigravity:${sessionId}`)
        const isRecentlyWritten = now - fileStat.mtimeMs < ACTIVE_WRITE_GUARD_MS

        results.push({
          uid: `antigravity:${isNative ? 'native' : 'orca'}:${sessionId}`,
          sessionId,
          agent: 'antigravity',
          title: normalizeTitle(hostMeta?.title || parsed.title, `反重力对话 ${sessionId.slice(0, 8)}`),
          originLabel,
          cwd: null,
          projectName: isNative ? 'Antigravity' : 'Orca 会话',
          branch: hostMeta?.branch ?? null,
          workspaceId: hostMeta?.workspaceId ?? null,
          createdAt: parsed.createdAt ?? fileStat.birthtimeMs,
          updatedAt: fileStat.mtimeMs,
          messageCount: hostMeta?.messageCount ?? (parsed.messageCount || null),
          totalTokens: hostMeta?.totalTokens ?? null,
          sizeBytes: totalSize,
          running: Boolean(hostMeta?.running || isRecentlyWritten),
          isSubagent: false,
          primaryPath: activeTranscript,
          trashTargets
        })
      })
    )
  }

  // 1. 扫描反重力原生目录 ~/.gemini/antigravity/brain
  await scanBrainDir(path.join(roots.agyNativeRoot, 'brain'), '反重力原生', true)

  // 2. 扫描 Orca 托管的反重力目录 agy-sessions/<hash>/brain
  for (const root of roots.agyOrcaRoots) {
    const workspaces = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    await Promise.all(
      workspaces.map(async (ws) => {
        if (!ws.isDirectory()) return
        await scanBrainDir(path.join(root, ws.name, 'brain'), 'Orca 反重力', false)
      })
    )
  }

  // 多个托管目录可能含迁移副本，保留最新的一份，不扩大删除范围。
  const latest = new Map<string, SessionSummary>()
  for (const session of results) {
    const previous = latest.get(session.uid)
    if (!previous || previous.updatedAt < session.updatedAt) latest.set(session.uid, session)
  }
  return [...latest.values()]
}

/** 解析 Claude Code 会话 JSONL（支持列表轻量模式与全量详情模式） */
async function parseClaudeJsonl(
  filePath: string,
  full: boolean
): Promise<{
  sessionId: string
  title: string
  cwd: string | null
  branch: string | null
  createdAt: number | null
  messageCount: number | null
  messages: ChatMessage[]
}> {
  const readRes = full
    ? { text: await fs.readFile(filePath, 'utf8'), truncated: false }
    : await readHeadText(filePath)
  const lines = readRes.text.split('\n')
  const messages: ChatMessage[] = []
  let sessionId = path.basename(filePath, '.jsonl')
  let customTitle = ''
  let firstUserText = ''
  let cwd: string | null = null
  let branch: string | null = null
  let createdAt: number | null = null
  let turnCount = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }

    if (typeof entry.sessionId === 'string' && entry.sessionId) sessionId = entry.sessionId
    if (!cwd && typeof entry.cwd === 'string' && entry.cwd) cwd = entry.cwd
    if (!branch && typeof entry.gitBranch === 'string' && entry.gitBranch) branch = entry.gitBranch
    const ts = parseTimestamp(entry.timestamp)
    if (createdAt === null && ts !== null) createdAt = ts

    if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
      customTitle = entry.customTitle.trim()
      continue
    }

    if (entry.type === 'user') {
      const msg = entry.message as Record<string, unknown> | undefined
      const text = cleanMessageText(extractTextFromContent(msg?.content))
      if (!text || isInjectedSystemContext(text)) continue
      turnCount += 1
      if (!firstUserText) firstUserText = text
      if (full) messages.push({ role: 'user', text, timestamp: ts })
    } else if (entry.type === 'assistant') {
      const msg = entry.message as Record<string, unknown> | undefined
      const text = extractTextFromContent(msg?.content).trim()
      if (!text) continue
      turnCount += 1
      if (full) {
        messages.push({
          role: 'assistant',
          text,
          timestamp: ts,
          model: typeof msg?.model === 'string' ? msg.model : null
        })
      }
    }
  }

  // 如果是大文件截断读取且还没看到 custom-title，顺手扫一下末尾 24KB 抓取自定义标题
  if (readRes.truncated && !customTitle) {
    const tail = await readTailText(filePath).catch(() => '')
    for (const line of tail.split('\n')) {
      if (!line.includes('"custom-title"')) continue
      try {
        const entry = JSON.parse(line) as Record<string, unknown>
        if (entry.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
          customTitle = entry.customTitle.trim()
        }
      } catch {
        continue
      }
    }
  }

  return {
    sessionId,
    title: normalizeTitle(customTitle || firstUserText, `Claude 对话 ${sessionId.slice(0, 8)}`),
    cwd,
    branch,
    createdAt,
    messageCount: readRes.truncated ? null : turnCount || null,
    messages
  }
}

/** 扫描 Claude Code 会话列表 */
async function scanClaudeSessions(
  roots: ScannerRoots,
  hostMap: Map<string, HostSessionMeta>
): Promise<SessionSummary[]> {
  const rootStat = await safeStat(roots.claudeRoot)
  if (!rootStat?.isDirectory()) return []

  const now = Date.now()
  const results: SessionSummary[] = []
  const projectDirs = await fs.readdir(roots.claudeRoot, { withFileTypes: true }).catch(() => [])

  await Promise.all(
    projectDirs.map(async (proj) => {
      if (!proj.isDirectory()) return
      const projPath = path.join(roots.claudeRoot, proj.name)
      const files = await fs.readdir(projPath, { withFileTypes: true }).catch(() => [])

      await Promise.all(
        files.map(async (file) => {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) return
          const filePath = path.join(projPath, file.name)
          const st = await safeStat(filePath)
          if (!st || st.size === 0) return

          const parsed = await parseClaudeJsonl(filePath, false).catch(() => null)
          if (!parsed) return

          // 检查是否存在同名附属目录（如子代理日志、工具缓存）
          const companionDir = path.join(projPath, path.basename(file.name, '.jsonl'))
          const companionStat = await safeStat(companionDir)
          const trashTargets = [filePath]
          let totalSize = st.size
          if (companionStat?.isDirectory()) {
            trashTargets.push(companionDir)
            totalSize += await getPathSizeBytes(companionDir)
          }

          const hostMeta = hostMap.get(`claude:${parsed.sessionId}`)
          const isRecentlyWritten = now - st.mtimeMs < ACTIVE_WRITE_GUARD_MS

          results.push({
            uid: `claude:${parsed.sessionId}`,
            sessionId: parsed.sessionId,
            agent: 'claude',
            title: normalizeTitle(hostMeta?.title || parsed.title, `Claude 对话 ${parsed.sessionId.slice(0, 8)}`),
            originLabel: 'Claude Code',
            cwd: parsed.cwd,
            projectName: extractProjectName(parsed.cwd) || proj.name,
            branch: hostMeta?.branch ?? parsed.branch,
            workspaceId: hostMeta?.workspaceId ?? null,
            createdAt: parsed.createdAt ?? st.birthtimeMs,
            updatedAt: st.mtimeMs,
            messageCount: hostMeta?.messageCount ?? (parsed.messageCount || null),
            totalTokens: hostMeta?.totalTokens ?? null,
            sizeBytes: totalSize,
            running: Boolean(hostMeta?.running || isRecentlyWritten),
            isSubagent: false,
            primaryPath: filePath,
            trashTargets
          })
        })
      )
    })
  )

  return results
}

/** 递归收集 Codex JSONL 文件 */
async function collectJsonlFiles(dir: string, maxDepth = 4, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > maxDepth) return out
  const st = await safeStat(dir)
  if (!st?.isDirectory()) return out
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const ent of entries) {
    const fullPath = path.join(dir, ent.name)
    if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      out.push(fullPath)
    } else if (ent.isDirectory()) {
      await collectJsonlFiles(fullPath, maxDepth, depth + 1, out)
    }
  }
  return out
}

/** 解析 Codex rollout JSONL 会话 */
async function parseCodexJsonl(
  filePath: string,
  full: boolean
): Promise<{
  sessionId: string
  title: string
  cwd: string | null
  branch: string | null
  createdAt: number | null
  messageCount: number | null
  messages: ChatMessage[]
}> {
  const readRes = full
    ? { text: await fs.readFile(filePath, 'utf8'), truncated: false }
    : await readHeadText(filePath, CODEX_HEAD_BYTES)
  const lines = readRes.text.split('\n')
  const messages: ChatMessage[] = []
  let sessionId = path.basename(filePath, '.jsonl')
  let cwd: string | null = null
  let branch: string | null = null
  let createdAt: number | null = null
  let firstUserText = ''
  let firstAssistantText = ''
  let turnCount = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }

    const ts = parseTimestamp(entry.timestamp)
    if (createdAt === null && ts !== null) createdAt = ts

    if (entry.type === 'session_meta' && entry.payload && typeof entry.payload === 'object') {
      const payload = entry.payload as Record<string, unknown>
      if (typeof payload.id === 'string' && payload.id) sessionId = payload.id
      else if (typeof payload.session_id === 'string' && payload.session_id) sessionId = payload.session_id
      if (typeof payload.cwd === 'string' && payload.cwd) cwd = payload.cwd
      const git = payload.git as Record<string, unknown> | undefined
      if (typeof git?.branch === 'string' && git.branch) branch = git.branch
      continue
    }

    if (entry.type === 'response_item' && entry.payload && typeof entry.payload === 'object') {
      const payload = entry.payload as Record<string, unknown>
      if (payload.type !== 'message') continue
      const role = payload.role
      if (role !== 'user' && role !== 'assistant') continue

      const rawText = extractTextFromContent(payload.content)
      if (!rawText) continue
      if (role === 'user' && isInjectedSystemContext(rawText)) continue
      const text = role === 'user' ? cleanMessageText(rawText) : rawText.trim()
      if (!text) continue

      turnCount += 1
      if (role === 'user' && !firstUserText) firstUserText = text
      if (role === 'assistant' && !firstAssistantText) firstAssistantText = text
      if (full) {
        messages.push({
          role,
          text,
          timestamp: ts
        })
      }
    }
  }

  return {
    sessionId,
    title: normalizeTitle(firstUserText || firstAssistantText, `Codex 对话 ${sessionId.slice(0, 8)}`),
    cwd,
    branch,
    createdAt,
    messageCount: readRes.truncated ? null : turnCount || null,
    messages
  }
}

/** 扫描 Codex 会话列表 */
async function scanCodexSessions(
  roots: ScannerRoots,
  hostMap: Map<string, HostSessionMeta>
): Promise<SessionSummary[]> {
  const files = await collectJsonlFiles(roots.codexRoot, 4)
  if (!files.length) return []

  const now = Date.now()
  const results: SessionSummary[] = []

  await Promise.all(
    files.map(async (filePath) => {
      const st = await safeStat(filePath)
      if (!st || st.size === 0) return

      const parsed = await parseCodexJsonl(filePath, false).catch(() => null)
      if (!parsed) return

      const hostMeta = hostMap.get(`codex:${parsed.sessionId}`)
      const isRecentlyWritten = now - st.mtimeMs < ACTIVE_WRITE_GUARD_MS

      results.push({
        uid: `codex:${parsed.sessionId}`,
        sessionId: parsed.sessionId,
        agent: 'codex',
        title: normalizeTitle(hostMeta?.title || parsed.title, `Codex 对话 ${parsed.sessionId.slice(0, 8)}`),
        originLabel: 'Codex',
        cwd: parsed.cwd,
        projectName: extractProjectName(parsed.cwd),
        branch: hostMeta?.branch ?? parsed.branch,
        workspaceId: hostMeta?.workspaceId ?? null,
        createdAt: parsed.createdAt ?? st.birthtimeMs,
        updatedAt: st.mtimeMs,
        messageCount: hostMeta?.messageCount ?? (parsed.messageCount || null),
        totalTokens: hostMeta?.totalTokens ?? null,
        sizeBytes: st.size,
        running: Boolean(hostMeta?.running || isRecentlyWritten),
        isSubagent: false,
        primaryPath: filePath,
        trashTargets: [filePath]
      })
    })
  )

  return results
}

/** 解析 Grok chat_history.jsonl 对话正文（仅在打开详情页时调用） */
async function parseGrokChatHistory(historyPath: string): Promise<ChatMessage[]> {
  const raw = await fs.readFile(historyPath, 'utf8').catch(() => '')
  if (!raw) return []
  const lines = raw.split('\n')
  const messages: ChatMessage[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }

    if (entry.type === 'user') {
      if (entry.synthetic_reason) continue
      const rawText = extractTextFromContent(entry.content)
      if (!rawText || isInjectedSystemContext(rawText)) continue
      const text = cleanMessageText(rawText)
      if (!text) continue
      messages.push({ role: 'user', text, timestamp: null })
    } else if (entry.type === 'assistant') {
      const text = extractTextFromContent(entry.content)
      if (!text) continue
      messages.push({
        role: 'assistant',
        text,
        timestamp: null,
        model: typeof entry.model_id === 'string' ? entry.model_id : null
      })
    }
  }

  return messages
}

/** 扫描 Grok 会话列表（直接读取 summary.json，速度极快） */
async function scanGrokSessions(
  roots: ScannerRoots,
  hostMap: Map<string, HostSessionMeta>
): Promise<SessionSummary[]> {
  const rootStat = await safeStat(roots.grokRoot)
  if (!rootStat?.isDirectory()) return []

  const now = Date.now()
  const results: SessionSummary[] = []
  const projectDirs = await fs.readdir(roots.grokRoot, { withFileTypes: true }).catch(() => [])

  await Promise.all(
    projectDirs.map(async (proj) => {
      if (!proj.isDirectory()) return
      const projPath = path.join(roots.grokRoot, proj.name)
      const sessionDirs = await fs.readdir(projPath, { withFileTypes: true }).catch(() => [])

      let decodedDirCwd: string | null = null
      try {
        decodedDirCwd = decodeURIComponent(proj.name)
      } catch {
        decodedDirCwd = proj.name
      }

      await Promise.all(
        sessionDirs.map(async (sessDir) => {
          if (!sessDir.isDirectory()) return
          const fullDir = path.join(projPath, sessDir.name)
          const summaryPath = path.join(fullDir, 'summary.json')
          const historyPath = path.join(fullDir, 'chat_history.jsonl')
          const sumStat = await safeStat(summaryPath)
          if (!sumStat) return

          let summary: Record<string, unknown>
          try {
            summary = JSON.parse(await fs.readFile(summaryPath, 'utf8'))
          } catch {
            return
          }

          const info = (summary.info && typeof summary.info === 'object' ? summary.info : {}) as Record<
            string,
            unknown
          >
          const sessionId = typeof info.id === 'string' && info.id ? info.id : sessDir.name
          const cwd = (typeof info.cwd === 'string' && info.cwd) || decodedDirCwd
          const createdAt = parseTimestamp(summary.created_at) ?? sumStat.birthtimeMs
          const updatedAt = parseTimestamp(summary.updated_at) ?? sumStat.mtimeMs
          const isSubagent = summary.session_kind === 'subagent'
          const rawTitle =
            typeof summary.session_summary === 'string' && summary.session_summary.trim()
              ? summary.session_summary
              : `Grok 对话 ${sessionId.slice(0, 8)}`
          const msgCount =
            typeof summary.num_chat_messages === 'number'
              ? summary.num_chat_messages
              : typeof summary.num_messages === 'number'
                ? summary.num_messages
                : null

          const hostMeta = hostMap.get(`grok:${sessionId}`)
          const sizeBytes = await getPathSizeBytes(fullDir)
          const isRecentlyWritten = now - sumStat.mtimeMs < ACTIVE_WRITE_GUARD_MS

          results.push({
            uid: `grok:${sessionId}`,
            sessionId,
            agent: 'grok',
            title: normalizeTitle(hostMeta?.title || rawTitle, `Grok 对话 ${sessionId.slice(0, 8)}`),
            originLabel: isSubagent ? 'Grok 子任务' : 'Grok',
            cwd,
            projectName: extractProjectName(cwd),
            branch: hostMeta?.branch ?? null,
            workspaceId: hostMeta?.workspaceId ?? null,
            createdAt,
            updatedAt,
            messageCount: hostMeta?.messageCount ?? msgCount,
            totalTokens: hostMeta?.totalTokens ?? null,
            sizeBytes,
            running: Boolean(hostMeta?.running || isRecentlyWritten),
            isSubagent,
            primaryPath: (await safeStat(historyPath)) ? historyPath : summaryPath,
            trashTargets: [fullDir]
          })
        })
      )
    })
  )

  return results
}

/** 全量扫描所有支持的本地 AI 助手聊天记录并按更新时间降序返回 */
export async function scanAllSessions(
  roots: ScannerRoots = getDefaultRoots(),
  hostSessions: HostSessionMeta[] = []
): Promise<SessionSummary[]> {
  const hostMap = new Map<string, HostSessionMeta>()
  for (const item of hostSessions) {
    hostMap.set(`${item.agent}:${item.sessionId}`, item)
  }

  const [agy, claude, codex, grok] = await Promise.all([
    scanAntigravitySessions(roots, hostMap),
    scanClaudeSessions(roots, hostMap),
    scanCodexSessions(roots, hostMap),
    scanGrokSessions(roots, hostMap)
  ])

  const all = [...agy, ...claude, ...codex, ...grok]
  all.sort((a, b) => b.updatedAt - a.updatedAt)
  return all
}

/** 读取单条会话的完整对话气泡内容 */
export async function readSessionDetail(session: SessionSummary): Promise<SessionDetailResult> {
  let messages: ChatMessage[] = []

  if (session.agent === 'antigravity') {
    // 若存在 transcript_full.jsonl 则优先用于详情阅读，避免内容被截断
    const fullCandidate = session.primaryPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl')
    const targetPath = (await safeStat(fullCandidate)) ? fullCandidate : session.primaryPath
    const parsed = await parseAntigravityTranscript(targetPath, true)
    messages = parsed.messages
  } else if (session.agent === 'claude') {
    const parsed = await parseClaudeJsonl(session.primaryPath, true)
    messages = parsed.messages
  } else if (session.agent === 'codex') {
    const parsed = await parseCodexJsonl(session.primaryPath, true)
    messages = parsed.messages
  } else if (session.agent === 'grok') {
    messages = await parseGrokChatHistory(session.primaryPath)
  }

  const totalMessages = messages.length
  let truncated = false
  if (messages.length > MAX_DETAIL_MESSAGES) {
    truncated = true
    // 保留开场 40 条与最新 260 条，兼顾开头上下文和最新结论
    messages = [...messages.slice(0, 40), ...messages.slice(-260)]
  }

  return {
    session,
    messages,
    truncated,
    totalMessages
  }
}

/** 校验目标路径是否严格位于允许清理的白名单会话根目录内部（防路径穿越与误删） */
export async function isAllowedTrashTarget(targetPath: string, roots: ScannerRoots): Promise<boolean> {
  const allowedRoots = [
    path.join(roots.agyNativeRoot, 'brain'),
    path.join(roots.agyNativeRoot, 'conversations'),
    path.join(roots.agyNativeRoot, 'annotations'),
    ...roots.agyOrcaRoots,
    roots.claudeRoot,
    roots.codexRoot,
    roots.grokRoot
  ]

  let resolvedTarget: string
  try {
    resolvedTarget = await fs.realpath(targetPath)
  } catch {
    resolvedTarget = path.resolve(targetPath)
  }

  for (const root of allowedRoots) {
    let resolvedRoot: string
    try {
      resolvedRoot = await fs.realpath(root)
    } catch {
      resolvedRoot = path.resolve(root)
    }
    const rel = path.relative(resolvedRoot, resolvedTarget)
    // 必须是严格子路径（非空、不以 .. 开头、非绝对路径）
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return true
    }
  }
  return false
}

/** 将单个文件或目录安全移入废纸篓（永不覆盖已有废纸篓文件） */
async function moveSinglePathToTrash(
  targetPath: string,
  agent: AgentKind,
  sessionId: string,
  roots: ScannerRoots
): Promise<boolean> {
  const st = await safeStat(targetPath)
  if (!st) return false

  const allowed = await isAllowedTrashTarget(targetPath, roots)
  if (!allowed) {
    throw new Error(`拒绝清理非会话白名单路径：${targetPath}`)
  }

  if (roots.trashDir === null) {
    // 路径通过环境变量传递，避免特殊字符被当作 PowerShell 代码执行。
    // 使用系统确认对话框，取消、权限不足等情况直接失败，不降级为强制删除。
    const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const method = st.isDirectory() ? 'DeleteDirectory' : 'DeleteFile'
    const script = `
      $ErrorActionPreference = 'Stop'
      Add-Type -AssemblyName Microsoft.VisualBasic
      $target = $env:ORCA_ARCHIVE_TARGET
      if ([IO.DriveInfo]::new($target).DriveType -ne 'Fixed') { throw 'Unsupported drive' }
      [Microsoft.VisualBasic.FileIO.FileSystem]::${method}($target, 'AllDialogs', 'SendToRecycleBin', 'ThrowException')
    `
    try {
      await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        env: { ...process.env, ORCA_ARCHIVE_TARGET: targetPath }
      })
    } catch {
      throw new Error('操作已取消或无法移入 Windows 回收站，请检查本地磁盘和 PowerShell 权限')
    }
    return true
  }

  await fs.mkdir(roots.trashDir, { recursive: true })
  const base = path.basename(targetPath)
  const shortId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'chat'
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const destPath = path.join(roots.trashDir, `chat-archive-${agent}-${shortId}-${stamp}-${base}`)

  try {
    await fs.rename(targetPath, destPath)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EXDEV') {
      // 跨磁盘卷时退化为复制到废纸篓后再清理原路径
      await fs.cp(targetPath, destPath, { recursive: true })
      await fs.rm(targetPath, { recursive: true, force: true })
      return true
    }
    throw err
  }
}

/** 批量将选中的会话安全移入废纸篓，自动跳过正在运行的会话 */
export async function trashSessions(
  sessions: SessionSummary[],
  roots: ScannerRoots = getDefaultRoots()
): Promise<SessionsDeleteResult> {
  const deletedUids: string[] = []
  const failed: Array<{ uid: string; title: string; reason: string }> = []
  let trashedCount = 0
  let freedBytes = 0

  for (const session of sessions) {
    // 运行中保护：禁止误删正在进行中的对话
    if (session.running) {
      failed.push({
        uid: session.uid,
        title: session.title,
        reason: '该对话当前正在运行中，请先关闭对应标签页后再删除'
      })
      continue
    }

    let movedForSession = 0
    try {
      for (const target of session.trashTargets) {
        const moved = await moveSinglePathToTrash(target, session.agent, session.sessionId, roots)
        if (moved) movedForSession += 1
      }
      if (movedForSession > 0) {
        deletedUids.push(session.uid)
        trashedCount += movedForSession
        freedBytes += session.sizeBytes
      } else {
        failed.push({
          uid: session.uid,
          title: session.title,
          reason: '未找到本地记录文件（可能已被清理）'
        })
      }
    } catch (err) {
      failed.push({
        uid: session.uid,
        title: session.title,
        reason: err instanceof Error ? err.message : '移入系统回收位置失败'
      })
    }
  }

  return {
    deletedUids,
    failed,
    trashedCount,
    freedBytes
  }
}

/** 在系统文件管理器中选中本地会话文件 */
export async function revealSessionFile(targetPath: string): Promise<void> {
  const st = await safeStat(targetPath)
  if (!st) {
    throw new Error('该记录文件已不存在')
  }
  if (process.platform === 'win32') {
    // 资源管理器可把请求转交给已有窗口，启动成功后无需等待窗口退出。
    const explorer = path.join(process.env.SystemRoot || 'C:/Windows', 'explorer.exe')
    await new Promise<void>((resolve, reject) => {
      const child = spawn(explorer, ['/select,', targetPath], { stdio: 'ignore' })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
    return
  }
  await execFileAsync('open', ['-R', targetPath], { timeout: 5000 })
}
