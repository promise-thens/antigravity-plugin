/**
 * 极光雪顶露营 + 露天温泉天台渲染模块
 * 包含四分区精装场景（极光露营地、雪顶观星台、雪地露天汤池、热可可暖饮站）与中庭雪橇小广场，
 * 并输出天台专属休息点、可通行判定与 2.5D 深度排序物件列表，使猫咪与景物自然前后遮挡。
 */

/** 天台猫咪专属落脚点（避开帐篷、篝火、雪橇、望远镜、汤池与吧台，前两位落在篝火毛绒睡垫上） */
export const TERRACE_SPOTS = [
  { pos: [2.1, 9.4], act: 'napping' },
  { pos: [2.6, 11.4], act: 'napping' },
  { pos: [4.6, 5.2], act: 'lounge' },
  { pos: [13.2, 9.3], act: 'coffee' },
  { pos: [8.0, 5.0], act: 'lounge' },
  { pos: [10.6, 4.9], act: 'lounge' },
  { pos: [11.8, 10.4], act: 'lounge' },
  { pos: [4.0, 7.6], act: 'lounge' },
  { pos: [5.6, 7.6], act: 'coffee' }
]

/** 判断天台某格点是否适合猫咪追逐逗猫棒（避开帐篷、火坑、雪橇、望远镜、汤池、吧台与雪人） */
export function isTerraceWalkable(col, row) {
  if (col < 1.4 || col > 14.8 || row < 1.4 || row > 13.0) return false
  if (col >= 0.8 && col <= 3.6 && row >= 4.7 && row <= 7.5) return false
  if (Math.hypot(col - 4.5, row - 11.3) < 1.15) return false
  if (Math.hypot(col - 4.3, row - 3.3) < 1.1) return false
  if (Math.hypot(col - 7.5, row - 2.9) < 1.2 || Math.hypot(col - 10.3, row - 2.8) < 1.25) return false
  if (col >= 6.4 && col <= 11.3 && row >= 8.5 && row <= 12.6) return false
  if (col >= 13.2 && col <= 15.4 && row >= 6.0 && row <= 8.5) return false
  if (Math.hypot(col - 13.4, row - 11.6) < 1.35) return false
  return true
}

/** 局部柔光晕，节能档自动跳过以节省开销 */
function glow(ctx, x, y, radius, color, eco) {
  if (eco) return
  const g = ctx.createRadialGradient(x, y, 0, x, y, radius)
  g.addColorStop(0, color)
  g.addColorStop(1, 'transparent')
  ctx.fillStyle = g
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
}

/** 绘制柔和羽化的雪坡光影，避免生硬椭圆贴片感 */
function softSnowDrift(ctx, x, y, rx, ry, color) {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(rx, ry)
  const g = ctx.createRadialGradient(0, 0, 0.1, 0, 0, 1)
  g.addColorStop(0, color)
  g.addColorStop(1, 'transparent')
  ctx.fillStyle = g
  ctx.fillRect(-1, -1, 2, 2)
  ctx.restore()
}

/** 绘制圆润自然的温泉雪见堆石（替代生硬方块），上方覆盖蓬松积雪 */
function drawNaturalRock(ctx, point, c, r, rx, ry, night) {
  const { x, y } = point(c, r)
  // 石块底影
  ctx.fillStyle = 'rgba(14, 24, 40, 0.28)'
  ctx.beginPath()
  ctx.ellipse(x, y + 1, rx * 1.08, ry * 0.52, 0, 0, Math.PI * 2)
  ctx.fill()
  // 立体渐变深灰岩体
  const g = ctx.createRadialGradient(x - rx * 0.25, y - ry * 0.7, 2, x, y - ry * 0.35, rx * 1.15)
  g.addColorStop(0, night ? '#7389a3' : '#9eb2c7')
  g.addColorStop(0.65, night ? '#4c5f78' : '#7a90a8')
  g.addColorStop(1, night ? '#314157' : '#5c728a')
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.ellipse(x, y - ry * 0.38, rx, ry * 0.68, 0, 0, Math.PI * 2)
  ctx.fill()
  // 岩顶自然贴合的积雪盖
  ctx.fillStyle = night ? '#d5eaf8' : '#ffffff'
  ctx.beginPath()
  ctx.ellipse(x - rx * 0.06, y - ry * 0.72, rx * 0.72, ry * 0.34, -0.08, 0, Math.PI * 2)
  ctx.fill()
}

/** 绘制天台地面底层：建筑屋顶地基、柔光积雪、后围栏与暖光灯串、青石小径、露营地毯、观星甲板、温泉水面 */
export function drawTerraceBase(ctx, p, point, night, clock, eco = false) {
  // 1. 屋顶悬空底影与双层建筑露台地基（深色檐口呼应室内楼体 + 顶部厚积雪层）
  p.shadow(8, 7, 376, 174, night ? 0.42 : 0.28)
  p.box(
    0, 0, 16, 14, 15,
    night ? '#304057' : '#8fa9c4',
    night ? '#243247' : '#7994b0',
    night ? '#192436' : '#65809c',
    -19
  )
  p.box(
    0, 0, 16, 14, 4,
    night ? '#7a9dc0' : '#e8f6fe',
    night ? '#597c9f' : '#bedbf0',
    night ? '#47688a' : '#9fc2dc',
    -4
  )

  // 雪地表面柔光渐变（避免平板大面积单色，与室内光影质感统一）
  const topPt = point(0, 0)
  const botPt = point(16, 14)
  const snowGrad = ctx.createLinearGradient(topPt.x, topPt.y, botPt.x, botPt.y)
  if (night) {
    snowGrad.addColorStop(0, '#688ab0')
    snowGrad.addColorStop(0.5, '#82a7cb')
    snowGrad.addColorStop(1, '#6e91b5')
  } else {
    snowGrad.addColorStop(0, '#f6fcff')
    snowGrad.addColorStop(0.5, '#eaf6fd')
    snowGrad.addColorStop(1, '#d8edf8')
  }
  p.diamond(0, 0, 16, 14, snowGrad)

  // 柔和羽化的雪坡明暗层次（无生硬边界）
  const drifts = [
    [4.2, 3.6, 78, 34, night ? 'rgba(215,238,255,0.13)' : 'rgba(255,255,255,0.62)'],
    [13.4, 3.8, 62, 26, night ? 'rgba(215,238,255,0.11)' : 'rgba(255,255,255,0.55)'],
    [5.2, 12.6, 66, 26, night ? 'rgba(38,62,92,0.16)' : 'rgba(132,175,212,0.18)'],
    [12.4, 11.4, 70, 30, night ? 'rgba(215,238,255,0.12)' : 'rgba(255,255,255,0.58)']
  ]
  for (const [c, r, rx, ry, fill] of drifts) {
    const pos = point(c, r)
    softSnowDrift(ctx, pos.x, pos.y, rx, ry, fill)
  }

  // 2. 后侧两面石砌矮护墙 + 积雪压顶 + 原木灯柱与下垂暖黄串灯
  const wallTop = night ? '#596d87' : '#b7cadc'
  const wallLeft = night ? '#3c4f69' : '#9ab2c7'
  const wallRight = night ? '#2c3d54' : '#809ab3'
  const capTop = night ? '#d7ebf8' : '#ffffff'
  const capLeft = night ? '#9cbcd6' : '#d8ecf8'
  const capRight = night ? '#7fa2bf' : '#bad7ec'
  p.box(0, 0, 0.34, 14, 9, wallTop, wallLeft, wallRight)
  p.box(0, 0, 0.36, 14, 2.5, capTop, capLeft, capRight, 9)
  p.box(0, 0, 16, 0.34, 9, wallTop, wallLeft, wallRight)
  p.box(0, 0, 16, 0.36, 2.5, capTop, capLeft, capRight, 9)

  // 后墙木质串灯立柱
  const leftPosts = [0.25, 4.5, 8.8, 13.3]
  const rightPosts = [0.25, 4.1, 8.0, 11.9, 15.6]
  for (const r of leftPosts) {
    p.box(0.06, r, 0.18, 0.18, 18, '#8d664f', '#6b4b38', '#4f3728', 11)
  }
  for (const c of rightPosts.slice(1)) {
    p.box(c, 0.06, 0.18, 0.18, 18, '#8d664f', '#6b4b38', '#4f3728', 11)
  }

  // 在相邻木柱之间拉出自然下垂的暖黄串灯线与闪烁灯泡
  const drawStringSpan = (a, b, seed) => {
    const midX = (a.x + b.x) / 2
    const midY = (a.y + b.y) / 2 + 7
    ctx.strokeStyle = night ? 'rgba(30, 44, 64, 0.85)' : 'rgba(84, 72, 64, 0.65)'
    ctx.lineWidth = 1.1
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.quadraticCurveTo(midX, midY, b.x, b.y)
    ctx.stroke()

    const bulbs = 4
    for (let i = 1; i <= bulbs; i++) {
      const t = i / (bulbs + 1)
      const inv = 1 - t
      const bx = inv * inv * a.x + 2 * inv * t * midX + t * t * b.x
      const by = inv * inv * a.y + 2 * inv * t * midY + t * t * b.y
      const pulse = 0.78 + Math.sin(clock * 2.6 + seed * 3 + i * 1.4) * 0.22
      if (night) glow(ctx, bx, by, 10 * pulse, 'rgba(255, 206, 120, 0.36)', eco)
      ctx.fillStyle = i % 2 ? '#ffd27d' : '#fff0b8'
      ctx.beginPath()
      ctx.arc(bx, by + 1.5, 2.0 + pulse * 0.4, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  for (let i = 0; i < leftPosts.length - 1; i++) {
    const a = point(0.15, leftPosts[i] + 0.09)
    const b = point(0.15, leftPosts[i + 1] + 0.09)
    drawStringSpan({ x: a.x, y: a.y - 27 }, { x: b.x, y: b.y - 27 }, i)
  }
  for (let i = 0; i < rightPosts.length - 1; i++) {
    const a = point(rightPosts[i] + 0.09, 0.15)
    const b = point(rightPosts[i + 1] + 0.09, 0.15)
    drawStringSpan({ x: a.x, y: a.y - 27 }, { x: b.x, y: b.y - 27 }, i + 5)
  }

  // 3. 串联四大功能区的青石板踏步小径（避开温泉岩石与篝火坑）
  const stones = [
    [5.1, 8.2], [5.8, 7.6], [6.6, 7.2],
    [5.5, 9.2], [11.4, 7.2], [12.1, 7.8], [12.7, 8.5]
  ]
  for (const [c, r] of stones) {
    p.box(
      c, r, 0.62, 0.5, 1.1,
      night ? '#6f859e' : '#b2c4d4',
      night ? '#4e637a' : '#8ea4b8',
      night ? '#3d5166' : '#798fa3'
    )
  }

  // 4. 露营区底层：暖色编织毛绒露营大地毯 + 两张蓬松猫猫睡垫 + 篝火暖光晕
  const rug = point(2.55, 10.45)
  ctx.save()
  ctx.translate(rug.x, rug.y)
  ctx.scale(1, 0.52)
  ctx.beginPath()
  ctx.arc(0, 0, 62, 0, Math.PI * 2)
  ctx.fillStyle = night ? '#6e494d' : '#d5937e'
  ctx.fill()
  ctx.strokeStyle = night ? '#b3836b' : '#e9c3a7'
  ctx.lineWidth = 3
  ctx.stroke()
  // 地毯同心针脚纹理（呼应室内壁炉地毯工艺）
  ctx.lineWidth = 1.6
  ctx.strokeStyle = night ? '#9c6e5e' : '#c07c67'
  ctx.beginPath()
  ctx.arc(0, 0, 54, 0, Math.PI * 2)
  ctx.moveTo(44, 0)
  ctx.arc(0, 0, 44, 0, Math.PI * 2)
  ctx.setLineDash([3, 3])
  ctx.stroke()
  ctx.restore()

  // 两张对应 TERRACE_SPOTS[0..1] 的毛绒猫睡垫，让主管猫舒舒服服睡在软垫上
  const cushions = [
    [2.1, 9.4, night ? '#d9b18c' : '#f2d3b1', night ? '#a87d5c' : '#cfa680'],
    [2.6, 11.4, night ? '#c9887e' : '#ebaca0', night ? '#985f5a' : '#c48378']
  ]
  for (const [c, r, fill, rim] of cushions) {
    const pos = point(c, r)
    p.shadow(c, r, 21, 10, 0.25)
    ctx.save()
    ctx.translate(pos.x, pos.y)
    ctx.scale(1, 0.54)
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.arc(0, 0, 18, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = rim
    ctx.lineWidth = 2.4
    ctx.stroke()
    ctx.strokeStyle = 'rgba(255,244,230,0.4)'
    ctx.lineWidth = 1.2
    ctx.setLineDash([2, 2])
    ctx.beginPath()
    ctx.arc(0, 0, 12, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  // 篝火投射到雪地与毛毯上的跳动暖光
  const firePt = point(4.5, 11.3)
  const firePulse = Math.sin(clock * 6.5) * 5
  ctx.save()
  ctx.translate(firePt.x, firePt.y)
  ctx.scale(1, 0.54)
  glow(ctx, 0, 0, 96 + firePulse, night ? 'rgba(255, 148, 68, 0.46)' : 'rgba(255, 180, 92, 0.26)', eco)
  ctx.restore()

  // 5. 雪顶观星台底层：抬高 3px 的雪松实木甲板 + 错缝木板纹理 + 入口踏步台阶
  p.shadow(9.05, 3.8, 130, 62, night ? 0.34 : 0.2)
  p.box(
    6.0, 1.0, 6.1, 5.5, 3,
    night ? '#9c6e54' : '#c89b79',
    night ? '#744f3c' : '#a37758',
    night ? '#593b2c' : '#855d42'
  )
  const deckSeam = night ? 'rgba(54, 34, 24, 0.45)' : 'rgba(122, 82, 54, 0.32)'
  for (let i = 0; i < 11; i++) {
    const r = 1.0 + i * 0.5
    const split = 6.0 + 2.0 + (i % 3) * 1.1
    const toneA = night ? (i % 2 ? '#a5765b' : '#b28265') : (i % 2 ? '#cfa17f' : '#dab08f')
    const toneB = night ? (i % 2 ? '#ad7d60' : '#9c6e54') : (i % 2 ? '#d7ac8a' : '#c79977')
    p.diamond(6.0, r, split - 6.0, 0.5, toneA, deckSeam, 3)
    p.diamond(split, r, 12.1 - split, 0.5, toneB, deckSeam, 3)
  }
  // 甲板后沿低矮雪松护栏（增加观星台建筑仪式感）
  for (const c of [6.15, 8.1, 10.05, 11.9]) {
    p.box(c, 1.02, 0.14, 0.14, 9, '#8b624b', '#694937', '#4e3528', 3)
  }
  p.box(6.1, 1.02, 5.95, 0.14, 1.8, '#b38365', '#875e46', '#664634', 11)

  // 甲板前缘木质小台阶
  p.box(
    6.7, 6.5, 1.7, 0.52, 1.8,
    night ? '#b28265' : '#d8ae8d',
    night ? '#7a5440' : '#a67a5a',
    night ? '#5d3e2e' : '#886045'
  )
  // 观星小桌台灯洒在甲板上的暖黄光晕
  const deckLamp = point(7.5, 2.9)
  glow(ctx, deckLamp.x, deckLamp.y - 6, 48, night ? 'rgba(255, 204, 118, 0.34)' : 'rgba(255, 224, 150, 0.2)', eco)

  // 6. 雪地露天汤池底层：石木围边 + 温暖碧蓝温泉池水 + 动态水波纹
  const bathCenter = point(8.9, 10.65)
  if (night) {
    ctx.save()
    ctx.translate(bathCenter.x, bathCenter.y)
    ctx.scale(1, 0.54)
    glow(ctx, 0, 0, 98, 'rgba(66, 212, 224, 0.3)', eco)
    ctx.restore()
  }
  p.shadow(8.9, 10.7, 102, 48, night ? 0.34 : 0.2)
  // 汤池外圈石木围框
  p.box(
    6.7, 8.8, 4.4, 3.7, 3.2,
    night ? '#7c8f9f' : '#b4c2cf',
    night ? '#56677a' : '#8d9eb0',
    night ? '#3f4f61' : '#738599'
  )
  // 汤池内圈湿润深色石槽
  p.diamond(7.02, 9.12, 3.76, 3.06, night ? '#264457' : '#527c91', null, 2.5)

  // 碧蓝温泉池水渐变
  const wA = point(7.1, 9.2)
  const wB = point(10.7, 12.1)
  const waterGrad = ctx.createLinearGradient(wA.x, wA.y, wB.x, wB.y)
  if (night) {
    waterGrad.addColorStop(0, '#5ee4ea')
    waterGrad.addColorStop(0.55, '#2ea4bc')
    waterGrad.addColorStop(1, '#1d6f89')
  } else {
    waterGrad.addColorStop(0, '#96f2f6')
    waterGrad.addColorStop(0.55, '#59cddc')
    waterGrad.addColorStop(1, '#379fb5')
  }
  p.diamond(7.1, 9.2, 3.6, 2.9, waterGrad, night ? 'rgba(182,248,255,0.35)' : 'rgba(255,255,255,0.5)', 2.7)

  // 池面竹筒落水扩散涟漪
  const splash = point(8.7, 9.55)
  ctx.save()
  ctx.translate(splash.x, splash.y - 2.7)
  ctx.scale(1, 0.52)
  for (let i = 0; i < 3; i++) {
    const phase = (clock * 0.55 + i / 3) % 1
    ctx.strokeStyle = `rgba(224, 252, 255, ${(1 - phase) * 0.58})`
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.arc(0, 0, 4 + phase * 22, 0, Math.PI * 2)
    ctx.stroke()
  }
  ctx.restore()

  // 汤池前侧两条随波微闪的水面反光丝带
  const glintA = point(8.2, 11.0)
  const glintB = point(9.7, 11.5)
  ctx.strokeStyle = night ? 'rgba(210, 252, 255, 0.34)' : 'rgba(255, 255, 255, 0.55)'
  ctx.lineWidth = 1.4
  ctx.beginPath()
  ctx.moveTo(glintA.x - 10 + Math.sin(clock * 1.8) * 3, glintA.y - 3)
  ctx.lineTo(glintA.x + 12 + Math.sin(clock * 1.8) * 3, glintA.y - 3)
  ctx.moveTo(glintB.x - 7 - Math.cos(clock * 1.5) * 2, glintB.y - 3)
  ctx.lineTo(glintB.x + 9 - Math.cos(clock * 1.5) * 2, glintB.y - 3)
  ctx.stroke()

  // 7. 雪地上顽皮的小猫脚印（从汤池边延伸到雪人乐园）
  for (let i = 0; i < 8; i++) {
    const foot = point(11.2 + 0.25 * i, 12.2 - Math.sin(i * 0.55) * 0.42)
    ctx.fillStyle = night ? 'rgba(42, 68, 96, 0.36)' : 'rgba(116, 154, 188, 0.34)'
    ctx.beginPath()
    ctx.ellipse(foot.x, foot.y + (i % 2) * 3.5, 2.5, 1.6, 0.3, 0, Math.PI * 2)
    ctx.fill()
  }
}

/** 收集所有需要与猫咪按 2.5D 深度排序渲染的天台立体景物 */
export function collectTerraceItems(ctx, point, night, clock, eco = false) {
  const items = []

  // 1. 错落排布的积雪松树（高低错落，环绕四周且不挡视线）
  const pines = [
    [1.1, 1.3, 1.06, true],
    [2.5, 1.0, 0.84, false],
    [4.2, 1.0, 0.96, false],
    [5.2, 1.3, 0.72, false],
    [1.0, 3.6, 0.82, false],
    [0.9, 12.8, 0.92, true],
    [14.0, 1.4, 1.05, true],
    [15.0, 3.8, 0.86, false]
  ]
  for (const [c, r, scale, fairy] of pines) {
    items.push({
      depth: c + r + 0.3,
      draw: (p) => {
        p.shadow(c, r, 26 * scale, 11 * scale, 0.28)
        p.box(c - 0.14, r - 0.14, 0.28, 0.28, 12 * scale, '#836156', '#6b4c41', '#4d372f')
        const { x, y } = point(c, r)
        for (let i = 0; i < 4; i++) {
          const w = (24 - i * 4.2) * scale
          const base = y - (9 + i * 12.5) * scale
          const tip = base - (25 - i * 2) * scale
          ctx.fillStyle = night ? '#1d4957' : '#296573'
          ctx.beginPath()
          ctx.moveTo(x - w, base)
          ctx.lineTo(x, tip)
          ctx.lineTo(x + w, base)
          ctx.quadraticCurveTo(x, base + 9 * scale, x - w, base)
          ctx.fill()
          ctx.fillStyle = night ? '#275d6d' : '#357b8a'
          ctx.beginPath()
          ctx.moveTo(x, tip)
          ctx.lineTo(x + w, base)
          ctx.quadraticCurveTo(x + w * 0.35, base + 6 * scale, x, base + 4 * scale)
          ctx.closePath()
          ctx.fill()
          ctx.fillStyle = night ? '#cde6f6' : '#f4fbff'
          ctx.beginPath()
          ctx.moveTo(x - w * 0.72, base - 5.5 * scale)
          ctx.lineTo(x, tip)
          ctx.lineTo(x + w * 0.72, base - 5.5 * scale)
          ctx.quadraticCurveTo(x + w * 0.32, base - 1 * scale, x, base - 4 * scale)
          ctx.quadraticCurveTo(x - w * 0.32, base - 1 * scale, x - w * 0.72, base - 5.5 * scale)
          ctx.fill()
        }
        if (night && fairy) {
          for (const [dx, dy, phase] of [[-8, -22, 0], [6, -30, 1.7], [-3, -42, 3.1]]) {
            const alpha = 0.55 + Math.sin(clock * 3 + phase + c) * 0.45
            ctx.fillStyle = `rgba(255, 224, 140, ${alpha})`
            ctx.beginPath()
            ctx.arc(x + dx * scale, y + dy * scale, 1.8, 0, Math.PI * 2)
            ctx.fill()
          }
        }
      }
    })
  }

  // 2. 中庭雪地小广场 · 暖光木路牌柱 + 冬日红色小雪橇（自然点缀帐篷与观星台之间的雪地）
  items.push({
    depth: 4.3 + 3.4,
    draw: (p) => {
      // 暖光指示路牌柱
      p.shadow(3.7, 3.0, 14, 6, 0.24)
      p.box(3.6, 2.9, 0.2, 0.2, 22, '#8b634b', '#6d4c39', '#523829')
      const post = point(3.7, 3.0)
      // 两个交叉木牌指示板
      ctx.fillStyle = '#c89b76'
      ctx.beginPath()
      ctx.moveTo(post.x - 1, post.y - 21)
      ctx.lineTo(post.x + 15, post.y - 16)
      ctx.lineTo(post.x + 12, post.y - 12)
      ctx.lineTo(post.x - 1, post.y - 16.5)
      ctx.closePath()
      ctx.fill()
      ctx.fillStyle = '#a87d5a'
      ctx.beginPath()
      ctx.moveTo(post.x + 1, post.y - 14.5)
      ctx.lineTo(post.x - 14, post.y - 10)
      ctx.lineTo(post.x - 11, post.y - 6.5)
      ctx.lineTo(post.x + 1, post.y - 10.5)
      ctx.closePath()
      ctx.fill()
      // 柱顶暖黄挂灯
      glow(ctx, post.x + 10, post.y - 22, 24, 'rgba(255, 208, 120, 0.46)', eco)
      ctx.strokeStyle = '#4e3b31'
      ctx.lineWidth = 1.4
      ctx.beginPath()
      ctx.moveTo(post.x, post.y - 22)
      ctx.lineTo(post.x + 10, post.y - 25)
      ctx.lineTo(post.x + 10, post.y - 21)
      ctx.stroke()
      ctx.fillStyle = '#ffe599'
      ctx.beginPath()
      ctx.arc(post.x + 10, post.y - 19.5, 2.8, 0, Math.PI * 2)
      ctx.fill()

      // 路牌旁停放的冬日复古红木小雪橇（满载小礼物盒/毛线球）
      p.shadow(4.65, 3.55, 24, 10, 0.24)
      const sA = point(4.15, 3.35)
      const sB = point(5.2, 3.72)
      ctx.strokeStyle = '#6f7e91'
      ctx.lineWidth = 2.2
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(sA.x - 5, sA.y + 2)
      ctx.lineTo(sB.x + 3, sB.y + 4)
      ctx.quadraticCurveTo(sB.x + 8, sB.y + 2, sB.x + 6, sB.y - 3)
      ctx.moveTo(sA.x + 4, sA.y - 3)
      ctx.lineTo(sB.x + 11, sB.y - 1)
      ctx.quadraticCurveTo(sB.x + 16, sB.y - 3, sB.x + 14, sB.y - 8)
      ctx.stroke()
      p.box(4.2, 3.25, 0.96, 0.56, 2.4, '#cf5b4e', '#a8443b', '#87352e', 3.5)
      // 雪橇上堆放的蓝金礼盒与软垫卷
      p.box(4.32, 3.34, 0.34, 0.34, 5.2, '#69b8cc', '#4b95ab', '#3a798c', 5.9)
      p.diamond(4.44, 3.34, 0.1, 0.34, '#ffe194', null, 11.2)
      p.box(4.74, 3.38, 0.28, 0.28, 3.6, '#f4c67a', '#d6a056', '#b3803e', 5.9)
    }
  })

  // 3. 极光露营地 · 雪顶尖顶暖灯帐篷（开口朝向篝火睡垫区，内部透出柔和暖光）
  items.push({
    depth: 2.2 + 6.5,
    draw: (p) => {
      const c0 = 1.1, c1 = 3.3, cMid = 2.2
      const r0 = 5.0, r1 = 7.2, z = 2, h = 40
      p.shadow(2.2, 6.2, 62, 28, 0.32)
      p.box(c0 - 0.08, r0 - 0.08, 2.36, 2.36, z, '#9e7257', '#75523e', '#583d2e')

      const br = point(c1, r0)
      const fl = point(c0, r1)
      const fr = point(c1, r1)
      const rp0 = point(cMid, r0)
      const rp1 = point(cMid, r1)

      // 帐篷门前柔和暖光溢散
      const spill = point(2.2, 7.6)
      ctx.save()
      ctx.translate(spill.x, spill.y)
      ctx.scale(1, 0.52)
      glow(ctx, 0, 0, 46, night ? 'rgba(255, 178, 92, 0.34)' : 'rgba(255, 206, 130, 0.2)', eco)
      ctx.restore()

      // 右前斜面帆布屋顶
      ctx.fillStyle = night ? '#8f7d78' : '#d6bea8'
      ctx.beginPath()
      ctx.moveTo(br.x, br.y - z)
      ctx.lineTo(fr.x, fr.y - z)
      ctx.lineTo(rp1.x, rp1.y - z - h)
      ctx.lineTo(rp0.x, rp0.y - z - h)
      ctx.closePath()
      ctx.fill()

      // 斜面顶部蓬松积雪
      const lerpPt = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
      const snowBack = lerpPt({ x: rp0.x, y: rp0.y - z - h }, { x: br.x, y: br.y - z }, 0.62)
      const snowFront = lerpPt({ x: rp1.x, y: rp1.y - z - h }, { x: fr.x, y: fr.y - z }, 0.62)
      ctx.fillStyle = night ? '#d5eaf8' : '#ffffff'
      ctx.beginPath()
      ctx.moveTo(rp0.x, rp0.y - z - h)
      ctx.lineTo(rp1.x, rp1.y - z - h)
      ctx.lineTo(snowFront.x, snowFront.y)
      ctx.quadraticCurveTo(
        (snowFront.x + snowBack.x) / 2 + 4,
        (snowFront.y + snowBack.y) / 2 + 3,
        snowBack.x,
        snowBack.y
      )
      ctx.closePath()
      ctx.fill()

      // 帐篷正面三角山墙
      ctx.fillStyle = night ? '#b59d8e' : '#efe0cf'
      ctx.beginPath()
      ctx.moveTo(fl.x, fl.y - z)
      ctx.lineTo(fr.x, fr.y - z)
      ctx.lineTo(rp1.x, rp1.y - z - h)
      ctx.closePath()
      ctx.fill()

      // 敞开的暖光三角形门洞与条纹毛毯
      const dl = lerpPt({ x: fl.x, y: fl.y - z }, { x: fr.x, y: fr.y - z }, 0.22)
      const dr = lerpPt({ x: fl.x, y: fl.y - z }, { x: fr.x, y: fr.y - z }, 0.78)
      const dTop = lerpPt({ x: (fl.x + fr.x) / 2, y: (fl.y + fr.y) / 2 - z }, { x: rp1.x, y: rp1.y - z - h }, 0.78)
      const inGrad = ctx.createLinearGradient(dTop.x, dTop.y, (dl.x + dr.x) / 2, (dl.y + dr.y) / 2)
      inGrad.addColorStop(0, night ? '#824633' : '#b87654')
      inGrad.addColorStop(0.65, '#f4a259')
      inGrad.addColorStop(1, '#ffdc96')
      ctx.fillStyle = inGrad
      ctx.beginPath()
      ctx.moveTo(dl.x, dl.y)
      ctx.lineTo(dr.x, dr.y)
      ctx.lineTo(dTop.x, dTop.y)
      ctx.closePath()
      ctx.fill()

      ctx.strokeStyle = '#c85a48'
      ctx.lineWidth = 2.5
      ctx.beginPath()
      ctx.moveTo(dl.x + 5, dl.y - 2)
      ctx.lineTo(dr.x - 5, dr.y - 2)
      ctx.stroke()

      ctx.strokeStyle = night ? '#735a54' : '#b28e76'
      ctx.lineWidth = 2.4
      ctx.beginPath()
      ctx.moveTo(dTop.x, dTop.y)
      ctx.quadraticCurveTo(dl.x + 5, (dTop.y + dl.y) / 2 + 2, dl.x - 2, dl.y)
      ctx.moveTo(dTop.x, dTop.y)
      ctx.quadraticCurveTo(dr.x - 5, (dTop.y + dr.y) / 2 + 2, dr.x + 2, dr.y)
      ctx.stroke()

      // 交叉原木支架与门檐暖灯
      ctx.strokeStyle = '#6f4c3a'
      ctx.lineWidth = 2.2
      ctx.beginPath()
      ctx.moveTo(rp1.x - 5, rp1.y - z - h - 6)
      ctx.lineTo(rp1.x + 4, rp1.y - z - h + 4)
      ctx.moveTo(rp1.x + 5, rp1.y - z - h - 6)
      ctx.lineTo(rp1.x - 4, rp1.y - z - h + 4)
      ctx.stroke()

      glow(ctx, dTop.x, dTop.y + 7, 16, 'rgba(255, 212, 128, 0.55)', eco)
      ctx.fillStyle = '#fff0b3'
      ctx.beginPath()
      ctx.arc(dTop.x, dTop.y + 6, 2.7, 0, Math.PI * 2)
      ctx.fill()
    }
  })

  // 4. 露营区 · 树桩边桌（暖光小马灯 + 搪瓷杯）
  items.push({
    depth: 1.5 + 8.1,
    draw: (p) => {
      p.shadow(1.5, 8.0, 15, 7, 0.26)
      p.box(1.26, 7.78, 0.52, 0.52, 8.5, '#d5b08e', '#825d48', '#634434')
      const lamp = point(1.48, 7.98)
      glow(ctx, lamp.x, lamp.y - 13, 22, 'rgba(255, 198, 108, 0.44)', eco)
      p.box(1.36, 7.88, 0.22, 0.22, 6, '#3b4a5e', '#ffcf78', '#e5a84e', 8.5)
      p.box(1.34, 7.86, 0.26, 0.26, 1.5, '#2b3748', '#222d3d', '#1b2432', 14.5)
      p.box(1.58, 8.08, 0.16, 0.16, 3.2, '#ffffff', '#d85b4c', '#b44538', 8.5)
    }
  })

  // 5. 露营区 · 积雪柴火垛
  items.push({
    depth: 1.1 + 10.8,
    draw: (p) => {
      p.shadow(1.1, 10.65, 18, 9, 0.25)
      p.box(0.82, 10.3, 0.58, 0.85, 8, '#966b52', '#704d3a', '#573a2b')
      const base = point(1.12, 11.15)
      for (const [dx, dy] of [[-5, -2.5], [0, -2.5], [5, -2.5], [-2.5, -6.2], [2.5, -6.2]]) {
        ctx.fillStyle = '#d9b594'
        ctx.beginPath()
        ctx.arc(base.x + dx, base.y + dy, 2.2, 0, Math.PI * 2)
        ctx.fill()
      }
      const top = point(1.1, 10.7)
      ctx.fillStyle = night ? '#d8edf9' : '#ffffff'
      ctx.beginPath()
      ctx.ellipse(top.x, top.y - 8.5, 13, 6, 0, 0, Math.PI * 2)
      ctx.fill()
    }
  })

  // 6. 露营区 · 原木长凳与格子毛毯（放在篝火后侧，留出正前方开阔火光视野）
  items.push({
    depth: 4.7 + 9.4,
    draw: (p) => {
      p.shadow(4.65, 9.35, 30, 12, 0.26)
      p.box(4.1, 9.18, 0.22, 0.28, 6.5, '#7e5842', '#5f4130', '#483024')
      p.box(5.05, 9.18, 0.22, 0.28, 6.5, '#7e5842', '#5f4130', '#483024')
      p.box(3.98, 9.08, 1.42, 0.48, 2.8, '#c29370', '#966b4e', '#75513a', 6.5)
      p.box(4.85, 9.07, 0.42, 0.51, 3.6, '#d9715c', '#b55243', '#8f3e34', 6.4)
      p.diamond(4.93, 9.12, 0.26, 0.41, '#f4d3a1', null, 10.1)
    }
  })

  // 7. 露营区 · 露天石头篝火坑（跳动多层次火苗 + 飘升火星，位于前中位置毫无遮挡）
  items.push({
    depth: 4.5 + 11.45,
    draw: () => {
      const center = point(4.5, 11.3)
      // 一圈天然石头围成的火塘
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2 + 0.2
        const sx = center.x + Math.cos(a) * 18.5
        const sy = center.y + Math.sin(a) * 9.8
        ctx.fillStyle = i % 2 ? (night ? '#5a6d85' : '#8598ad') : (night ? '#46586e' : '#708399')
        ctx.beginPath()
        ctx.ellipse(sx, sy, 5.4, 3.5, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = night ? '#b4cde0' : '#f2f9ff'
        ctx.beginPath()
        ctx.ellipse(sx - 0.6, sy - 1.5, 2.8, 1.3, 0, 0, Math.PI * 2)
        ctx.fill()
      }
      // 炭火底座与交叉木柴
      ctx.fillStyle = '#3b2429'
      ctx.beginPath()
      ctx.ellipse(center.x, center.y, 13.5, 7, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#6f4331'
      ctx.lineWidth = 3.2
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(center.x - 10, center.y + 1)
      ctx.lineTo(center.x + 10, center.y - 3)
      ctx.moveTo(center.x - 9, center.y - 3)
      ctx.lineTo(center.x + 9, center.y + 2)
      ctx.stroke()

      // 火焰暖光晕与多层次动态火焰
      const sway = Math.sin(clock * 9.2) * 2.4
      const tall = Math.cos(clock * 7.4) * 2.2
      glow(ctx, center.x, center.y - 13, 38 + tall, 'rgba(255, 146, 64, 0.48)', eco)

      const fireGrad = ctx.createLinearGradient(center.x, center.y - 28, center.x, center.y)
      fireGrad.addColorStop(0, '#ff5f40')
      fireGrad.addColorStop(0.55, '#ff9d3b')
      fireGrad.addColorStop(1, '#ffe694')
      ctx.fillStyle = fireGrad
      ctx.beginPath()
      ctx.moveTo(center.x - 9.5, center.y - 1)
      ctx.quadraticCurveTo(center.x - 11.5, center.y - 14, center.x - 1 + sway * 0.6, center.y - 27 - tall)
      ctx.quadraticCurveTo(center.x + 3, center.y - 17, center.x + 6.5 - sway * 0.4, center.y - 20 + tall * 0.5)
      ctx.quadraticCurveTo(center.x + 11.5, center.y - 9, center.x + 8.5, center.y - 1)
      ctx.quadraticCurveTo(center.x, center.y + 3, center.x - 9.5, center.y - 1)
      ctx.fill()

      ctx.fillStyle = '#fff3be'
      ctx.beginPath()
      ctx.moveTo(center.x - 4.8, center.y - 1)
      ctx.quadraticCurveTo(center.x - 3, center.y - 11, center.x + sway * 0.35, center.y - 15 - tall * 0.5)
      ctx.quadraticCurveTo(center.x + 5, center.y - 8, center.x + 4.8, center.y - 1)
      ctx.closePath()
      ctx.fill()

      if (!eco) {
        for (let i = 0; i < 4; i++) {
          const life = (clock * 0.65 + i * 0.25) % 1
          const ex = center.x + Math.sin(clock * 3.4 + i * 2.1) * 9 * life
          const ey = center.y - 10 - life * 34
          ctx.fillStyle = `rgba(255, 214, 120, ${(1 - life) * 0.85})`
          ctx.beginPath()
          ctx.arc(ex, ey, 1.3 * (1 - life * 0.4), 0, Math.PI * 2)
          ctx.fill()
        }
      }
    }
  })

  // 8. 雪顶观星台 · 露营折叠椅、观星星图桌与台灯、望远镜、配件箱及甲板地灯
  const drawDeckChair = (c, r, seatColor) => ({
    depth: c + r + 0.4,
    draw: (p) => {
      p.shadow(c + 0.28, r + 0.28, 14, 6, 0.22)
      p.box(c + 0.08, r + 0.08, 0.42, 0.38, 6, '#795642', '#5b3f30', '#442e23', 3)
      p.box(c + 0.04, r + 0.04, 0.5, 0.46, 2, seatColor, '#53687e', '#3d4f63', 9)
      p.box(c + 0.04, r + 0.04, 0.5, 0.1, 7.5, seatColor, '#53687e', '#3d4f63', 11)
    }
  })
  items.push(drawDeckChair(6.5, 2.0, night ? '#5eaab5' : '#6dc2cc'))
  items.push(drawDeckChair(8.4, 2.1, night ? '#d99a6c' : '#e8ac7d'))

  // 观星圆桌 + 星图卷轴 + 暖光露营台灯 + 热可可杯
  items.push({
    depth: 7.5 + 3.0,
    draw: (p) => {
      p.shadow(7.55, 2.95, 24, 10, 0.24)
      p.box(7.38, 2.78, 0.34, 0.34, 9.5, '#7c5742', '#5e4030', '#462f23', 3)
      p.box(7.05, 2.48, 1.0, 0.92, 2.4, '#c79874', '#9a6e51', '#78543d', 12.5)
      p.diamond(7.16, 2.62, 0.56, 0.46, '#233b5c', '#e6c57a', 15.1)
      const chart = point(7.44, 2.85)
      ctx.fillStyle = '#ffe596'
      for (const [dx, dy] of [[-5, -16], [0, -18], [5, -14], [1, -13]]) {
        ctx.fillRect(chart.x + dx, chart.y + dy, 1.6, 1.6)
      }
      const lamp = point(7.82, 2.78)
      glow(ctx, lamp.x, lamp.y - 20, 26, 'rgba(255, 210, 120, 0.5)', eco)
      p.box(7.72, 2.68, 0.22, 0.22, 6, '#5c4b3b', '#ffdc88', '#e6b253', 15)
      p.box(7.7, 2.66, 0.26, 0.26, 1.5, '#b88946', '#8d6631', '#6b4c23', 21)
      p.box(7.24, 3.14, 0.16, 0.16, 2.8, '#8a5239', '#ffffff', '#dbe4ee', 15)
    }
  })

  // 黄铜专业观星望远镜
  items.push({
    depth: 10.3 + 2.95,
    draw: (p) => {
      const scope = point(10.3, 2.8)
      p.shadow(10.3, 2.8, 24, 10, 0.24)
      ctx.save()
      ctx.translate(scope.x, scope.y - 3)
      ctx.strokeStyle = '#33455c'
      ctx.lineWidth = 3.2
      ctx.lineCap = 'round'
      for (const [dx, dy] of [[-17, 1], [0, 7], [17, 1]]) {
        ctx.beginPath()
        ctx.moveTo(0, -35)
        ctx.lineTo(dx, dy)
        ctx.stroke()
      }
      ctx.fillStyle = '#d4a353'
      ctx.beginPath()
      ctx.arc(0, -36, 4.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.translate(0, -39)
      ctx.rotate(-0.54)
      ctx.fillStyle = '#2d405b'
      ctx.fillRect(-25, -3.5, 44, 7)
      ctx.fillStyle = '#e8f1ff'
      ctx.fillRect(-10, -8.5, 38, 17)
      ctx.fillStyle = '#d4a353'
      ctx.fillRect(-2, -9, 3.5, 18)
      ctx.fillRect(14, -9, 3.5, 18)
      ctx.fillStyle = '#475f7d'
      ctx.fillRect(-2, -14, 18, 4)
      ctx.fillStyle = '#24354d'
      ctx.fillRect(24, -10.5, 6, 21)
      ctx.fillStyle = '#6fe2ff'
      ctx.fillRect(30, -8.5, 3.2, 17)
      const twinkle = 0.55 + Math.sin(clock * 3.8) * 0.45
      ctx.fillStyle = `rgba(255, 255, 255, ${twinkle})`
      ctx.beginPath()
      ctx.arc(31.5, -3, 2.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }
  })

  // 望远镜旁边的铜扣目镜木箱
  items.push({
    depth: 11.3 + 3.8,
    draw: (p) => {
      p.shadow(11.35, 3.7, 16, 7, 0.22)
      p.box(11.05, 3.45, 0.62, 0.46, 6.5, '#9d6d4f', '#7a523a', '#5d3d2b', 3)
      p.front(11.28, 3.91, 0.16, 6.2, 1.4, '#e3b868')
    }
  })

  // 观星甲板前侧两盏低矮木质地灯柱
  for (const [c, r] of [[6.12, 6.18], [11.78, 6.18]]) {
    items.push({
      depth: c + r + 0.3,
      draw: (p) => {
        p.box(c, r, 0.22, 0.22, 9.5, '#7c5843', '#5c3f2f', '#452e22', 3)
        p.box(c + 0.02, r + 0.02, 0.18, 0.18, 3.5, '#fff0b8', '#ffd47d', '#e8a84a', 12.5)
        const lp = point(c + 0.11, r + 0.11)
        glow(ctx, lp.x, lp.y - 16, 20, 'rgba(255, 208, 122, 0.42)', eco)
      }
    })
  }

  // 9. 雪地露天汤池 · 温泉毛巾木凳、圆润雪岩与涌泉竹筒、雪见石灯笼、漂浮柚子清酒托盘、动态白雾
  items.push({
    depth: 6.2 + 9.8,
    draw: (p) => {
      p.shadow(6.2, 9.75, 18, 8, 0.24)
      p.box(5.92, 9.38, 0.48, 0.88, 6.5, '#c29472', '#946a4e', '#73503a')
      p.box(6.0, 9.48, 0.32, 0.36, 2.2, '#f5efe6', '#d6cdc0', '#b8aea0', 6.5)
      p.box(6.02, 9.5, 0.28, 0.32, 1.8, '#7cc6c2', '#5ba29e', '#46827f', 8.7)
      p.box(6.0, 9.92, 0.28, 0.26, 3.8, '#d9b084', '#b6895e', '#926b46', 6.5)
    }
  })

  // 汤池后沿自然圆润叠石 + 涌泉竹筒与流动温泉水柱
  items.push({
    depth: 8.8 + 8.95,
    draw: () => {
      drawNaturalRock(ctx, point, 7.2, 8.95, 16, 13, night)
      drawNaturalRock(ctx, point, 7.65, 8.85, 11, 9, night)
      drawNaturalRock(ctx, point, 8.6, 8.85, 15, 13, night)
      drawNaturalRock(ctx, point, 10.35, 9.0, 17, 14, night)
      drawNaturalRock(ctx, point, 10.8, 9.45, 11, 9, night)

      // 翠绿竹制注水筒（惊鹿风）
      const spout = point(8.7, 9.05)
      ctx.save()
      ctx.strokeStyle = '#6da36a'
      ctx.lineWidth = 4.6
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(spout.x - 1, spout.y - 17)
      ctx.lineTo(spout.x + 1, spout.y - 9)
      ctx.moveTo(spout.x - 4, spout.y - 15)
      ctx.lineTo(spout.x + 8, spout.y - 11)
      ctx.stroke()
      ctx.strokeStyle = night ? 'rgba(176, 248, 255, 0.86)' : 'rgba(255, 255, 255, 0.9)'
      ctx.lineWidth = 2.2
      ctx.beginPath()
      ctx.moveTo(spout.x + 8, spout.y - 11)
      ctx.quadraticCurveTo(spout.x + 12, spout.y - 8, spout.x + 11, spout.y + 4)
      ctx.stroke()
      const foamR = 3.2 + Math.sin(clock * 8) * 0.9
      ctx.fillStyle = 'rgba(225, 253, 255, 0.8)'
      ctx.beginPath()
      ctx.ellipse(spout.x + 11, spout.y + 4.5, foamR, foamR * 0.55, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }
  })

  // 汤池左前角的雪见石灯笼（带暖黄纸窗光晕）
  items.push({
    depth: 6.2 + 11.7,
    draw: (p) => {
      p.shadow(6.2, 11.6, 15, 7, 0.28)
      p.box(6.0, 11.4, 0.44, 0.44, 5.5, '#7e8fa3', '#5c6d82', '#445469')
      p.box(6.06, 11.46, 0.32, 0.32, 6, '#ffe29c', '#ffc970', '#e09d46', 5.5)
      p.box(5.92, 11.32, 0.6, 0.6, 3.2, '#d9eefc', '#74869c', '#586a80', 11.5)
      const lp = point(6.22, 11.62)
      glow(ctx, lp.x, lp.y - 10, 30, 'rgba(255, 198, 108, 0.46)', eco)
    }
  })

  // 漂浮木托盘（清酒壶与茶杯）+ 三颗随波浮动的冬日金橘（柚子汤彩蛋）
  items.push({
    depth: 9.3 + 10.8,
    draw: (p) => {
      const bob = Math.sin(clock * 2.1) * 1.1
      p.box(8.95, 10.45, 0.74, 0.54, 1.4, '#d9b186', '#b58a60', '#916a46', 2.8 + bob)
      const tray = point(9.32, 10.72)
      ctx.fillStyle = '#f2f6fa'
      ctx.beginPath()
      ctx.arc(tray.x - 3, tray.y - 6.5 - bob, 3.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#5da9b8'
      ctx.fillRect(tray.x - 4.4, tray.y - 10.8 - bob, 2.8, 3.5)
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(tray.x + 2.5, tray.y - 6.8 - bob, 3.2, 2.8)
      for (const [yc, yr, ph] of [[7.9, 10.9, 0], [8.4, 11.5, 2.1], [9.9, 9.8, 4.0]]) {
        const yp = point(yc, yr)
        const yb = Math.sin(clock * 2.4 + ph) * 0.9
        ctx.fillStyle = '#ffb53d'
        ctx.beginPath()
        ctx.arc(yp.x, yp.y - 3.6 - yb, 2.5, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#539e60'
        ctx.fillRect(yp.x - 0.5, yp.y - 6.6 - yb, 1.4, 1.4)
      }
    }
  })

  // 温泉上方袅袅上升的柔和白雾（含轻柔常驻低雾 + 上升蒸汽团）
  items.push({
    depth: 10.3 + 11.5,
    draw: () => {
      if (eco) return
      const plumes = [
        [7.8, 10.4, 0],
        [8.8, 10.2, 0.25],
        [9.7, 10.8, 0.5],
        [8.5, 11.4, 0.75]
      ]
      ctx.save()
      for (const [sc, sr, offset] of plumes) {
        const life = (clock * 0.24 + offset) % 1
        const sp = point(sc, sr)
        const sway = Math.sin(clock * 1.4 + offset * 9) * 6
        const alpha = (0.14 + Math.sin(life * Math.PI) * 0.24) * (night ? 1 : 1.15)
        ctx.fillStyle = `rgba(232, 248, 255, ${alpha})`
        ctx.beginPath()
        ctx.ellipse(sp.x + sway, sp.y - 8 - life * 30, 12 + life * 11, 5.5 + life * 5, 0, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.restore()
    }
  })

  // 10. 热可可暖饮小铺（一体式原木柜台 + 热可可壶 + 小鱼干 + 条纹积雪遮阳棚 + 暖黄檐灯）
  items.push({
    depth: 14.3 + 8.0,
    draw: (p) => {
      p.shadow(14.35, 7.5, 48, 22, 0.3)
      // 一体式原木操作与点单台（无中缝断裂感）
      p.box(13.45, 6.4, 1.75, 1.7, 12, '#d8b28d', '#b88b68', '#8d6548')
      p.box(13.4, 7.15, 1.85, 0.98, 2, '#f3e3cc', '#cbb092', '#a88c6f', 11)
      p.front(13.56, 8.1, 1.52, 2, 8.2, '#996f51')
      // 挂在柜台前侧的小黑板菜单
      p.front(13.82, 8.11, 0.66, 3.4, 5.6, '#263447')
      p.front(13.9, 8.12, 0.46, 6.8, 0.9, '#ffd27d')
      p.front(13.9, 8.12, 0.34, 4.9, 0.8, '#cde4f5')

      // 柜台上的热可可壶、马克杯与小鱼干点心盘
      p.box(13.68, 7.36, 0.38, 0.38, 7.5, '#d9935a', '#b66f3e', '#8f522b', 13)
      p.box(14.22, 7.48, 0.18, 0.18, 3.2, '#7d4732', '#ffffff', '#dce5ef', 13)
      p.box(14.48, 7.55, 0.18, 0.18, 3.2, '#7d4732', '#ffcf7d', '#dea954', 13)
      const plate = point(14.88, 7.58)
      ctx.fillStyle = '#fff5db'
      ctx.beginPath()
      ctx.ellipse(plate.x, plate.y - 13.6, 5.5, 2.8, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#eb933b'
      ctx.fillRect(plate.x - 2.6, plate.y - 14.4, 5.2, 1.6)

      // 吧台四根原木立柱
      for (const [pc, pr] of [[13.48, 6.45], [15.08, 6.45], [13.48, 7.96], [15.08, 7.96]]) {
        p.box(pc, pr, 0.12, 0.12, 22, '#8b634b', '#6d4c39', '#523829', 12)
      }

      // 暖色条纹遮阳棚顶与蓬松新雪
      const stripes = 5
      const step = 1.9 / stripes
      for (let i = 0; i < stripes; i++) {
        const c = 13.38 + i * step
        const a = point(c, 6.26)
        const b = point(c + step, 6.26)
        const e = point(c + step, 8.26)
        const f = point(c, 8.26)
        ctx.fillStyle = i % 2 === 0 ? '#d86c54' : '#f8e6c8'
        ctx.beginPath()
        ctx.moveTo(a.x, a.y - 36)
        ctx.lineTo(b.x, b.y - 36)
        ctx.lineTo(e.x, e.y - 31)
        ctx.lineTo(f.x, f.y - 31)
        ctx.closePath()
        ctx.fill()
      }
      const sA = point(13.38, 6.26)
      const sB = point(15.28, 6.26)
      const sE = point(15.28, 7.26)
      const sF = point(13.38, 7.26)
      ctx.fillStyle = night ? '#d7ecf9' : '#ffffff'
      ctx.beginPath()
      ctx.moveTo(sA.x, sA.y - 36.6)
      ctx.lineTo(sB.x, sB.y - 36.6)
      ctx.lineTo(sE.x, sE.y - 34)
      ctx.lineTo(sF.x, sF.y - 34)
      ctx.closePath()
      ctx.fill()

      // 前檐暖黄灯珠与氛围灯光
      const counterGlow = point(14.3, 8.35)
      glow(ctx, counterGlow.x, counterGlow.y - 16, 42, night ? 'rgba(255, 198, 114, 0.38)' : 'rgba(255, 218, 146, 0.2)', eco)
      for (let i = 0; i < 4; i++) {
        const bp = point(13.6 + i * 0.48, 8.26)
        ctx.fillStyle = '#ffe59c'
        ctx.beginPath()
        ctx.arc(bp.x, bp.y - 29.5, 2.0, 0, Math.PI * 2)
        ctx.fill()
      }

      const steam = point(13.86, 7.55)
      const rise = (clock * 11) % 10
      ctx.strokeStyle = 'rgba(255, 250, 240, 0.68)'
      ctx.lineWidth = 1.2
      ctx.beginPath()
      ctx.moveTo(steam.x, steam.y - 22 - rise)
      ctx.quadraticCurveTo(steam.x + 3, steam.y - 26 - rise, steam.x - 1, steam.y - 30 - rise)
      ctx.stroke()
    }
  })

  // 11. 升级版冬日毛线帽雪人 + 迷你雪雕小猫
  items.push({
    depth: 13.3 + 11.6,
    draw: (p) => {
      const man = point(13.3, 11.5)
      p.shadow(13.3, 11.5, 28, 12, 0.28)
      for (const [dy, radius] of [[-14, 17], [-36, 12.2]]) {
        const g = ctx.createRadialGradient(man.x - radius * 0.3, man.y + dy - radius * 0.3, 2, man.x, man.y + dy, radius)
        g.addColorStop(0, '#ffffff')
        g.addColorStop(0.7, '#e2f1fc')
        g.addColorStop(1, night ? '#a7c5df' : '#bed9ee')
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(man.x, man.y + dy, radius, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.strokeStyle = '#6c4d3e'
      ctx.lineWidth = 2.2
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(man.x - 14, man.y - 19)
      ctx.lineTo(man.x - 24, man.y - 26)
      ctx.moveTo(man.x + 14, man.y - 19)
      ctx.lineTo(man.x + 24, man.y - 25)
      ctx.stroke()
      ctx.fillStyle = '#d05245'
      ctx.beginPath()
      ctx.roundRect(man.x - 12, man.y - 28, 24, 5.5, 2.5)
      ctx.fill()
      ctx.beginPath()
      ctx.roundRect(man.x + 5, man.y - 26, 5.5, 15, 2.2)
      ctx.fill()
      ctx.fillStyle = '#3d8b99'
      ctx.beginPath()
      ctx.arc(man.x, man.y - 43, 11.2, Math.PI, 0)
      ctx.fill()
      ctx.fillStyle = '#f6e7ce'
      ctx.beginPath()
      ctx.roundRect(man.x - 12, man.y - 45, 24, 4.2, 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(man.x, man.y - 54.5, 3.6, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#243349'
      for (const [dx, dy, r] of [[-4.5, -37.5, 1.8], [4, -37.5, 1.8], [0, -17, 1.6], [0, -10.5, 1.6]]) {
        ctx.beginPath()
        ctx.arc(man.x + dx, man.y + dy, r, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.fillStyle = '#ff9234'
      ctx.beginPath()
      ctx.moveTo(man.x - 1, man.y - 35.5)
      ctx.lineTo(man.x - 8, man.y - 33)
      ctx.lineTo(man.x - 1, man.y - 32)
      ctx.closePath()
      ctx.fill()
    }
  })

  // 雪人旁边猫猫堆出来的迷你雪雕小猫
  items.push({
    depth: 14.4 + 12.2,
    draw: (p) => {
      const sc = point(14.4, 12.1)
      p.shadow(14.4, 12.1, 13, 6, 0.24)
      ctx.fillStyle = night ? '#d8edf9' : '#f7fcff'
      ctx.beginPath()
      ctx.ellipse(sc.x, sc.y - 6, 9, 7, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(sc.x, sc.y - 15, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(sc.x - 6, sc.y - 19)
      ctx.lineTo(sc.x - 4.5, sc.y - 25.5)
      ctx.lineTo(sc.x - 1, sc.y - 21)
      ctx.moveTo(sc.x + 6, sc.y - 19)
      ctx.lineTo(sc.x + 4.5, sc.y - 25.5)
      ctx.lineTo(sc.x + 1, sc.y - 21)
      ctx.fill()
      ctx.fillStyle = '#5bc7d8'
      ctx.fillRect(sc.x - 5.5, sc.y - 10.5, 11, 2.5)
      ctx.fillStyle = '#25354b'
      ctx.beginPath()
      ctx.arc(sc.x - 2.6, sc.y - 15.5, 1.1, 0, Math.PI * 2)
      ctx.arc(sc.x + 2.6, sc.y - 15.5, 1.1, 0, Math.PI * 2)
      ctx.fill()
    }
  })

  return items
}

/** 绘制天台外缘四大功能区中文标牌及项目门牌（避开树木与护栏，清晰不被遮挡） */
export function drawTerraceTags(p, night, studioSignText = '') {
  if (studioSignText) {
    p.roomTag(5.0, -1.9, `🐾 ${studioSignText}`, '#5ce0c8', night, true)
  }
  p.roomTag(10.0, -1.6, '雪顶观星台', '#7dd3fc', night)
  p.roomTag(1.8, 14.3, '极光露营地', '#ffad62', night)
  p.roomTag(8.8, 14.4, '雪地露天汤池', '#5ce0c8', night)
  p.roomTag(15.6, 10.2, '热可可暖饮站', '#fbbf24', night)
}
