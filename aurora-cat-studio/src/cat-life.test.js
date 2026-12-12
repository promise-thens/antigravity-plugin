/** 验证多猫分层和身份逻辑，无需浏览器与真实工作区。 */
import { assert, test } from 'orca/testing'
import { splitFloors, nickname, roam, WORK_DESKS, IDLE_SPOTS, MEETING_SPOTS } from './cat-life.js'

test('高负载时按座位类型分层，任意一层均不重用席位', () => {
  const agents = Array.from({ length: 80 }, (_, i) => ({
    id: 'agent-' + i, state: ['working', 'waiting', 'blocked', 'done'][i % 4]
  }))
  const floors = splitFloors(agents)
  assert.equal(floors.length, 10)
  assert.equal(new Set(floors.flat().map(a => a.id)).size, agents.length)
  for (const floor of floors) {
    assert.ok(floor.filter(a => a.state === 'working').length <= WORK_DESKS.length)
    assert.ok(floor.filter(a => a.state === 'done').length <= IDLE_SPOTS.length)
    assert.ok(floor.filter(a => ['waiting', 'blocked'].includes(a.state)).length <= MEETING_SPOTS.length)
  }
  assert.deepEqual(splitFloors([]), [[]])
})

test('状态变化保留昵称，休息中的猫不会拉走工作中的同伴', () => {
  const cat = { id: '1234aaef', state: 'done', agentKind: 'codex', col: 2, row: 10, path: [], bubbleUntil: 0 }
  const busy = { ...cat, id: '1234abef', state: 'working', activity: 'typing' }
  assert.equal(nickname(cat), nickname({ ...cat, state: 'working' }))
  assert.ok(nickname(cat) !== nickname(busy))
  const spoken = []
  roam(cat, new Map([[cat.id, cat], [busy.id, busy]]), 2000, id => spoken.push(id))
  assert.equal(busy.activity, 'typing')
  assert.equal(spoken.includes(busy.id), false)
})
