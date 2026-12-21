/**
 * 极光猫猫工作室 2.5D 活世界 Worker 单元测试
 * 校验跨工作区猫猫状态汇总排序、本机今日/7日 Token 统计、状态跃迁战报差分、
 * 偏好持久化以及点击猫猫直达终端的回退逻辑。
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { buildTeam } from './bot-team'
import { collectAgyLocalUsage, type AgyFileCacheEntry } from './agy-usage'
import { dayStart, sampleUsage, type Ledger } from './usage-ledger'
import type { RosterAgentItem } from './protocol'

/** 临时覆盖 ORCA_AGY_SESSIONS_DIR 环境变量并在执行结束后自动恢复 */
async function withAgySessionsEnv<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.ORCA_AGY_SESSIONS_DIR
  process.env.ORCA_AGY_SESSIONS_DIR = dir
  try {
    return await fn()
  } finally {
    if (prev === undefined) {
      delete process.env.ORCA_AGY_SESSIONS_DIR
    } else {
      process.env.ORCA_AGY_SESSIONS_DIR = prev
    }
  }
}

test('正确汇总跨工作区猫猫状态、工作区分布与真实 Token 消耗', async () => {
  const now = Date.now()
  const host = mockHost({
    capabilities: [
      'workspace:read',
      'workspace:write',
      'agent:read',
      'history:read',
      'appearance:write',
      'storage:own'
    ],
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-main',
        branch: 'main',
        displayName: 'aurora-cat-studio',
        terminals: []
      },
      'project.list': {
        projects: [
          {
            id: 'proj-antigravity',
            name: 'antigravity-plugin',
            kind: 'git',
            hostId: 'local',
            path: '/tmp/antigravity-plugin'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-main',
            kind: 'worktree',
            name: 'main',
            project: 'antigravity-plugin',
            projectId: 'proj-antigravity',
            path: '/tmp/antigravity-plugin',
            branch: 'main',
            hostId: 'local',
            status: { state: 'working', unread: false, terminalCount: 3, lastActivityAt: 200 }
          }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: 'Codex', agent: 'codex', state: 'done', stateStartedAt: 100 },
          { terminalId: 't2', sessionId: 's1', title: '反重力', agent: 'antigravity', state: 'working', stateStartedAt: 150 },
          { terminalId: 't3', title: 'Claude', agent: 'claude', state: 'waiting', stateStartedAt: 120 }
        ]
      },
      'agent.listSessions': {
        sessions: [
          {
            sessionId: 's1',
            agent: 'antigravity',
            title: '2.5D 工作室',
            workspaceId: 'ws-main',
            hostId: 'local',
            branch: 'main',
            createdAt: dayStart(now - 5000),
            updatedAt: now - 1000,
            messageCount: 12,
            totalTokens: 1_200_000,
            running: true
          },
          {
            sessionId: 's2',
            agent: 'codex',
            title: '单测补齐',
            workspaceId: 'ws-main',
            hostId: 'local',
            branch: 'main',
            createdAt: now - 2 * 86400_000,
            updatedAt: now - 2 * 86400_000,
            messageCount: 6,
            totalTokens: 800_000,
            running: false
          }
        ],
        truncated: false
      },
      'terminal.focus': { focused: true }
    }
  })

  await withAgySessionsEnv('', async () => {
    const worker = await mountWorker(main, { host })
    try {
      const snap = await worker.request('roster.snapshot')

      assert.equal(snap.focusedWorkspaceName, 'aurora-cat-studio')
      assert.equal(snap.focusedProjectName, 'antigravity-plugin')
      assert.equal(snap.totalCount, 3)
      assert.equal(snap.workingCount, 1)
      assert.equal(snap.attentionCount, 1)
      assert.equal(snap.projects.length, 1)
      assert.equal(snap.projects[0].name, 'antigravity-plugin')
      assert.equal(snap.projects[0].isCurrent, true)
      assert.equal(snap.workspaces.length, 1)
      assert.equal(snap.workspaces[0].agentCount, 3)

      // 排序规则：waiting/blocked > working > done
      assert.equal(snap.agents[0].state, 'waiting')
      assert.equal(snap.agents[0].agentKind, 'claude')
      assert.equal(snap.agents[1].state, 'working')
      assert.equal(snap.agents[1].agentKind, 'antigravity')
      assert.equal(snap.agents[1].taskTitle, '2.5D 工作室')
      assert.deepEqual(snap.usage.dailyTokens, [0, 0, 0, 0, 800_000, 0, 1_200_000])
      assert.equal('rows' in snap.usage, false)
      assert.equal(snap.agents[2].state, 'done')
      assert.equal(snap.agents[2].agentKind, 'codex')

      // 校验真实 Token 聚合统计
      assert.equal(snap.usage.available, true)
      assert.equal(snap.usage.todayTokens, 1_200_000)
      assert.equal(snap.usage.weekTokens, 2_000_000)
      assert.equal(snap.usage.providers.length, 2)
      assert.equal(snap.usage.providers[0].agentKind, 'antigravity')

      // 验证点击猫猫聚焦终端
      const focused = await worker.request('stage.focusAgent', { terminalId: 't2', workspaceId: 'ws-main' })
      assert.equal(focused.ok, true)

      // 验证偏好（含 demoMode）写入与读回
      const saved = await worker.request('stage.prefs.set', {
        mode: 'night',
        quality: 'eco',
        effect: 'rain',
        pins: ['abc'],
        notes: { abc: '验证任务' },
        demoMode: true
      })
      assert.equal(saved.mode, 'night')
      assert.equal(saved.demoMode, true)

      const loaded = await worker.request('stage.prefs.get')
      assert.equal(loaded.mode, 'night')
      assert.equal(loaded.demoMode, true)
      assert.equal(loaded.quality, 'eco')
      assert.equal(loaded.effect, 'rain')
      assert.deepEqual(loaded.pins, ['abc'])
      assert.equal(loaded.notes.abc, '验证任务')
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })
})

test('状态跃迁时准确生成开工、举爪等你与全员收工战报', () => {
  const prev = new Map<string, RosterAgentItem['state']>([
    ['ws:1', 'done'],
    ['ws:2', 'working']
  ])

  const nextWorking: RosterAgentItem[] = [
    {
      id: 'ws:1',
      terminalId: 't1',
      workspaceId: 'ws',
      workspaceName: 'main',
      projectId: 'proj-1',
      projectName: 'antigravity-plugin',
      branch: 'main',
      agent: 'Codex',
      agentKind: 'codex',
      title: 'Codex',
      taskTitle: '整理文档',
      state: 'working',
      stateStartedAt: 1000,
      isCurrentWorkspace: true,
      isCurrentProject: true
    },
    {
      id: 'ws:2',
      terminalId: 't2',
      workspaceId: 'ws',
      workspaceName: 'MAC插件',
      projectId: 'proj-2',
      projectName: 'MAC插件',
      branch: 'feat',
      agent: '反重力',
      agentKind: 'antigravity',
      title: '反重力',
      taskTitle: '确认发布',
      state: 'waiting',
      stateStartedAt: 1000,
      isCurrentWorkspace: false,
      isCurrentProject: false
    }
  ]

  const firstDiff = main.diffRosterActivities(prev, nextWorking, 2000)
  assert.equal(firstDiff.length, 2)
  assert.equal(firstDiff[0].kind, 'started')
  assert.equal(firstDiff[1].kind, 'attention')
  const twins = nextWorking.map(a => ({ ...a, agent: 'Codex', workspaceName: 'main' }))
  const event = main.diffRosterActivities(new Map([['ws:1', 'working']]), twins, 2100)
  assert.equal(event.length, 1)
  assert.equal(event[0].agentId, 'ws:2')
  assert.equal(event[0].projectId, 'proj-2')
  assert.equal(event[0].text.includes('确认发布'), true)

  const prevBusy = new Map<string, RosterAgentItem['state']>([
    ['ws:1', 'working'],
    ['ws:2', 'waiting']
  ])
  const allDone = nextWorking.map((item) => ({ ...item, state: 'done' as const }))
  const doneDiff = main.diffRosterActivities(prevBusy, allDone, 3000)
  assert.equal(doneDiff.filter((e) => e.kind === 'done').length, 2)
  assert.equal(doneDiff.some((e) => e.kind === 'all_done'), true)
})

test('反重力本地日志增量采集：去重、缓存零读取、追加增量与截断重写', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aurora-agy-usage-'))
  try {
    const now = new Date('2026-12-11T12:00:00Z').getTime()
    const logsDir = path.join(tmpRoot, 'sess-hash-1', 'brain', 'conv-1', '.system_generated', 'logs')
    await fs.mkdir(logsDir, { recursive: true })

    const compactPath = path.join(logsDir, 'transcript.jsonl')
    const fullPath = path.join(logsDir, 'transcript_full.jsonl')

    // 同时写入精简版和完整版，验证每个会话只统计一次且按 step_index 去重
    const initialLines = [
      // 非模型响应，应忽略
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-11T09:00:00Z' }),
      // 未完成状态，应忽略
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        created_at: '2026-12-11T09:01:00Z',
        input_tokens: 999,
        output_tokens: 99,
        cache_read_tokens: 0
      }),
      // 同一步骤最终完成态，应计入今日
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-11T09:01:10Z',
        input_tokens: 1_000,
        output_tokens: 200,
        cache_read_tokens: 5_000
      }),
      // 3 天前步骤，仅计入近 7 日
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-08T10:00:00Z',
        input_tokens: 3_000,
        output_tokens: 500,
        cache_read_tokens: 10_000
      }),
      // 10 天前老步骤，应被 7 日窗口过滤
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:00Z',
        input_tokens: 8_000,
        output_tokens: 1_000,
        cache_read_tokens: 20_000
      })
    ]
    const initialBody = `${initialLines.join('\n')}\n`
    await fs.writeFile(compactPath, initialBody, 'utf8')
    await fs.writeFile(fullPath, initialBody, 'utf8')

    const cache = new Map<string, AgyFileCacheEntry>()

    // 1. 首次全量读取
    const first = await collectAgyLocalUsage({ roots: [tmpRoot], now, cache })
    assert.equal(first.hasLogs, true)
    assert.equal(first.filesRead, 1)
    assert.equal(first.sessions7d, 1)
    assert.equal(first.todayTokens, 6_200)
    assert.equal(first.todayCacheReadTokens, 5_000)
    assert.equal(first.weekTokens, 6_200 + 13_500)
    assert.equal(first.weekCacheReadTokens, 15_000)
    // 七日窗口之外的旧响应仍能在三十日趋势中找到。
    assert.equal(first.rows?.length, 3)
    assert.equal(first.rows?.reduce((sum, r) => sum + r.tokens, 0), 48_700)

    // 2. 文件未变动：命中缓存，零磁盘读取
    const second = await collectAgyLocalUsage({ roots: [tmpRoot], now, cache })
    assert.equal(second.filesRead, 0)
    assert.equal(second.todayTokens, 6_200)
    assert.equal(second.weekTokens, 19_700)

    // 3. 日志追加新步骤：走字节偏移增量读取
    const appendedLine = `${JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T10:30:00Z',
      input_tokens: 400,
      output_tokens: 100,
      cache_read_tokens: 2_500
    })}\n`
    await fs.appendFile(compactPath, appendedLine, 'utf8')
    const third = await collectAgyLocalUsage({ roots: [tmpRoot], now, cache })
    assert.equal(third.filesRead, 1)
    assert.equal(third.todayTokens, 6_200 + 3_000)
    assert.equal(third.todayCacheReadTokens, 7_500)
    assert.equal(third.weekTokens, 19_700 + 3_000)
    assert.equal(third.weekCacheReadTokens, 17_500)

    // 4. 文件被截断重写：自动重算该单份会话
    const rewritten = `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-11T11:00:00Z',
      input_tokens: 500,
      output_tokens: 100,
      cache_read_tokens: 400
    })}\n`
    await fs.writeFile(compactPath, rewritten, 'utf8')
    const fourth = await collectAgyLocalUsage({ roots: [tmpRoot], now, cache })
    assert.equal(fourth.filesRead, 1)
    assert.equal(fourth.todayTokens, 1_000)
    assert.equal(fourth.weekTokens, 1_000)
    assert.equal(fourth.weekCacheReadTokens, 400)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('Worker 将反重力本地日志真实用量合并进算力看板并保留运行中计数', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aurora-agy-worker-'))
  try {
    const now = Date.now()
    const logsDir = path.join(tmpRoot, 'sess-hash-w', 'brain', 'conv-w1', '.system_generated', 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    await fs.writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(now - 60_000).toISOString(),
        input_tokens: 100_000,
        output_tokens: 50_000,
        cache_read_tokens: 850_000
      })}\n`,
      'utf8'
    )

    const host = mockHost({
      capabilities: ['workspace:read', 'agent:read', 'history:read', 'storage:own'],
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-main',
          branch: 'main',
          displayName: 'main',
          terminals: []
        },
        'project.list': { projects: [], truncated: false },
        'workspace.list': { workspaces: [], truncated: false },
        'agents.list': { agents: [] },
        'agent.listSessions': {
          sessions: [
            {
              sessionId: 'codex-1',
              agent: 'codex',
              title: 'Codex 任务',
              workspaceId: 'ws-main',
              hostId: 'local',
              branch: 'main',
              createdAt: dayStart(now - 5000),
              updatedAt: now - 5_000,
              messageCount: 10,
              totalTokens: 1_000_000,
              running: false
            },
            {
              sessionId: 'agy-1',
              agent: 'antigravity',
              title: '反重力任务',
              workspaceId: 'ws-main',
              hostId: 'local',
              branch: 'main',
              createdAt: now - 120_000,
              updatedAt: now - 1_000,
              messageCount: 4,
              totalTokens: 0,
              running: true
            }
          ],
          truncated: false
        }
      }
    })

    await withAgySessionsEnv(tmpRoot, async () => {
      const worker = await mountWorker(main, { host })
      try {
        const snap = await worker.request('roster.snapshot')
        assert.equal(snap.usage.available, true)
        assert.equal(snap.usage.todayTokens, 2_000_000)
        assert.equal(snap.usage.weekTokens, 2_000_000)
        const agyProvider = snap.usage.providers.find((p) => p.agentKind === 'antigravity')
        assert.ok(agyProvider)
        assert.equal(agyProvider.todayTokens, 1_000_000)
        assert.equal(agyProvider.weekTokens, 1_000_000)
        assert.equal(agyProvider.cacheReadTokens, 850_000)
        assert.equal(agyProvider.todayCacheReadTokens, 850_000)
        assert.equal(agyProvider.runningCount, 1)
        assert.equal(agyProvider.sharePct, 50)
      } finally {
        await worker.deactivate()
      }
    })
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

/** 在本地午夜前后采样同一会话，校验去重、计数回退和 Worker 重启。 */
test('会话增量按自然日归属，旧样本和重复样本不重算', () => {
  const midnight = new Date(2026, 11, 12).getTime()
  const session = {
    sessionId: 'sample', workspaceId: 'workspace', hostId: 'local', agent: 'codex',
    totalTokens: 900, updatedAt: midnight - 1000, createdAt: midnight - 3600000, running: true
  }
  const ledger: Ledger = { counters: {}, rows: [] }
  const now = midnight + 120000
  sampleUsage(ledger, [session], now, main.resolveAgentKind)
  const restored: Ledger = JSON.parse(JSON.stringify(ledger))
  const today = { ...session, totalTokens: 980, updatedAt: midnight + 1000 }
  sampleUsage(restored, [today, today, session], now, main.resolveAgentKind)
  assert.equal(sampleUsage(restored, [today], now, main.resolveAgentKind), false)
  sampleUsage(restored, [{ ...today, totalTokens: 0, updatedAt: midnight + 2000 }], now, main.resolveAgentKind)
  sampleUsage(restored, [{ ...today, updatedAt: midnight + 3000 }], now, main.resolveAgentKind)
  const summary = main.summarizeSessionUsage([today], restored.rows, now)
  assert.deepEqual(summary.dailyTokens, [0, 0, 0, 0, 0, 900, 80])
  assert.equal(summary.todayTokens, 80)
  assert.equal(summary.weekTokens, 980)
  assert.equal(restored.rows.length, 2)
  assert.equal(JSON.stringify(restored).includes('sample'), false)
  sampleUsage(restored, [], new Date(2027, 0, 15).getTime(), main.resolveAgentKind)
  assert.deepEqual(restored, { rows: [], counters: {} })
})

test('首次看到跨天的历史总数只记录基线，后续仅计新增量', () => {
  const now = new Date(2026, 11, 12, 12).getTime()
  const seed = {
    sessionId: '跨天', hostId: 'local', agent: 'claude', workspaceId: null, running: true,
    createdAt: now - 86400000, updatedAt: now - 2000, totalTokens: 1800
  }
  const ledger: Ledger = { counters: {}, rows: [] }
  sampleUsage(ledger, [seed], now, main.resolveAgentKind)
  assert.equal(ledger.rows.length, 0)
  sampleUsage(ledger, [{ ...seed, totalTokens: 2000, updatedAt: now }], now, main.resolveAgentKind)
  assert.equal(ledger.rows[0].tokens, 200)
  assert.equal(ledger.rows[0].kind, 'claude')
})

test('主题切换配对应用和终端，快捷命令保留当前系列', async () => {
  // 只验证宿主收到的请求，测试不会修改用户正在使用的主题。
  const host = mockHost({
    capabilities: ['appearance:write', 'storage:own'],
    results: {
      'appearance.read': { revision: 'a'.repeat(64) },
      'appearance.apply': { revision: 'b'.repeat(64), themeId: 'plugin:local.aurora-cat-studio/aurora-cat-veil', mode: 'dark', delivery: 'published' }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    for (const [variant, opposite] of [['veil', 'moon'], ['moon', 'veil'], ['night', 'day'], ['day', 'night']] as const) {
      await worker.request('stage.prefs.set', { mode: variant })
      assert.equal((await worker.request('stage.prefs.get')).mode, variant)
      const result = await worker.request('stage.applyTheme', { variant })
      assert.equal(result.ok, true, result.message)
      await worker.command('aurora-cat.toggleMode')
      assert.equal((await worker.request('stage.prefs.get')).mode, opposite)
      assert.deepEqual(host.callsOf('appearance.apply').slice(-2), [variant, opposite].map(id => ({
        expectedRevision: 'a'.repeat(64), app: `aurora-cat-${id}`, terminal: `aurora-cat-terminal-${id}`
      })))
    }
  } finally {
    await worker.deactivate()
  }
})

// 同一机器人开多个会话也只占一个位置，执行猫必须有可验证的派发链。
test('主管按主工作区合并，跨项目直属执行猫去重，排除无关会话', () => {
  const chat = { agentType: 'codex', state: 'done' as const, stateStartedAt: 100, orcaSessionId: 'a' }
  const home = { hostId: 'local', worktreeId: 'home', botHome: true, bot: '主管甲',
    agents: [chat, { ...chat, orcaSessionId: 'b', state: 'waiting' as const }] }
  const project = { hostId: 'local', worktreeId: 'proj', agents: [
    { ...chat, orcaSessionId: 'c', state: 'working' as const }, { ...chat, orcaSessionId: 'other' }
  ] }
  const link = { id: '1', creator_orca_session_id: 'a', assignee_orca_session_id: 'c' }
  const result = buildTeam([home, project], [link, link, { ...link, creator_orca_session_id: 'other' }])
  assert.equal(result.rows.length, 2)
  assert.equal(result.rows[0].state, 'waiting')
  assert.equal(result.rows[0].id, result.rows[1].leaderId)
  assert.equal(result.rows[1].state, 'working')
  assert.equal(result.partial, false)
  assert.equal(buildTeam([home], [link]).partial, true)
  assert.equal(buildTeam([{ ...home, agents: [] }], []).rows[0].id, result.rows[0].id)
  assert.equal(buildTeam([{ ...home, hostId: 'ssh:other' }], []).rows.length, 0)
})

test('AGY 只关联唯一且完全匹配的目录，短任务保留半小时，不增加直属计数', () => {
  const now = Date.now()
  const home = { hostId: 'local', worktreeId: 'h', botHome: true, bot: '主管', path: '/bots/测试', agents: [] }
  const row = { id: 'agy1', workspace_uris: '["file:///bots/%E6%B5%8B%E8%AF%95"]',
    started: now - 25000, updated: now - 1000, running: 0 }
  const team = buildTeam([home], [], [row, row,
    { ...row, id: 'other', workspace_uris: '["file:///bots/测试-2"]' },
    { ...row, id: 'mixed', workspace_uris: '["file:///bots/测试","file:///other"]' },
    { ...row, id: 'bad', workspace_uris: 'invalid' },
    { ...row, id: 'expired', updated: now - 1800000 }
  ], now)
  assert.equal(team.rows.length, 2)
  assert.equal(team.rows[1].state, 'done')
  assert.equal(team.rows[1].stateStartedAt, row.updated)
  assert.equal(team.rows[1].leaderId, team.rows[0].id)
  assert.ok('reportCount' in team.rows[0] && team.rows[0].reportCount === 0)
  const active = buildTeam([home], [], [{ ...row, running: 1 }], now)
  assert.equal(active.rows[1].state, 'working')
  assert.equal(active.rows[1].id, team.rows[1].id)
  assert.equal(active.rows[1].stateStartedAt, row.started)
})

test('子任务活跃时独立显示，完成后不混入主管会话数或忙闲状态', () => {
  const mainChat = { orcaSessionId: 'main', agentType: 'antigravity', state: 'done' as const, stateStartedAt: 100 }
  const worker = { ...mainChat, orcaSessionId: 'child', parentPaneKey: 'pane-main',
    state: 'working' as const, stateStartedAt: 200, taskTitle: '独立任务' }
  const home = { hostId: 'local', botHome: true, bot: '小管事', worktreeId: 'bot',
    agents: [worker, mainChat] }
  const active = buildTeam([home], [{ id: 'dispatch', creator_orca_session_id: 'main', assignee_orca_session_id: 'child' }])
  assert.equal(active.rows.length, 2)
  assert.equal(active.rows[0].taskTitle, '1 个会话')
  assert.equal(active.rows[1].state, 'working')
  // 模拟派发先结束、工作区状态尚未更新，以及任务已结束但仍保留记录。
  for (const state of ['working', 'done'] as const) {
    const after = buildTeam([{ ...home, agents: [mainChat, { ...worker, state }] }], [])
    assert.equal(after.rows.length, 1)
    assert.equal(after.rows[0].taskTitle, '1 个会话')
    assert.equal(after.rows[0].state, 'done')
    assert.equal(after.rows[0].stateStartedAt, 100)
  }
  const onlyChild = buildTeam([{ ...home, agents: [worker] }], [])
  assert.equal(onlyChild.rows[0].taskTitle, '暂无打开的会话')
})
