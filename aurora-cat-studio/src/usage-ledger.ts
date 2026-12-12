/** 只记会话计数器和按小时合并的增量，不保存标题、消息、路径或原始日志。 */
import { createHash } from 'node:crypto'
import type { AgentKind, UsageBucket } from './protocol'

export type SessionSample = {
  sessionId: string
  hostId: string
  workspaceId: string | null
  agent: string
  createdAt: number | null
  updatedAt: number
  totalTokens: number
  running: boolean
}

export type Ledger = {
  counters: Record<string, [number, number, boolean]>
  rows: UsageBucket[]
}

/** 本地自然日边界，夏令时切换也不按固定 24 小时倒推。 */
export function dayStart(now: number, daysBack = 0) {
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  day.setDate(day.getDate() - daysBack)
  return day.getTime()
}

export function opaqueId(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 20)
}

/** 首次遇到跨天会话只建基线。之后按更新所在小时入账，回退时保留历史高水位。 */
export function sampleUsage(ledger: Ledger, sessions: SessionSample[], now: number, kindOf: (name: string) => AgentKind) {
  const cutoff = dayStart(now, 29)
  const rows = new Map<string, UsageBucket>()
  const keyOf = (row: UsageBucket) => [row.hour, row.kind, row.space].join('/')
  for (const row of ledger.rows) if (row.hour >= cutoff) rows.set(keyOf(row), row)
  let changed = rows.size !== ledger.rows.length
  for (const [key, [, time]] of Object.entries(ledger.counters)) {
    if (time < cutoff) {
      delete ledger.counters[key]
      changed = true
    }
  }

  for (const s of sessions) {
    if (!s.sessionId || !Number.isFinite(s.updatedAt) || s.updatedAt < cutoff || s.updatedAt > now + 60_000) continue
    const key = opaqueId(JSON.stringify([s.hostId, s.agent, s.sessionId]))
    const prev = ledger.counters[key]
    if (prev && prev[1] > s.updatedAt) continue
    const total = Number.isFinite(s.totalTokens) ? Math.max(0, s.totalTokens) : 0
    const unknown = prev?.[2] ?? (total > 0 && (!s.createdAt || s.createdAt < dayStart(s.updatedAt)))
    const delta = prev ? Math.max(0, total - prev[0]) : unknown ? 0 : total
    if (prev && !delta && prev[1] === s.updatedAt) continue
    ledger.counters[key] = [Math.max(total, prev?.[0] ?? 0), s.updatedAt, unknown]
    changed = true
    if (!delta) continue
    const row = {
      hour: new Date(s.updatedAt).setMinutes(0, 0, 0),
      kind: kindOf(s.agent), space: s.workspaceId ? opaqueId(s.workspaceId) : '', tokens: delta
    }
    const keyRow = keyOf(row)
    row.tokens += rows.get(keyRow)?.tokens ?? 0
    rows.set(keyRow, row)
  }
  if (changed) ledger.rows = [...rows.values()]
  return changed
}
