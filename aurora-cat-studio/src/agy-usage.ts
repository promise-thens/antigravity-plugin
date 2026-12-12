/**
 * 反重力（Antigravity / agy）本地会话日志增量 Token 统计器
 * 仅扫描 Orca 托管的 agy-sessions 目录，按文件 mtime/size 做变更检测与字节偏移增量读取，
 * 避免每次刷新全量扫描历史日志造成 IO 压力或界面卡顿。
 */

import * as fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { dayStart } from './usage-ledger'
import type { UsageBucket } from './protocol'
import * as os from 'node:os'
import * as path from 'node:path'

/** 单条模型响应步骤的 Token 统计记录 */
interface AgyStepRecord {
  ts: number
  input: number
  output: number
  cacheRead: number
}

/** 单个会话日志文件的内存增量缓存状态 */
export interface AgyFileCacheEntry {
  mtimeMs: number
  size: number
  /** 文件末尾尚未遇到换行符的半行残留（防止流式写入中被截断） */
  remainder: string
  /** 累计解析行号，用于缺少 step_index 时的兜底键 */
  lineCount: number
  /** 按 step_index 去重后的有效模型响应记录 */
  steps: Map<string, AgyStepRecord>
}

/** 反重力本地日志汇总结果 */
export interface AgyLocalUsageResult {
  /** 是否扫描到了至少一个可读日志（用于判断数据源是否有效） */
  hasLogs: boolean
  todayTokens: number
  weekTokens: number
  todayCacheReadTokens: number
  weekCacheReadTokens: number
  sessions7d: number
  /** 本次刷新实际执行了全量/增量读取的文件数量（便于观测性能与单测断言） */
  rows?: UsageBucket[]
  filesRead: number
}

/** 解析单行 JSONL 中可能存在的反重力模型响应 Token 数据 */
function parseTranscriptLine(
  line: string,
  fallbackLineNo: number
): { stepKey: string; record: AgyStepRecord } | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  // 快速字符串预过滤：跳过不含 token 字段的用户消息、工具日志等大文本行，大幅降低 JSON.parse 开销
  if (!trimmed.includes('"PLANNER_RESPONSE"') || !trimmed.includes('_tokens')) {
    return null
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }

  if (parsed.type !== 'PLANNER_RESPONSE') return null
  // 仅统计已完成的模型响应，避免未完成流式记录重复或偏小
  if (typeof parsed.status === 'string' && parsed.status !== 'DONE') return null

  const input = typeof parsed.input_tokens === 'number' && Number.isFinite(parsed.input_tokens) && parsed.input_tokens > 0
    ? parsed.input_tokens
    : 0
  const output = typeof parsed.output_tokens === 'number' && Number.isFinite(parsed.output_tokens) && parsed.output_tokens > 0
    ? parsed.output_tokens
    : 0
  const cacheRead = typeof parsed.cache_read_tokens === 'number' && Number.isFinite(parsed.cache_read_tokens) && parsed.cache_read_tokens > 0
    ? parsed.cache_read_tokens
    : 0

  if (input + output + cacheRead <= 0) return null

  const rawTs = typeof parsed.created_at === 'string' ? Date.parse(parsed.created_at) : NaN
  if (!Number.isFinite(rawTs)) return null

  const stepKey =
    parsed.step_index !== undefined && parsed.step_index !== null
      ? String(parsed.step_index)
      : `line:${fallbackLineNo}`

  return {
    stepKey,
    record: { ts: rawTs, input, output, cacheRead }
  }
}

/** 将新读到的文本片段按行解析并合并进单文件缓存 */
function ingestChunkIntoEntry(entry: AgyFileCacheEntry, chunk: string): void {
  const combined = entry.remainder + chunk
  const parts = combined.split('\n')
  // 最后一段若不以换行结尾，先暂存到 remainder，等待下次追加写入补齐
  entry.remainder = parts.pop() ?? ''

  for (const line of parts) {
    entry.lineCount += 1
    const parsed = parseTranscriptLine(line, entry.lineCount)
    if (parsed) {
      entry.steps.set(parsed.stepKey, parsed.record)
    }
  }
}

/** 按文件快照长度流式读取，避免一次为整份大日志分配 Buffer 和字符串。 */
async function ingestFile(entry: AgyFileCacheEntry, filePath: string, start: number, size: number) {
  if (start >= size) return
  const stream = createReadStream(filePath, { start, end: size - 1, encoding: 'utf8', highWaterMark: 256 * 1024 })
  for await (const chunk of stream) ingestChunkIntoEntry(entry, chunk)
  if (stream.bytesRead !== size - start) throw new Error('日志在读取期间被截断')
}

/** 获取当前平台上 Orca 托管的反重力会话根目录列表 */
export function getDefaultOrcaAgySessionRoots(): string[] {
  // 支持通过环境变量覆盖扫描根目录（空字符串/none 表示禁用本地磁盘扫描，便于测试隔离）
  const envOverride = process.env.ORCA_AGY_SESSIONS_DIR
  if (envOverride !== undefined) {
    const trimmed = envOverride.trim()
    if (!trimmed || trimmed.toLowerCase() === 'none') return []
    return trimmed.split(path.delimiter).filter(Boolean)
  }

  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions')]
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return [path.join(appData, 'orca', 'agy-sessions')]
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share')
  return [path.join(xdgData, 'orca', 'agy-sessions')]
}

/** 检查路径是否为可读普通文件 */
async function statIfFile(filePath: string) {
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

/**
 * 发现 Orca 托管目录下全部反重力会话日志文件
 * 每个会话优先选择体积更小、Token 字段一致的 transcript.jsonl，缺失时回退到 transcript_full.jsonl，
 * 并按 conversationId 去重避免重复统计。
 */
async function discoverTranscriptFiles(roots: readonly string[]): Promise<Array<{ filePath: string; mtimeMs: number; size: number }>> {
  const found: Array<{ filePath: string; mtimeMs: number; size: number }> = []
  const seenConvIds = new Set<string>()

  for (const root of roots) {
    let sessionDirs
    try {
      sessionDirs = await fs.readdir(root, { withFileTypes: true })
    } catch {
      continue
    }

    for (const sessEntry of sessionDirs) {
      if (!sessEntry.isDirectory()) continue
      const brainDir = path.join(root, sessEntry.name, 'brain')
      let convDirs
      try {
        convDirs = await fs.readdir(brainDir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const convEntry of convDirs) {
        if (!convEntry.isDirectory()) continue
        const convId = convEntry.name
        if (seenConvIds.has(convId)) continue

        const logsDir = path.join(brainDir, convId, '.system_generated', 'logs')
        const compactPath = path.join(logsDir, 'transcript.jsonl')
        const compactStat = await statIfFile(compactPath)
        if (compactStat) {
          seenConvIds.add(convId)
          found.push({ filePath: compactPath, mtimeMs: compactStat.mtimeMs, size: compactStat.size })
          continue
        }

        const fullPath = path.join(logsDir, 'transcript_full.jsonl')
        const fullStat = await statIfFile(fullPath)
        if (fullStat) {
          seenConvIds.add(convId)
          found.push({ filePath: fullPath, mtimeMs: fullStat.mtimeMs, size: fullStat.size })
        }
      }
    }
  }

  return found
}

/**
 * 增量扫描并汇总 Orca 托管的反重力会话今日 / 近 7 日 Token 用量
 * Token 口径与 Codex/Orca 保持一致：总 Token = input_tokens + output_tokens + cache_read_tokens，
 * 同时单独返回 cache_read_tokens 供界面透明展示。
 */
export async function collectAgyLocalUsage(options?: {
  roots?: readonly string[]
  now?: number
  cache?: Map<string, AgyFileCacheEntry>
}): Promise<AgyLocalUsageResult> {
  const now = options?.now ?? Date.now()
  const roots = options?.roots ?? getDefaultOrcaAgySessionRoots()
  const cache = options?.cache ?? new Map<string, AgyFileCacheEntry>()

  if (roots.length === 0) {
    return {
      hasLogs: false,
      todayTokens: 0,
      weekTokens: 0,
      todayCacheReadTokens: 0,
      weekCacheReadTokens: 0,
      sessions7d: 0,
      filesRead: 0
    }
  }

  const startOfToday = new Date(now)
  startOfToday.setHours(0, 0, 0, 0)
  const todayCutoff = startOfToday.getTime()
  const weekCutoff = dayStart(now, 6)
  const cutoff = dayStart(now, 29)

  const files = await discoverTranscriptFiles(roots)
  const activePaths = new Set<string>()
  let filesRead = 0

  for (const file of files) {
    // 只保留近 30 个自然日内变更的日志。
    if (file.mtimeMs < cutoff) continue
    activePaths.add(file.filePath)
    const cached = cache.get(file.filePath)

    // 文件大小与修改时间都未变化，直接复用内存缓存
    if (cached && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
      continue
    }

    try {
      if (cached && file.size > cached.size) {
        // 日志追加写入：仅读取新增字节区间，保持极低 IO 延迟
        await ingestFile(cached, file.filePath, cached.size, file.size)
        cached.size = file.size
        cached.mtimeMs = file.mtimeMs
        filesRead += 1
      } else {
        // 首次读取或文件被截断重写：重算该单份会话日志
        const entry: AgyFileCacheEntry = {
          mtimeMs: file.mtimeMs,
          size: file.size,
          remainder: '',
          lineCount: 0,
          steps: new Map()
        }
        await ingestFile(entry, file.filePath, 0, file.size)
        cache.set(file.filePath, entry)
        filesRead += 1
      }
    } catch {
      // 丢弃可能只追加了一半的记录，下次按新长度重读。
      cache.delete(file.filePath)
    }
  }

  // 清理已被删除的会话缓存，防止长时间运行后内存增长
  for (const key of cache.keys()) {
    if (!activePaths.has(key)) {
      cache.delete(key)
    }
  }

  let todayTokens = 0
  let weekTokens = 0
  let todayCacheReadTokens = 0
  let weekCacheReadTokens = 0
  let sessions7d = 0

  // 同一份日志直接生成图表与合计，尾行沿用相同的去重规则。
  const hourly = new Map<number, UsageBucket>()
  for (const entry of cache.values()) {
    let hasWeekActivity = false
    const add = (step: AgyStepRecord) => {
      if (step.ts < cutoff || step.ts > now + 60_000) return
      const total = step.input + step.output + step.cacheRead
      const hour = new Date(step.ts).setMinutes(0, 0, 0)
      const row = hourly.get(hour) ?? { hour, kind: 'antigravity', space: '', tokens: 0 }
      row.tokens += total
      row.input = (row.input ?? 0) + step.input
      row.output = (row.output ?? 0) + step.output
      row.cache = (row.cache ?? 0) + step.cacheRead
      hourly.set(hour, row)
      if (step.ts >= weekCutoff) {
        hasWeekActivity = true
        weekTokens += total
        weekCacheReadTokens += step.cacheRead
      }
      if (step.ts >= todayCutoff) {
        todayTokens += total
        todayCacheReadTokens += step.cacheRead
      }
    }
    for (const step of entry.steps.values()) add(step)
    const tail = parseTranscriptLine(entry.remainder, entry.lineCount + 1)
    if (tail && !entry.steps.has(tail.stepKey)) add(tail.record)
    if (hasWeekActivity) sessions7d++
  }

  return {
    rows: [...hourly.values()],
    hasLogs: files.length > 0,
    todayTokens,
    weekTokens,
    todayCacheReadTokens,
    weekCacheReadTokens,
    sessions7d,
    filesRead
  }
}
