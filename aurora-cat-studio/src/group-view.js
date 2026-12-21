/** 只投影名单，不复制工作室实体。每只执行猫最多落入一个分组。 */
export function groupSections(teams, rooms) {
  const joined = new Set(rooms.flatMap(room => room.leaderIds))
  const sections = rooms.map(room => {
    const rows = teams.filter(row => room.leaderIds.includes(row.lead.id)).map(({ lead, members }) =>
      ({ lead, members: members.filter(cat => cat.sourceGroupId === room.id) }))
    return { id: room.id, name: room.name, rows,
      missing: room.unavailable + room.leaderIds.length - rows.length }
  })
  const free = teams.filter(row => !joined.has(row.lead.id))
  if (free.length) sections.push({ id: 'free', name: '未加入群组', rows: free })
  // 目录关联及非群聊派发不能按主管所在群平摊，更不能重复展示。
  const unknown = teams.filter(row => joined.has(row.lead.id)).flatMap(({ lead, members }) => {
    const extra = members.filter(cat => !rooms.some(room =>
      room.id === cat.sourceGroupId && room.leaderIds.includes(lead.id)))
    return extra.length ? [{ lead, members: extra }] : []
  })
  if (unknown.length) sections.push({ id: 'unknown', name: '未确认来源群', rows: unknown })
  return sections
}
