/** 雪地观星台。只在用户切到天台时绘制，与室内共用同一画布和猫咪。 */
export function drawTerrace(ctx, p, point, night, clock) {
  const snow = night ? '#94b8d6' : '#eefaff'
  const edge = night ? '#59789e' : '#accce7'
  p.shadow(8, 7, 365, 168, 0.36)
  p.box(0, 0, 16, 14, 19, snow, edge, '#6084a6', -19)
  p.box(0, 0, 0.28, 14, 12, '#fff', edge, '#7395b2')
  p.box(0, 0, 16, 0.28, 12, '#fff', edge, '#7395b2')
  // 远端围栏、雪松和低矮的灯串。
  for (let i = 0; i <= 15; i++) {
    const pos = point(i, 0.15)
    ctx.fillStyle = i % 2 ? '#ffc67d' : '#ffeda6'
    ctx.beginPath()
    ctx.arc(pos.x, pos.y - 14, 2.2 + Math.sin(i + clock) * 0.4, 0, Math.PI * 2)
    ctx.fill()
  }
  for (const [c, r] of [[1, 2], [2.3, 1], [1, 7], [1, 12], [14, 1.6], [15, 6]]) {
    p.shadow(c, r, 28, 12)
    p.box(c - 0.15, r - 0.15, 0.3, 0.3, 14, '#836156', '#725347', '#503b33')
    const { x, y } = point(c, r)
    for (let i = 0; i < 3; i++) {
      const size = 24 - i * 5
      const base = y - 10 - i * 16
      for (const offset of [0, 5]) {
        ctx.fillStyle = offset ? '#d9f1fc' : '#285766'
        ctx.beginPath()
        ctx.moveTo(x - size + offset, base - offset)
        ctx.lineTo(x, base - 36)
        ctx.lineTo(x + size - offset, base - offset)
        ctx.quadraticCurveTo(x, base + 12 - offset, x - size + offset, base - offset)
        ctx.fill()
      }
    }
  }
  // 观星木平台和三脚望远镜。
  for (let i = 0; i < 12; i++) p.diamond(5, 1 + i * 0.5, 6, 0.5, i % 2 ? '#a97961' : '#b6886d', '#835e54')
  const scope = point(9, 3)
  ctx.save()
  ctx.translate(scope.x, scope.y)
  ctx.strokeStyle = '#34475d'
  ctx.lineWidth = 4
  for (const dx of [-21, 0, 21]) {
    ctx.beginPath()
    ctx.moveTo(0, -36)
    ctx.lineTo(dx, dx ? 0 : 6)
    ctx.stroke()
  }
  ctx.translate(0, -40)
  ctx.rotate(-0.52)
  ctx.fillStyle = '#304462'
  ctx.fillRect(-26, -4, 45, 8)
  ctx.fillStyle = '#dce9ff'
  ctx.fillRect(-11, -9, 40, 18)
  ctx.fillStyle = '#263852'
  ctx.fillRect(23, -11, 6, 22)
  ctx.fillStyle = '#70dbf8'
  ctx.fillRect(29, -9, 3, 18)
  ctx.restore()
  // 雪人和散落在雪地上的足迹。
  const man = point(13, 10)
  p.shadow(13, 10, 30, 13)
  for (const [x, y, radius, fill] of [[0,-15,18,'#ddeeff'], [0,-39,13,'#fff'], [-5,-40,2,'#243349'], [4,-40,2,'#243349'], [-2,-36,3,'#ff9636']]) {
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.arc(man.x + x, man.y + y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.fillStyle = '#cd5643'
  ctx.fillRect(man.x - 13, man.y - 30, 26, 5)
  ctx.fillRect(man.x + 6, man.y - 30, 5, 17)
  for (let i = 0; i < 15; i++) {
    const foot = point(4 + 0.53 * i, 9 + Math.sin(i * 0.45))
    ctx.fillStyle = '#58779959'
    ctx.beginPath()
    ctx.ellipse(foot.x, foot.y + i % 2 * 5, 3, 2, 0.4, 0, Math.PI * 2)
    ctx.fill()
  }
  p.roomTag(4.6, -1.5, '雪顶观星台', '#ffad62', night)
}
