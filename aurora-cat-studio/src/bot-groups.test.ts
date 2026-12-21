/** 在临时 SQLite 数据库模拟共享、退群和删除，不使用真实群组或消息。 */
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert } from 'orca/testing'
import { createGroupReader } from './bot-groups'
import { buildTeam } from './bot-team'

test('群目录缓存跟随改名、退群、删群与损坏，派发按会话和操作 ID 归属', async () => {
  const base = await mkdtemp(join(tmpdir(), 'aurora-group-'))
  const dir = join(base, 'profiles', 'local-default')
  const db = join(base, 'orchestration.db')
  const run = (sql: string, path = db) =>
    execFileSync(process.platform === 'darwin' ? '/usr/bin/sqlite3' : 'sqlite3', [path, sql])
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(join(base, 'orca-profile-index.json'), '{"activeProfileId":"local-default"}')
    run(`CREATE TABLE profile_state_documents(domain TEXT, payload TEXT);
      INSERT INTO profile_state_documents VALUES ('bots','[{"id":"dev","folderWorkspaceId":"one"}]');`,
      join(dir, 'profile-state.db'))
    run(`CREATE TABLE bot_groups(id TEXT PRIMARY KEY, record TEXT);
      CREATE TABLE bot_group_worker_operations(dispatch_id TEXT,operation_id TEXT);
      CREATE TABLE bot_group_operations(operation_id TEXT,message_id TEXT);
      CREATE TABLE bot_group_messages(id TEXT,group_id TEXT);
      CREATE TABLE dispatch_contexts(id TEXT,completed_at TEXT);
      INSERT INTO bot_groups VALUES
      ('a','{"name":"项目 A","members":[{"botId":"dev","sessionId":"s1"}],"threads":[{"members":[{"botId":"dev","sessionId":"thread"}]}]}'),
      ('b','{"name":"项目 B","members":[{"botId":"dev","sessionId":"s2"}]}');
      INSERT INTO bot_group_worker_operations VALUES ('dispatch','op');
      INSERT INTO bot_group_operations VALUES ('op','m');
      INSERT INTO bot_group_messages VALUES ('m','a');
      INSERT INTO dispatch_contexts VALUES ('dispatch',NULL);`)
    const read = createGroupReader(base)
    const result = await read(false)
    assert.ok(result.index)
    const index = result.index!
    assert.equal(index.groups.length, 2)
    assert.equal(index.groups[0].leaderIds[0], index.groups[1].leaderIds[0])
    assert.equal(index.sessions.get('thread')?.groupId, index.groups[0].id)
    assert.equal((await read(true)).changed, false)
    const agent = { orcaSessionId: 'main', agentType: 'codex', state: 'working' as const, stateStartedAt: 1 }
    const spaces = [
      { hostId: 'local', worktreeId: 'folder:one', bot: '开发', botHome: true, agents: [agent] },
      { hostId: 'local', worktreeId: 'w', displayName: '项目工作区', agents: [{ ...agent, orcaSessionId: 'worker' }] }
    ]
    const dispatch = { id: 'dispatch', creator_orca_session_id: 'main', assignee_orca_session_id: 'worker' }
    const source = (creator: string, id = 'dispatch') => {
      const team = buildTeam(spaces, [{ ...dispatch, id, creator_orca_session_id: creator }], [], 1, index)
      assert.equal(team.rows.length, 2)
      const worker = team.rows[1]
      return 'sourceGroupId' in worker ? worker.sourceGroupId : null
    }
    assert.equal(source('main'), index.groups[0].id)
    assert.equal(source('thread', 'other'), index.groups[0].id)
    assert.equal(source('s2'), undefined)
    run("UPDATE bot_groups SET record=json_set(record,'$.name','项目 A 改名') WHERE id='a'")
    assert.equal((await read(true)).index?.groups[0].name, '项目 A 改名')
    run("UPDATE bot_groups SET record=json_set(record,'$.members',json('[]')) WHERE id='a'")
    const left = (await read(true)).index!
    assert.equal(left.groups[0].leaderIds.length, 0)
    assert.equal(left.sessions.has('thread'), false)
    run("DELETE FROM bot_groups WHERE id='a'")
    const remaining = (await read(true)).index!
    assert.equal(remaining.groups.length, 1)
    assert.equal(remaining.groups[0].name, '项目 B')
    assert.equal(remaining.dispatches.size, 0)
    run('DELETE FROM bot_groups')
    assert.deepEqual((await read(true)).index?.groups, [])
    run('DROP TABLE bot_groups')
    assert.equal((await read(true)).index, null)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
