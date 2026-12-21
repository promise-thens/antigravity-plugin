/** 机器人视图按需读取本机 Orca，只把展示字段送入面板，不存会话正文或派发凭据。 */
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createGroupReader, type GroupIndex } from './bot-groups'
import { opaqueId } from './usage-ledger'
import type { RosterAgentItem } from './protocol'

type Session = {
  orcaSessionId?: string
  parentPaneKey?: string | null
  agentType: string
  state: RosterAgentItem['state']
  stateStartedAt: number
  taskTitle?: string
}
type Space = {
  worktreeId: string
  displayName?: string
  hostId: string
  path?: string
  botHome?: boolean
  bot?: string
  agents: Session[]
}
type Dispatch = {
  id: string
  creator_orca_session_id?: string
  assignee_orca_session_id?: string
}
const exec = promisify(execFile)
async function readCli<T>(...args: string[]): Promise<T> {
  const { stdout } = await exec(process.env.ORCA_CLI_COMMAND || 'orca', [...args, '--json'], {
    timeout: 3000, maxBuffer: 4 * 1024 * 1024
  })
  const data = JSON.parse(stdout)
  if (!data.ok) throw new Error('Orca 未返回机器人信息')
  return data.result
}

// 直接执行 agy -p 不会创建 Orca 派发记录。只查 CLI 会话摘要，不查询标题、提示词或回复。
type AgySummary = {
  id: string
  workspace_uris: string
  started: number
  updated: number
  running: number
}
const agyDb = join(homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db')
const recentMs = 30 * 60 * 1000
let lastStamp = ''
let cached: AgySummary[] = []

async function readAgySessions(quick: boolean) {
  const times = await Promise.all([agyDb, agyDb + '-wal'].map(file =>
    stat(file).then(s => s.mtimeMs).catch((err) => {
      if (err.code !== 'ENOENT') throw err
      return 0
    })))
  const stamp = times.join(':')
  if (stamp === lastStamp) return quick ? null : cached
  let rows: AgySummary[] = []
  if (times[0]) {
    // 无 WAL 时按只读快照打开，避免 SQLite 在 CLI 目录创建辅助文件。
    const uri = pathToFileURL(agyDb).href + (times[1] ? '?mode=ro' : '?immutable=1')
    const sql = `SELECT conversation_id AS id, workspace_uris,
      unixepoch(last_user_input_time)*1000 AS started, unixepoch(last_modified_time)*1000 AS updated,
      (NOT killed AND (not_fully_idle OR status = 'CASCADE_RUN_STATUS_RUNNING')) AS running
      FROM conversation_summaries
      WHERE last_modified_time >= datetime('now','-30 minutes') AND parent_conversation_id = ''
      ORDER BY last_modified_time DESC LIMIT 100`
    const { stdout } = await exec(process.platform === 'darwin' ? '/usr/bin/sqlite3' : 'sqlite3',
      ['-readonly', '-json', uri, sql], { timeout: 1500 })
    rows = JSON.parse(stdout.trim() || '[]')
  }
  lastStamp = stamp
  cached = rows
  return rows
}

// 只接受单一、完全匹配的机器人目录。多工作区会话无法确认归属，跳过。
function agyHome(row: AgySummary) {
  try {
    const uris = JSON.parse(row.workspace_uris)
    return Array.isArray(uris) && uris.length === 1 ? fileURLToPath(uris[0]).replace(/\/$/, '') : null
  } catch {
    return null
  }
}

// 主管以机器人主工作区为唯一身份，多会话只选最需要关注的一条展示。
const priority = { blocked: 0, waiting: 1, working: 2, done: 3 }
export function buildTeam(spaces: Space[], dispatches: Dispatch[], agy: AgySummary[] = [], now = Date.now(), index?: GroupIndex | null) {
  const local = spaces.filter(w => w.hostId === 'local')
  const sessions = new Map<string, { agent: Session; space: Space }>()
  for (const w of local) for (const a of w.agents) {
    if (a.orcaSessionId) sessions.set(a.orcaSessionId, { agent: a, space: w })
  }
  const locations = agy.map(row => ({ ...row, home: agyHome(row) }))
  const seen = new Set<string>()
  const rows = []
  let partial = false
  for (const home of local) {
    if (!home.botHome || !home.bot || seen.has(home.worktreeId)) continue
    seen.add(home.worktreeId)
    const leaderId = 'bot:' + opaqueId(home.worktreeId)
    // 已完成的子任务会留在 worktree ps 中，但不再进入活跃派发列表。
    // 主管的会话数和忙闲状态只看顶层会话，完整会话表仍供执行猫关联使用。
    const chats = home.agents.filter(a => !a.parentPaneKey &&
      !dispatches.some(d => a.orcaSessionId && d.assignee_orca_session_id === a.orcaSessionId))
    const lead = chats.sort((a, b) => priority[a.state] - priority[b.state] || b.stateStartedAt - a.stateStartedAt)[0]
    const reports = []
    // 严格匹配派发双方的原生会话 ID，项目同名、同引擎或同工作区都不能证明上下级关系。
    for (const d of dispatches) {
      const creator = d.creator_orca_session_id
      if (!creator) continue
      const source = index?.sessions.get(creator)
      if (source ? source.leaderId !== leaderId : !chats.some(a => a.orcaSessionId === creator)) continue
      // 通过派发操作或群专属会话确认来源，冲突、退群、删群都不猜测归属。
      const operation = index?.dispatches.get(d.id)
      const groupId = operation || source?.groupId
      const sourceGroupId = groupId && (!source || groupId === source.groupId) &&
        index?.groups.some(g => g.id === groupId && g.leaderIds.includes(leaderId)) ? groupId : undefined
      const key = d.assignee_orca_session_id
      const match = key && sessions.get(key)
      if (!key || !match) { partial = true; continue }
      const worker = match.agent
      if (seen.has(key)) continue
      seen.add(key)
      reports.push({
        id: 'worker:' + opaqueId(key), leaderId, botName: home.bot, workspaceId: null,
        sourceGroupId, workerSpace: match.space.displayName,
        engine: worker.agentType, state: worker.state, stateStartedAt: worker.stateStartedAt,
        taskTitle: worker.taskTitle || '执行派发任务'
      })
    }
    // 目录关联只能说明运行位置，独立标记，不算进主管确认派发的数量。
    const linked = []
    for (const row of locations) {
      if (!home.path || row.home !== home.path || !row.updated || now - row.updated >= recentMs) continue
      if (seen.has(row.id) || sessions.has(row.id)) continue
      seen.add(row.id)
      linked.push({
        id: 'agy:' + opaqueId(row.id), leaderId, botName: home.bot, workspaceId: null,
        engine: 'agy', directoryLinked: true, state: row.running ? 'working' as const : 'done' as const,
        stateStartedAt: row.running ? row.started || row.updated : row.updated,
        taskTitle: 'AGY CLI · ' + home.bot + ' 目录'
      })
    }
    rows.push({
      id: leaderId, leaderId, botName: home.bot, workspaceId: home.worktreeId,
      engine: lead?.agentType, state: lead?.state ?? 'done', stateStartedAt: lead?.stateStartedAt ?? 0,
      taskTitle: lead?.taskTitle || (lead ? chats.length + ' 个会话' : '暂无打开的会话'),
      reportCount: reports.length
    }, ...reports, ...linked)
  }
  return { rows, partial }
}

/** 只追踪仍在使用终端的派发，限制单轮查询数量，列表失败时仍展示主管。 */
const readGroups = createGroupReader()
export async function readTeam(quick = false, groups = false) {
  const directory = groups ? await readGroups(quick) : undefined
  let agyFailed = false
  const agy = await readAgySessions(quick && !directory?.changed).catch(() => {
    agyFailed = true
    return quick && !directory?.changed ? null : []
  })
  if (!agy) return null
  const [ps, active] = await Promise.all([
    readCli<{ worktrees: Space[]; truncated: boolean }>('worktree', 'ps', '--limit', '100'),
    readCli<{ workers: { taskId: string; dispatchId: string }[]; nextCursor?: string }>(
      'orchestration', 'worker-list', '--terminal-state', 'active', '--limit', '8'
    ).catch(() => null)
  ])
  const dispatches: Dispatch[] = []
  let partial = agyFailed || !active || !!active.nextCursor || ps.truncated
  const workers = active?.workers ?? []
  for (let i = 0; i < workers.length; i += 4) {
    await Promise.all(workers.slice(i, i + 4).map(async (w, index) => {
      const info = await readCli<{ dispatch: Dispatch }>('orchestration', 'dispatch-show', '--task', w.taskId).catch(() => null)
      // 重试后同一任务可能已有新派发，旧记录不得串到新会话。
      if (info?.dispatch?.id === w.dispatchId && info.dispatch.creator_orca_session_id) dispatches[i + index] = info.dispatch
      else partial = true
    }))
  }
  const team = buildTeam(ps.worktrees, dispatches.filter(Boolean), agy, Date.now(), directory?.index)
  return { rows: team.rows, groups: directory?.index?.groups ?? (groups ? null : undefined), partial: partial || team.partial }
}
