/** 工位分配、网格寻路与猫猫性格。按身份分配昵称，状态排序不影响名牌。 */
export const GRID_COLS = 16
export const GRID_ROWS = 14
/** 6 张代码工坊工位坐标（桌子与对应猫咪座位） */
export const WORK_DESKS = [
  { desk: [5, 2], seat: [5, 3], chairColor: '#56c4d8' },
  { desk: [9, 2], seat: [9, 3], chairColor: '#f59e6c' },
  { desk: [13, 2], seat: [13, 3], chairColor: '#8fa8ff' },
  { desk: [5, 5], seat: [5, 6], chairColor: '#5ad6b2' },
  { desk: [9, 5], seat: [9, 6], chairColor: '#f6b95c' },
  { desk: [13, 5], seat: [13, 6], chairColor: '#b794f4' }
]

/** 求助议事厅席位（waiting / blocked 猫猫优先小跑到这里举爪招手，避开桌椅） */
export const MEETING_SPOTS = [
  { pos: [10.6, 8.8], face: 1, act: 'attention' },
  { pos: [14.7, 9.6], face: -1, act: 'attention' },
  { pos: [11.6, 12.1], face: 1, act: 'attention' },
  { pos: [14.6, 11.4], face: -1, act: 'attention' }
]

/** 休息区暖炉与沙发、茶水间摸鱼漫步点（严格与所有家具、隔断墙及相邻点保持 >=1.5 格舒适间距，绝不穿模叠字） */
export const IDLE_SPOTS = [
  { pos: [2.1, 9.8], act: 'napping', zone: 'LOUNGE', label: '在壁炉地毯打呼噜' },
  { pos: [2.6, 11.8], act: 'napping', zone: 'LOUNGE', label: '蜷在暖炉边眯眼打盹' },
  { pos: [4.6, 9.9], act: 'lounge', zone: 'LOUNGE', label: '在沙发旁伸懒腰' },
  { pos: [7.5, 9.4], act: 'lounge', zone: 'LOUNGE', label: '在休息区空地散步' },
  { pos: [7.2, 11.6], act: 'lounge', zone: 'LOUNGE', label: '盯着毛线球桌发呆' },
  { pos: [9.7, 11.3], act: 'coffee', zone: 'PANTRY', label: '在茶水间喝热可可' },
  { pos: [11.0, 11.7], act: 'coffee', zone: 'PANTRY', label: '偷吃一根小鱼干' },
  { pos: [2.2, 5.2], act: 'lounge', zone: 'SERVER', label: '巡视极光服务器灯' },
  { pos: [7.4, 3.8], act: 'lounge', zone: 'DEV', label: '在工坊走廊散步' }
]

/** 不可通行的家具/墙体格点，供 BFS 寻路避障 */
const BLOCKED_CELLS = new Set([
  // 机房机柜
  '0,1', '0,2', '0,3', '0,4', '1,1', '1,2', '1,3', '1,4',
  // 机房监控台
  '1,5',
  // 6 张工位桌
  '5,2', '9,2', '13,2', '5,5', '9,5', '13,5',
  // 书架与盆栽
  '4,0', '5,0', '6,0', '15,0', '0,7', '15,7', '0,13', '15,13',
  // 暖炉与沙发与台球桌
  '0,9', '0,10', '3,8', '4,8', '5,8', '4,11', '5,11', '6,11',
  // 议事厅大桌子
  '12,9', '13,9', '12,10', '13,10',
  // 茶水间冰箱与吧台
  '8,13', '9,13', '10,13',
  // 房间内隔断墙（预留门洞：col=3 的 row=4；row=7 的 col=2, 7, 11；col=9 的 row=9）
  '3,0', '3,1', '3,2', '3,3', '3,5', '3,6',
  '0,7', '1,7', '3,7', '4,7', '5,7', '6,7', '8,7', '9,7', '10,7', '12,7', '13,7', '14,7',
  '9,8', '9,10'
])

/** 判断单元格是否允许通行 */
function isWalkable(c, r) {
  if (c < 0 || c >= GRID_COLS || r < 0 || r >= GRID_ROWS) return false
  return !BLOCKED_CELLS.has(`${c},${r}`)
}

/** 轻量 BFS 最短路径寻路（确保小猫绕开家具并走房门，不穿墙） */
export function findPath(startCol, startRow, targetCol, targetRow) {
  const sc = Math.max(0, Math.min(GRID_COLS - 1, Math.round(startCol)))
  const sr = Math.max(0, Math.min(GRID_ROWS - 1, Math.round(startRow)))
  const tc = Math.max(0, Math.min(GRID_COLS - 1, Math.round(targetCol)))
  const tr = Math.max(0, Math.min(GRID_ROWS - 1, Math.round(targetRow)))

  if (sc === tc && sr === tr) return [{ col: targetCol, row: targetRow }]

  const queue = [[sc, sr]]
  const cameFrom = new Map([[`${sc},${sr}`, null]])
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ]

  let found = false
  let head = 0
  while (head < queue.length && head < 280) {
    const [cx, cy] = queue[head++]
    if (cx === tc && cy === tr) {
      found = true
      break
    }
    for (const [dx, dy] of dirs) {
      const nx = cx + dx
      const ny = cy + dy
      const key = `${nx},${ny}`
      if (cameFrom.has(key)) continue
      if (nx === tc && ny === tr) {
        cameFrom.set(key, [cx, cy])
        queue.push([nx, ny])
        found = true
        break
      }
      if (!isWalkable(nx, ny)) continue
      cameFrom.set(key, [cx, cy])
      queue.push([nx, ny])
    }
    if (found) break
  }

  if (!found) {
    return [{ col: targetCol, row: targetRow }]
  }

  const path = []
  let cur = [tc, tr]
  while (cur) {
    path.push({ col: cur[0], row: cur[1] })
    cur = cameFrom.get(`${cur[0]},${cur[1]}`)
  }
  path.reverse()
  if (path.length > 0) {
    path[path.length - 1] = { col: targetCol, row: targetRow }
  }
  return path.slice(1)
}


/** 名字和活动偏好由引擎决定，同品种用短编号区分。 */
const traits = {
  codex: ['阿橘', '沉稳', 'SERVER', '检查一下机柜灯'],
  claude: ['拿铁', '文静', 'LOUNGE', '暖炉边读两页书'],
  gemini: ['星星', '活泼', 'PANTRY', '鱼干还有吗？'],
  antigravity: ['雪球', '调皮', 'DEV', '窗边好像有流星'],
  grok: ['墨墨', '好奇', 'SERVER', '风扇转得好快'],
  cursor: ['花卷', '黏人', 'LOUNGE', '一起晒太阳呀'],
  other: ['云朵', '悠闲', 'LOUNGE', '伸个懒腰']
}

export function personality(cat) {
  return traits[cat.agentKind] || traits.other
}

export function nickname(cat) {
  // 主管沿用机器人本名，不随值班会话或模型变化改名。
  if (cat.directoryLinked) return 'AGY ' + cat.id.slice(-4).toUpperCase()
  if (cat.botName && cat.id === cat.leaderId) return cat.botName
  return personality(cat)[0] + ' ' + (cat.id.startsWith('demo:') ? '0' + cat.id.slice(5) : cat.id.slice(-4).toUpperCase())
}

/** 各层使用相同建筑，三类座位独立分配，只对当前层做逐帧仿真。 */
export function splitFloors(agents) {
  const floors = [[]]
  const counts = { working: 0, attention: 0, done: 0 }
  const seats = { working: WORK_DESKS.length, attention: MEETING_SPOTS.length, done: IDLE_SPOTS.length }
  for (const a of agents) {
    const group = a.state === 'working' || a.state === 'done' ? a.state : 'attention'
    const level = Math.floor(counts[group]++ / seats[group])
    floors[level] ??= []
    floors[level].push(a)
  }
  return floors
}

/** 低频生活事件只发生在空闲猫之间，任务来临时立刻让路。 */
export function roam(cat, cats, now, say) {
  const idle = [...cats.values()].filter(c => c !== cat && c.state === 'done')
  const occupied = new Set(idle.map(c => c.idleSpotIndex))
  const candidates = IDLE_SPOTS.map((_, i) => i).filter(i => i !== cat.idleSpotIndex && !occupied.has(i))
  const [, , zone, line] = personality(cat)
  const nearby = idle.find(c => !c.path.length && Math.hypot(cat.col - c.col, cat.row - c.row) < 3.4)
  cat.nextRoamAt = now + 12000 + Math.random() * 14000
  if (nearby && nearby.bubbleUntil < now && cat.bubbleUntil < now &&
    cat.activity !== 'wave' && nearby.activity !== 'wave' && Math.random() < 0.45) {
    cat.facing = cat.col - cat.row < nearby.col - nearby.row ? 1 : -1
    nearby.facing = -cat.facing
    cat.activity = nearby.activity = 'wave'
    nearby.nextRoamAt = now + 6000
    say(cat.id, '击个爪！', 'calm', 2200)
    say(nearby.id, '好耶', 'celebrate', 1800, true)
    return
  }
  const favorite = candidates.filter(i => IDLE_SPOTS[i].zone === zone)
  const choices = favorite.length && Math.random() < 0.65 ? favorite : candidates
  if (!choices.length || Math.random() < 0.2) {
    cat.activity = 'stretch'
    say(cat.id, '伸个懒腰～', 'calm', 2000)
    return
  }
  const index = choices[Math.floor(Math.random() * choices.length)]
  const spot = IDLE_SPOTS[index]
  cat.idleSpotIndex = index
  cat.path = findPath(cat.col, cat.row, ...spot.pos)
  cat.activity = spot.act
  if (Math.random() < 0.45) say(cat.id, spot.zone === zone ? line : spot.label, 'calm', 2600)
}
