/**
 * 对话归档核心扫描与安全回收单元测试
 * 使用系统临时目录构造隔离样本，验证 4 类 AI 助手记录解析、系统提示降噪、
 * 运行中保护、白名单路径校验与移入废纸篓逻辑，绝不触碰真实用户数据。
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  extractAntigravityUserText,
  getDefaultRoots,
  isAllowedTrashTarget,
  readSessionDetail,
  scanAllSessions,
  trashSessions,
  type ScannerRoots
} from './scanner'

let tmpDir: string | undefined

/** 创建带完整目录结构的临时测试环境 */
async function createTempRoots(): Promise<ScannerRoots> {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-chat-archive-test-'))
  const roots: ScannerRoots = {
    agyNativeRoot: path.join(tmpDir, 'agy-native'),
    agyOrcaRoots: [path.join(tmpDir, 'agy-orca')],
    claudeRoot: path.join(tmpDir, 'claude'),
    codexRoot: path.join(tmpDir, 'codex'),
    grokRoot: path.join(tmpDir, 'grok'),
    trashDir: path.join(tmpDir, 'trash')
  }
  await Promise.all([
    fs.mkdir(path.join(roots.agyNativeRoot, 'brain'), { recursive: true }),
    fs.mkdir(path.join(roots.agyNativeRoot, 'conversations'), { recursive: true }),
    fs.mkdir(roots.agyOrcaRoots[0], { recursive: true }),
    fs.mkdir(roots.claudeRoot, { recursive: true }),
    fs.mkdir(roots.codexRoot, { recursive: true }),
    fs.mkdir(roots.grokRoot, { recursive: true }),
    fs.mkdir(roots.trashDir!, { recursive: true })
  ])
  return roots
}

/** 将文件修改时间拨回 1 分钟前，避免触发 15 秒活跃写入保护 */
async function backdate(filePath: string): Promise<void> {
  const past = new Date(Date.now() - 120_000)
  await fs.utimes(filePath, past, past)
}

afterEach(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true })
    tmpDir = undefined
  }
})

test('精准剥离 Antigravity USER_REQUEST 提问正文与 Orca Bot 上下文块', () => {
  const raw =
    '<USER_REQUEST>\n[Orca: your other chats active in the last 48 h]\n<<<\nchat:123 "Home"\n>>>\n\n帮我整理一下项目结构\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n2026-12-11\n</ADDITIONAL_METADATA>'
  assert.equal(extractAntigravityUserText(raw), '帮我整理一下项目结构')
})

test('扫描并解析四类 AI 助手聊天记录且过滤系统上下文噪声', async () => {
  const roots = await createTempRoots()

  // 1. 构造 Antigravity 原生会话
  const agyId = 'agy-1111-aaaa'
  const agyLogDir = path.join(roots.agyNativeRoot, 'brain', agyId, '.system_generated', 'logs')
  await fs.mkdir(agyLogDir, { recursive: true })
  const agyTranscript = path.join(agyLogDir, 'transcript.jsonl')
  await fs.writeFile(
    agyTranscript,
    [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-10T01:00:00Z',
        content: '<USER_REQUEST>\n反重力侧边栏怎么玩\n</USER_REQUEST>'
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T01:00:05Z',
        content: '可以写一个 Orca 插件来统一管理聊天记录！'
      })
    ].join('\n')
  )
  await backdate(agyTranscript)

  // 2. 构造 Claude Code 会话
  const claudeProj = path.join(roots.claudeRoot, '-Users-demo-app')
  await fs.mkdir(claudeProj, { recursive: true })
  const claudeFile = path.join(claudeProj, 'claude-2222.jsonl')
  await fs.writeFile(
    claudeFile,
    [
      JSON.stringify({ type: 'custom-title', customTitle: '优化渲染性能', sessionId: 'claude-2222' }),
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-2222',
        cwd: '/Users/demo/app',
        timestamp: '2026-12-10T02:00:00Z',
        message: { role: 'user', content: '画面帧率有点低怎么排查？' }
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-2222',
        timestamp: '2026-12-10T02:00:10Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '先看下主线程长任务和重绘区域。' }] }
      })
    ].join('\n')
  )
  await backdate(claudeFile)

  // 3. 构造 Codex 会话（包含应被过滤的系统指令消息）
  const codexDir = path.join(roots.codexRoot, '2026', '12', '10')
  await fs.mkdir(codexDir, { recursive: true })
  const codexFile = path.join(codexDir, 'rollout-codex-3333.jsonl')
  await fs.writeFile(
    codexFile,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-10T03:00:00Z',
        payload: { id: 'codex-3333', cwd: '/Users/demo/codex-repo' }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-10T03:00:01Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo' }]
        }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-10T03:00:02Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '帮我写个单元测试' }]
        }
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-10T03:00:05Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '好的，已经补充完核心用例。' }]
        }
      })
    ].join('\n')
  )
  await backdate(codexFile)

  // 4. 构造 Grok 会话
  const grokSessDir = path.join(roots.grokRoot, '%2FUsers%2Fdemo%2Fgrok-proj', 'grok-4444')
  await fs.mkdir(grokSessDir, { recursive: true })
  const grokSummary = path.join(grokSessDir, 'summary.json')
  await fs.writeFile(
    grokSummary,
    JSON.stringify({
      info: { id: 'grok-4444', cwd: '/Users/demo/grok-proj' },
      session_summary: '代码审查结论汇总',
      created_at: '2026-12-10T04:00:00Z',
      updated_at: '2026-12-10T04:05:00Z',
      num_chat_messages: 2,
      session_kind: 'subagent'
    })
  )
  await fs.writeFile(
    path.join(grokSessDir, 'chat_history.jsonl'),
    [
      JSON.stringify({ type: 'user', synthetic_reason: 'auto', content: '忽略我' }),
      JSON.stringify({ type: 'user', content: [{ type: 'text', text: '请给出审查结论' }] }),
      JSON.stringify({ type: 'assistant', content: '全部边界条件已通过。' })
    ].join('\n')
  )
  await backdate(grokSummary)

  // 执行扫描并断言
  const sessions = await scanAllSessions(roots)
  assert.equal(sessions.length, 4)

  const agy = sessions.find((s) => s.agent === 'antigravity')!
  assert.equal(agy.title, '反重力侧边栏怎么玩')
  const agyDetail = await readSessionDetail(agy)
  assert.equal(agyDetail.messages.length, 2)
  assert.equal(agyDetail.messages[0].role, 'user')

  const claude = sessions.find((s) => s.agent === 'claude')!
  assert.equal(claude.title, '优化渲染性能')
  assert.equal(claude.projectName, 'app')

  const codex = sessions.find((s) => s.agent === 'codex')!
  assert.equal(codex.title, '帮我写个单元测试')
  const codexDetail = await readSessionDetail(codex)
  assert.equal(codexDetail.messages.length, 2)

  const grok = sessions.find((s) => s.agent === 'grok')!
  assert.equal(grok.title, '代码审查结论汇总')
  assert.equal(grok.isSubagent, true)
  const grokDetail = await readSessionDetail(grok)
  assert.equal(grokDetail.messages.length, 2)
})

test('安全移入废纸篓：保护运行中会话且拦截白名单外路径', async () => {
  const roots = await createTempRoots()

  // 校验白名单防路径穿越
  assert.equal(await isAllowedTrashTarget(roots.claudeRoot, roots), false)
  assert.equal(await isAllowedTrashTarget(path.join(tmpDir!, 'outside.txt'), roots), false)

  // 构造两条 Claude 会话：一条空闲、一条运行中
  const proj = path.join(roots.claudeRoot, 'demo')
  await fs.mkdir(proj, { recursive: true })
  const idleFile = path.join(proj, 'idle.jsonl')
  const busyFile = path.join(proj, 'busy.jsonl')
  await fs.writeFile(idleFile, JSON.stringify({ type: 'user', sessionId: 'idle', message: { content: '可以删除' } }))
  await fs.writeFile(busyFile, JSON.stringify({ type: 'user', sessionId: 'busy', message: { content: '正在运行' } }))
  await backdate(idleFile)
  await backdate(busyFile)

  const sessions = await scanAllSessions(roots, [{ sessionId: 'busy', agent: 'claude', running: true }])
  const res = await trashSessions(sessions, roots)

  // 空闲会话已安全移入废纸篓，原文件不存在但废纸篓里有备份
  assert.deepEqual(res.deletedUids, ['claude:idle'])
  assert.equal(res.failed.length, 1)
  assert.equal(res.failed[0].uid, 'claude:busy')

  const trashEntries = await fs.readdir(roots.trashDir!)
  assert.equal(trashEntries.length, 1)
  assert.ok(trashEntries[0].includes('idle.jsonl'))

  // 运行中的原文件完好无损
  const busyExists = await fs
    .stat(busyFile)
    .then(() => true)
    .catch(() => false)
  assert.equal(busyExists, true)
})

test('Windows 使用漫游目录，支持自定义配置、跨盘和 APPDATA 缺失', () => {
  const home = 'C:/Users/测试 用户'
  const standard = getDefaultRoots(home, 'win32', {})
  assert.deepEqual(standard.agyOrcaRoots, [path.win32.join(home, 'AppData/Roaming/orca/agy-sessions')])
  assert.equal(standard.trashDir, null)
  const roaming = getDefaultRoots(home, 'win32', { APPDATA: 'D:/用户 数据' })
  assert.deepEqual(roaming.agyOrcaRoots, [
    path.win32.join('D:/用户 数据/orca/agy-sessions'),
    path.win32.join(home, '.gemini/sessions')
  ])
  const custom = getDefaultRoots(home, 'win32', { ORCA_USER_DATA_PATH: 'C:/Orca Data', APPDATA: 'D:/roaming' })
  assert.deepEqual(custom.agyOrcaRoots, [path.win32.join('C:/Orca Data/agy-sessions')])
})

test('macOS 继续使用原有的原生目录、托管目录与废纸篓', () => {
  const roots = getDefaultRoots('/Users/demo', 'darwin', { APPDATA: 'D:/other' })
  assert.deepEqual(roots.agyOrcaRoots, ['/Users/demo/Library/Application Support/orca/agy-sessions'])
  assert.equal(roots.agyNativeRoot, '/Users/demo/.gemini/antigravity')
  assert.equal(roots.trashDir, '/Users/demo/.Trash')
})

test('Orca 托管对话支持跨盘副本去重、完整日志、CRLF 与运行保护', async () => {
  const roots = await createTempRoots()
  roots.agyOrcaRoots.push(path.join(tmpDir!, '测试 用户', '.gemini', 'sessions'))
  // 两处共用会话 ID，旧副本只有简单日志，新副本仅有完整日志。
  const [oldDir, newDir] = roots.agyOrcaRoots.map(root => path.join(root, 'slot', 'brain', 'session-1'))
  for (const dir of [oldDir, newDir]) {
    const logs = path.join(dir, '.system_generated', 'logs')
    await fs.mkdir(logs, { recursive: true })
    const file = path.join(logs, dir === oldDir ? 'transcript.jsonl' : 'transcript_full.jsonl')
    await fs.writeFile(file, [
      JSON.stringify({ type: 'USER_INPUT', content: dir === oldDir ? '旧记录' : '新记录' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已收到' })
    ].join('\r\n'))
    if (dir === oldDir) await backdate(file)
  }
  const sessions = await scanAllSessions(roots)
  assert.equal(sessions.length, 1)
  const [session] = sessions
  assert.equal(session.uid, 'antigravity:orca:session-1')
  assert.equal(session.title, '新记录')
  assert.deepEqual(session.trashTargets, [newDir])
  assert.equal((await readSessionDetail(session)).messages[1].text, '已收到')
  assert.equal(await isAllowedTrashTarget(newDir, roots), true)
  assert.equal((await trashSessions(sessions, roots)).failed.length, 1)
  assert.ok((await fs.stat(oldDir)).isDirectory())
  assert.ok((await fs.stat(newDir)).isDirectory())
})
