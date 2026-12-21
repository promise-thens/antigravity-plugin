/** 只读本机群组目录。面板只收到群名和匿名化的关联 ID，不传递群聊正文。 */
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { opaqueId } from './usage-ledger'
import type { BotGroup } from './protocol'

const exec = promisify(execFile)
type Source = { groupId: string; leaderId: string }
export type GroupIndex = {
  groups: BotGroup[]
  sessions: Map<string, Source>
  dispatches: Map<string, string>
}
type GroupRow = {
  id: string; name: string; members: { botId: string; sessionId: string }[]
  threads: { members: { botId: string; sessionId: string }[] }[]
  remote: number
}

const root = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'orca')
  : join(process.env.APPDATA || process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'orca')

// 群成员的 botId 通过当前配置档映射到主工作区，绝不用可重名、可改名的显示名匹配。
async function loadIndex(db: string, profile: string): Promise<GroupIndex> {
  const uri = pathToFileURL(profile).href.replaceAll("'", "''")
  const sql = `ATTACH DATABASE '${uri}?mode=ro' AS profile;
    SELECT
      (SELECT json_group_array(json_object('id',g.id,'name',json_extract(g.record,'$.name'),
        'members',json_extract(g.record,'$.members'),
        'threads', (SELECT json_group_array(json_object('members',json_extract(t.value,'$.members')))
          FROM json_each(g.record,'$.threads') t),
        'remote',coalesce(json_array_length(g.record,'$.remoteMembers'),0))) FROM bot_groups g) AS rooms,
      (SELECT json_group_object(json_extract(b.value,'$.id'),json_extract(b.value,'$.folderWorkspaceId'))
        FROM profile.profile_state_documents p, json_each(p.payload) b WHERE p.domain='bots') AS homes,
      (SELECT json_group_object(w.dispatch_id,m.group_id) FROM bot_group_worker_operations w
        JOIN bot_group_operations o ON o.operation_id=w.operation_id
        JOIN bot_group_messages m ON m.id=o.message_id
        JOIN dispatch_contexts d ON d.id=w.dispatch_id WHERE d.completed_at IS NULL) AS links`
  const { stdout } = await exec(process.platform === 'darwin' ? '/usr/bin/sqlite3' : 'sqlite3',
    ['-readonly', '-json', '-cmd', '.timeout 300', db, sql], { timeout: 2000, maxBuffer: 2 * 1024 * 1024 })
  const [row] = JSON.parse(stdout)
  const homes = new Map<string, string>(Object.entries(JSON.parse(row.homes)))
  const sessions = new Map<string, Source>()
  const ids = new Map<string, string>()
  const groups = (JSON.parse(row.rooms) as GroupRow[]).map(room => {
    if (!room.id || !room.name || !Array.isArray(room.members)) throw new Error('群组字段不可用')
    const id = 'group-' + opaqueId(room.id)
    ids.set(room.id, id)
    const leaders = new Map<string, string>()
    for (const member of room.members) {
      const folder = homes.get(member.botId)
      if (folder) leaders.set(member.botId, 'bot:' + opaqueId('folder:' + folder))
    }
    // 旧话题中的已退出成员不能重新进入当前群名单。
    for (const member of [...room.members, ...room.threads.flatMap(t => t.members)]) {
      const leaderId = leaders.get(member.botId)
      if (leaderId && member.sessionId) sessions.set(member.sessionId, { groupId: id, leaderId })
    }
    return { id, name: room.name, leaderIds: [...leaders.values()],
      unavailable: room.remote + room.members.length - leaders.size }
  })
  const dispatches = new Map<string, string>()
  for (const [dispatch, room] of Object.entries<string>(JSON.parse(row.links))) {
    const id = ids.get(room)
    if (id) dispatches.set(dispatch, id)
  }
  return { groups, sessions, dispatches }
}

/** 快查只比较数据库及 WAL 元数据，最长 15 秒重新核对。删除时整体替换索引，不合并旧成员。 */
export function createGroupReader(base = root) {
  let cache: { stamp: string; index: GroupIndex; at: number } | undefined
  async function read(quick: boolean, retry = true): Promise<{ index: GroupIndex | null; changed: boolean }> {
    try {
      const file = join(base, 'orca-profile-index.json')
      const { activeProfileId } = JSON.parse(await readFile(file, 'utf8'))
      if (typeof activeProfileId !== 'string' || !/^[\w-]+$/.test(activeProfileId)) throw new Error('配置档不可用')
      const db = join(base, 'orchestration.db')
      const profile = join(base, 'profiles', activeProfileId, 'profile-state.db')
      const times = await Promise.all([db, db + '-wal', profile, profile + '-wal'].map(async path => {
        const info = await stat(path).catch(err => {
          if (path.endsWith('-wal') && err.code === 'ENOENT') return null
          throw err
        })
        return info && [info.ino, info.size, info.mtimeMs]
      }))
      const stamp = JSON.stringify([activeProfileId, times])
      if (quick && cache?.stamp === stamp && Date.now() - cache.at < 15000) return { index: cache.index, changed: false }
      const index = await loadIndex(db, profile)
      const changed = !cache || JSON.stringify([index.groups, ...index.sessions, ...index.dispatches]) !==
        JSON.stringify([cache.index.groups, ...cache.index.sessions, ...cache.index.dispatches])
      cache = { stamp, index, at: Date.now() }
      return { index, changed }
    } catch {
      // 配置档和 WAL 可能正在切换，重新定位一次；仍失败则丢弃旧目录。
      if (retry) return read(false, false)
      const changed = !!cache
      cache = undefined
      return { index: null, changed }
    }
  }
  return read
}
