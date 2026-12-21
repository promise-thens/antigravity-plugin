import { TERRACE_SPOTS, isTerraceWalkable, drawTerraceBase, collectTerraceItems, drawTerraceTags } from './terrace.js'
import { GRID_COLS, GRID_ROWS, WORK_DESKS, IDLE_SPOTS, MEETING_SPOTS, nickname, findPath, roam } from './cat-life.js'

/**
 * 极光猫猫工作室 · 2.5D 等距活世界渲染与仿真引擎
 * 负责绘制五分区微缩玻璃屋、昼夜光影与飘雪极光、六大品种萌猫打工人动画、
 * 网格寻路与摸鱼自主行为、平滑缩放拖拽镜头，以及点击互动与粒子彩蛋。
 */

/** 等距瓦片基础尺寸（2:1 经典比例） */
const TILE_W = 46
const TILE_H = 23

const WALL_H = 58
const WORKSHOP_WINDOWS = [[7.4, 9.6], [11.4, 13.6]]

/** 六大 AI 助手对应的猫咪品种配色与装扮档案 */
export const CAT_PROFILES = {
  antigravity: {
    name: '雪猫布偶',
    fur: '#f7f9fc',
    furShade: '#dde6f0',
    ear: '#d7c8cf',
    earInner: '#f4b5c4',
    eye: '#38bdf8',
    accent: '#5bc7d8',
    accessory: 'scarf',
    badgeColor: '#38bdf8'
  },
  codex: {
    name: '橘猫极客',
    fur: '#f4b06a',
    furShade: '#d98943',
    ear: '#c97430',
    earInner: '#f7c1b5',
    eye: '#2d3748',
    accent: '#3b82f6',
    accessory: 'glasses',
    badgeColor: '#34d399'
  },
  claude: {
    name: '暹罗顾问',
    fur: '#f2e6d8',
    furShade: '#cfc0ae',
    ear: '#5c463b',
    earInner: '#d4a199',
    eye: '#60a5fa',
    accent: '#f59e0b',
    accessory: 'bowtie',
    badgeColor: '#f59e0b'
  },
  gemini: {
    name: '星蓝英短',
    fur: '#a8b7cc',
    furShade: '#8496b0',
    ear: '#73859e',
    earInner: '#e7b2c2',
    eye: '#fbbf24',
    accent: '#a78bfa',
    accessory: 'starclip',
    badgeColor: '#a78bfa'
  },
  grok: {
    name: '暗夜黑猫',
    fur: '#343b4a',
    furShade: '#1e2430',
    ear: '#252b37',
    earInner: '#c08497',
    eye: '#5eead4',
    accent: '#2dd4bf',
    accessory: 'visor',
    badgeColor: '#2dd4bf'
  },
  cursor: {
    name: '三花猫',
    fur: '#fcf6ec',
    furShade: '#e5d8c3',
    ear: '#d98448',
    earInner: '#f2b8b5',
    eye: '#10b981',
    accent: '#10b981',
    accessory: 'bandana',
    badgeColor: '#60a5fa'
  },
  other: {
    name: '云朵白猫',
    fur: '#eef3f8',
    furShade: '#cfdbe8',
    ear: '#9db0c4',
    earInner: '#f0b6c2',
    eye: '#38bdf8',
    accent: '#14b8a6',
    accessory: 'bandana',
    badgeColor: '#94a3b8'
  }
}

/** 面部轮廓与毛色路径由舞台和花名册共用，缩小后仍能认出同一只猫。 */
const CAT_HEAD = 'M-9-4 C-8-10 5-11 9-5 C12-1 11 4 7 6 Q3 8 0 7 Q-4 9-8 6 C-12 4-12-1-9-4 Z'
const CAT_FLUFF = 'M-9-5 C-7-10 5-11 9-5 Q11-3 12-1 L10 0 L12 2 L10 3 L11 4 Q8 8 3 7 Q0 9-4 7 Q-8 8-11 5 L-10 3 L-12 2 L-10 0 L-12-1 Q-10-2-9-5 Z'
const CAT_EAR = 'M-10-4 Q-11-9-9-14 Q-8-14-3-8 L-5-4 Z M4-8 Q9-14 10-13 Q12-10 10-4 L6-4 Z'
const CAT_EAR_INNER = 'M-9-6 Q-10-9-8.7-11.6 L-5.5-8 Z M6-8 L9.5-11.4 Q10.4-9 9.5-6 Z'
const CAT_MUZZLE = 'M-5 2 Q-4-1 0 1 Q4-1 6 2 Q7 5 4 6 Q2 7 0 5 Q-2 7-5 5 Q-6 4-5 2 Z'
const CAT_COATS = {
  antigravity: [['M-10-4 Q-7-9-2-8 Q-1-5-3-2 Q-7 1-10 0 Z M4-8 Q9-8 11-4 L11 2 Q7 1 5-2 Z', '#b9c9dc']],
  codex: [['M-7-7 Q-5-8-4-9 L-2-4 Q-4-3-7-7 Z M-2-9 Q0-10 2-9 L0-4 Q-1-3-2-9 Z M4-9 Q6-8 8-7 Q6-4 3-4 Z M-11 0 L-6 2 L-11 2 Z M11 0 L7 2 L11 2 Z', '#b66a3d']],
  claude: [['M-8-1 Q-7-5-2-4 Q1-5 5-3 Q10-2 9 3 Q7 8 1 7 Q-5 8-8 3 Z', '#82665c']],
  cursor: [
    ['M-10-6 Q-5-10-2-8 Q0-5-3 0 Q-7 4-11 1 Z', '#d58452'],
    ['M5-9 Q11-6 11-2 Q7 1 4-2 Q2-5 5-9 Z', '#5b5662']
  ]
}

/** 摸猫/点击猫猫时按状态弹出的有温度短句 */
const PET_LINES = {
  working: [
    '别戳我啦，这段代码马上跑通 ✨',
    '咔哒咔哒～正在全力帮你敲代码 💻',
    '呼噜～再给我两分钟就搞定！',
    '屏息凝神中，Bug 统统退散 🐾'
  ],
  attention: [
    '主人快看这里！举爪等你批示呢 🐾',
    '就差你点个头，我就继续冲刺啦 💛',
    '小肉垫举酸啦，快切过去回一句吧 ✨'
  ],
  napping: [
    '呼噜呼噜…暖炉好暖和呀 💤',
    '活都干完啦，让我再眯五分钟～',
    '蹭蹭手心，今天节奏真舒服 ❄️'
  ],
  coffee: [
    '嘘～刚收工，偷喝一杯热可可 ☕',
    '小鱼干配热牛奶，满血复活中 🐟',
    '要不要也歇两分钟喝口水呀 ✨'
  ],
  lounge: [
    '在休息区溜达一圈找找灵感 🐾',
    '随时待命，叫我一声就跑回工位！',
    '窗外雪景真好看，你也歇会儿吧 ❄️'
  ]
}

/** 网格坐标转等距画布局部坐标 */
function isoToScreen(col, row) {
  return {
    x: (col - row) * (TILE_W / 2),
    y: (col + row) * (TILE_H / 2)
  }
}

/** 为左侧花名册生成与 2.5D 舞台完全一致的萌猫像素头像 SVG */
export function renderCatAvatarSvg(agentKind, leader = false) {
  const p = CAT_PROFILES[agentKind] || CAT_PROFILES.other
  const head = p.accessory === 'scarf' ? CAT_FLUFF : CAT_HEAD
  const muzzle = p.accessory === 'visor' ? '#687382' : '#fff7ee'
  const coat = Object.hasOwn(CAT_COATS, agentKind) ? CAT_COATS[agentKind] : []
  const marking = coat.map(([d, fill]) => `<path d="${d}" fill="${fill}"/>`).join('')
  let acc = ''
  if (leader) {
    acc = '<path d="M8 21L20 26V21L8 26Z" fill="#ffc44f" stroke="#874316" stroke-width=".6"/><circle cx="14" cy="23.5" r="1.7" fill="#17355b"/>'
  } else if (p.accessory === 'scarf') {
    acc = `<rect x="6" y="21" width="16" height="4" rx="2" fill="${p.accent}"/><rect x="16" y="22" width="4" height="5" rx="1.5" fill="${p.accent}"/><circle cx="14" cy="24.5" r="1.4" fill="#eef6ff"/>`
  } else if (p.accessory === 'glasses') {
    acc = `<rect x="7" y="13" width="6" height="4.5" rx="1.2" fill="none" stroke="#1e293b" stroke-width="1.5"/><rect x="15" y="13" width="6" height="4.5" rx="1.2" fill="none" stroke="#1e293b" stroke-width="1.5"/><line x1="13" y1="15" x2="15" y2="15" stroke="#1e293b" stroke-width="1.4"/><polygon points="14,22 12,26 16,26" fill="${p.accent}"/>`
  } else if (p.accessory === 'bowtie') {
    acc = `<polygon points="14,23 9.5,20.8 9.5,25.2" fill="${p.accent}"/><polygon points="14,23 18.5,20.8 18.5,25.2" fill="${p.accent}"/><circle cx="14" cy="23" r="1.5" fill="#fff"/>`
  } else if (p.accessory === 'visor') {
    acc = `<rect x="7" y="13" width="14" height="4" rx="2" fill="${p.accent}" opacity="0.9"/>`
  } else if (p.accessory === 'starclip') {
    acc = `<circle cx="20.5" cy="9.5" r="2.2" fill="#fde68a"/><circle cx="20.5" cy="9.5" r="1" fill="#ffffff"/>`
  } else {
    acc = `<polygon points="8,21 20,21 14,26" fill="${p.accent}"/>`
  }

  return `
    <svg viewBox="0 0 28 28" width="28" height="28" aria-hidden="true">
      <g transform="translate(14 16) scale(.9)">
        <path d="${CAT_EAR}" fill="${p.ear}"/>
        <path d="${CAT_EAR_INNER}" fill="${p.earInner}"/>
        <path d="${head}" fill="${p.fur}" stroke="${p.furShade}" stroke-width="1.1"/>
        ${marking}
        <path d="${CAT_MUZZLE}" fill="${muzzle}"/>
        <circle cx="-4" cy="-1" r="1.9" fill="${p.eye}"/>
        <circle cx="4" cy="-1" r="1.9" fill="${p.eye}"/>
        <circle cx="-4.5" cy="-1.5" r=".65" fill="#fff"/>
        <circle cx="3.5" cy="-1.5" r=".65" fill="#fff"/>
        <path d="M-1.5 1 H1.5 L0 2.6 Z" fill="#a96172"/>
        <path d="M0 2.6 V3.5 Q-1.1 4.6-2 3.8 M0 3.5 Q1.1 4.6 2 3.8" fill="none" stroke="#805967" stroke-width=".65"/>
      </g>
      ${acc}
    </svg>
  `
}

/** 构造一套 2.5D 等距绘图工具函数 */
function createIsoPainter(ctx) {
  /** 绘制一个等距菱形平面 */
  function diamond(c, r, w, d, fill, stroke = null, z = 0) {
    const p1 = isoToScreen(c, r)
    const p2 = isoToScreen(c + w, r)
    const p3 = isoToScreen(c + w, r + d)
    const p4 = isoToScreen(c, r + d)
    ctx.beginPath()
    ctx.moveTo(p1.x, p1.y - z)
    ctx.lineTo(p2.x, p2.y - z)
    ctx.lineTo(p3.x, p3.y - z)
    ctx.lineTo(p4.x, p4.y - z)
    ctx.closePath()
    ctx.fillStyle = fill
    ctx.fill()
    if (stroke) {
      ctx.strokeStyle = stroke
      ctx.lineWidth = 0.8
      ctx.stroke()
    }
  }

  /** 绘制一个等距 3D 长方体（顶面、左前侧面、右前侧面） */
  function box(c, r, w, d, h, topColor, leftColor, rightColor, z = 0) {
    const a = isoToScreen(c, r)
    const b = isoToScreen(c + w, r)
    const e = isoToScreen(c + w, r + d)
    const f = isoToScreen(c, r + d)

    // 左面 (f -> e -> e-h -> f-h)
    ctx.beginPath()
    ctx.moveTo(f.x, f.y - z)
    ctx.lineTo(e.x, e.y - z)
    ctx.lineTo(e.x, e.y - z - h)
    ctx.lineTo(f.x, f.y - z - h)
    ctx.closePath()
    ctx.fillStyle = leftColor
    ctx.fill()

    // 右面 (b -> e -> e-h -> b-h)
    ctx.beginPath()
    ctx.moveTo(b.x, b.y - z)
    ctx.lineTo(e.x, e.y - z)
    ctx.lineTo(e.x, e.y - z - h)
    ctx.lineTo(b.x, b.y - z - h)
    ctx.closePath()
    ctx.fillStyle = rightColor
    ctx.fill()

    // 顶面 (a -> b -> e -> f at z+h)
    ctx.beginPath()
    ctx.moveTo(a.x, a.y - z - h)
    ctx.lineTo(b.x, b.y - z - h)
    ctx.lineTo(e.x, e.y - z - h)
    ctx.lineTo(f.x, f.y - z - h)
    ctx.closePath()
    ctx.fillStyle = topColor
    ctx.fill()
  }

  /** 按物件的底座绘制柔边投影，保持不同家具的接地感一致。 */
  function shadow(c, r, radiusX, radiusY, opacity = 0.28) {
    const { x, y } = isoToScreen(c, r)
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(radiusX, radiusY)
    const shade = ctx.createRadialGradient(0, 0, 0.15, 0, 0, 1)
    shade.addColorStop(0, `rgba(14, 23, 39, ${opacity})`)
    shade.addColorStop(1, 'rgba(14, 23, 39, 0)')
    ctx.fillStyle = shade
    ctx.fillRect(-1, -1, 2, 2)
    ctx.restore()
  }

  /** 在朝向室内的竖直面绘制屏幕、木边与炉膛。 */
  function front(c, r, w, z, h, fill) {
    const a = isoToScreen(c, r)
    const b = isoToScreen(c + w, r)
    ctx.beginPath()
    ctx.moveTo(a.x, a.y - z)
    ctx.lineTo(b.x, b.y - z)
    ctx.lineTo(b.x, b.y - z - h)
    ctx.lineTo(a.x, a.y - z - h)
    ctx.closePath()
    ctx.fillStyle = fill
    ctx.fill()
  }

  /** 项目保留独立门牌，房间采用细字与色点。 */
  function roomTag(c, r, text, accentColor, isNight, isProject = false) {
    const p = isoToScreen(c, r)
    ctx.save()
    ctx.font = `${isProject ? '700 10px' : '600 9px'} -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`
    const tw = ctx.measureText(text).width
    const pw = tw + (isProject ? 16 : 15)
    const ph = isProject ? 18 : 14
    const x = p.x - pw / 2
    const y = p.y - ph / 2
    ctx.fillStyle = isNight ? 'rgba(14, 24, 40, 0.91)' : 'rgba(248, 252, 252, 0.94)'
    ctx.beginPath()
    ctx.roundRect(x, y, pw, ph, 5)
    ctx.fill()
    if (isProject) {
      ctx.strokeStyle = isNight ? '#526f86' : '#a7c0cb'
      ctx.lineWidth = 0.85
      ctx.stroke()
    } else {
      ctx.fillStyle = accentColor
      ctx.beginPath()
      ctx.arc(x + 5, p.y, 1.45, 0, Math.PI * 2)
      ctx.fill()
    }

    ctx.fillStyle = isNight ? '#d5e4ef' : '#355064'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, p.x + (isProject ? 0 : 3), p.y + 0.5)
    ctx.restore()
  }

  return { diamond, box, front, shadow, roomTag }
}

/** 创建 2.5D 极光猫猫工作室引擎实例 */
export function createStudioWorld(canvas, callbacks = {}) {
  let ctx = canvas.getContext('2d')
  let quality = 'balanced'
  let outside = false
  let toy = null
  let nextChase = 0
  let phase = ''
  let burstUntil = 0
  let lastUsage = null
  let nextFrameAt = 0
  let nextEventAt = 25000
  let meteorAt = -10
  let stepFactor = 1
  // 只缓存静态地基，窗户、灯光、遮挡和猫仍在主画布上合成。
  const floor = document.createElement('canvas')
  let floorKey = ''
  let floorRatio = 1
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

  /** 镜头状态（支持平滑插值、缩放与拖拽） */
  const camera = {
    x: 0,
    y: 0,
    scale: 1,
    targetX: 0,
    targetY: 0,
    targetScale: 1,
    fit: null
  }

  let width = 800
  let height = 600
  let theme = 'night'
  let snowMode = 'snow' // 'snow' | 'stardust' | 'off'
  let selectedAgentId = null
  let highlightedProjectId = null
  let highlightedCats = null
  let hoveredAgentId = null
  let studioSignText = '极光雪猫'

  /** 场内猫咪实体表（按 Agent ID 持久保存坐标、路径、动作与独立气泡） */
  const cats = new Map()
  /** 外部环境飘雪 / 星尘粒子 */
  let ambientParticles = []
  /** 互动星芒与完工庆祝粒子 */
  const sparks = []
  /** 点击命中缓存（每帧刷新） */
  let hitTargets = []

  let rafId = null
  let lastTs = 0
  let clock = 0

  /** 根据昼夜返回环境调色板 */
  function getPalette() {
    if (theme === 'day') {
      return {
        bgTop: '#d7edf6',
        bgBottom: '#eef7fb',
        wallLeft: '#d5e5f0',
        wallRight: '#c3d7e6',
        wallTop: '#f3f9fc',
        wallTrim: '#9ab6ca',
        devFloorA: '#e0c6a5',
        devFloorB: '#ead4b7',
        serverFloorA: '#c9d7e3',
        serverFloorB: '#becfd9',
        loungeFloorA: '#dfd7ec',
        loungeFloorB: '#d5cbe5',
        meetingFloorA: '#c9e5ec',
        meetingFloorB: '#bddce4',
        pantryFloorA: '#f2e8da',
        pantryFloorB: '#e6d8c5',
        windowSky: '#b7e2f7',
        deskTop: '#dfb17c',
        deskLeft: '#bd8a56',
        deskRight: '#9e6f40',
        partitionTop: '#eef6fb',
        partitionLeft: '#c7d8e6',
        partitionRight: '#b4c9db',
        tagDev: '#0d9488',
        tagServer: '#10b981',
        tagLounge: '#8b5cf6',
        tagMeeting: '#0284c7',
        tagPantry: '#d97706'
      }
    }
    return {
      bgTop: '#0b101d',
      bgBottom: '#101829',
      wallLeft: '#263149',
      wallRight: '#1c2538',
      wallTop: '#3b4a69',
      wallTrim: '#52658a',
      devFloorA: '#806b68',
      devFloorB: '#8f7872',
      serverFloorA: '#2f3a4d',
      serverFloorB: '#283244',
      loungeFloorA: '#4a4361',
      loungeFloorB: '#413b56',
      meetingFloorA: '#355464',
      meetingFloorB: '#2f4b5a',
      pantryFloorA: '#6b6472',
      pantryFloorB: '#5d5764',
      windowSky: '#132746',
      deskTop: '#d5a16a',
      deskLeft: '#a67445',
      deskRight: '#855931',
      partitionTop: '#56688a',
      partitionLeft: '#35435e',
      partitionRight: '#29354d',
      tagDev: '#5ce0c8',
      tagServer: '#34d399',
      tagLounge: '#c084fc',
      tagMeeting: '#38bdf8',
      tagPantry: '#fbbf24'
    }
  }

  /** 计算完美适配当前画布的居中缩放参数 */
  function computeFitCamera() {
    // 以投影后的实际边界居中，留出基础、左侧房间牌和顶部控件的空间。
    const left = -GRID_ROWS * TILE_W / 2 - 24
    const right = GRID_COLS * TILE_W / 2 + 14
    const top = -WALL_H - 12
    const bottom = (GRID_COLS + GRID_ROWS) * TILE_H / 2 + 21
    const isWide = width >= 760
    const horizontalInset = isWide ? Math.min(115, width * 0.12) : 6
    const topInset = isWide ? 42 : 106
    const panels = callbacks.getHudBounds?.(isWide)
    const bottomInset = isWide ? 56 : Math.max(46, height - Math.max(topInset + 100, panels?.drawerTop ?? height))
    const maxScale = Math.max(0.23, Math.min(1.65, (width - horizontalInset * 2) / (right - left),
      (height - topInset - bottomInset) / (bottom - top)))
    function placement(scale) {
      const x = (width - (left + right) * scale) / 2
      let y = (height + topInset - bottomInset - (top + bottom) * scale) / 2
      if (isWide && panels) {
        // 外墙边缘在 HUD 内缘处的投影高度，给两边浮层和沙盘各留一点空隙。
        const west = x - GRID_ROWS * TILE_W / 2 * scale
        const east = x + GRID_COLS * TILE_W / 2 * scale
        const leftOverlap = panels.leftEdge + 9 - west
        const rightOverlap = east - panels.rightEdge + 9
        if (leftOverlap > 0) {
          y = Math.max(y, panels.leftBottom + 9 - (GRID_ROWS * TILE_H / 2 - WALL_H) * scale + leftOverlap / 2)
        }
        if (rightOverlap > 0) {
          y = Math.max(y, panels.rightBottom + 9 - (GRID_COLS * TILE_H / 2 - WALL_H) * scale + rightOverlap / 2)
        }
      }
      return { x, y, scale }
    }

    const full = placement(maxScale)
    if (full.y + bottom * full.scale <= height - bottomInset) return full
    // 先尝试把沙盘下移，空间不足时逐步收小，保住底座与边缘标牌。
    let low = 0
    let high = maxScale
    for (let i = 0; i < 8; i++) {
      const fit = placement((low + high) / 2)
      if (fit.y + bottom * fit.scale <= height - bottomInset) low = fit.scale
      else high = fit.scale
    }
    return placement(Math.max(0.28, low))
  }

  /** 重置镜头至完美适配视图 */
  function fitView(instant = false) {
    const fit = computeFitCamera()
    camera.fit = fit
    camera.targetScale = fit.scale
    camera.targetX = fit.x
    camera.targetY = fit.y
    if (instant) {
      camera.scale = fit.scale
      camera.x = fit.x
      camera.y = fit.y
    }
    callbacks.onZoomChange?.(Math.round(camera.targetScale * 100))
  }

  /** 调整缩放比例 */
  function setZoom(nextScale, anchorX = width / 2, anchorY = height / 2) {
    const clamped = Math.max(Math.min(0.52, camera.fit?.scale ?? 0.52), Math.min(2.3, nextScale))
    const worldX = (anchorX - camera.targetX) / camera.targetScale
    const worldY = (anchorY - camera.targetY) / camera.targetScale
    camera.targetScale = clamped
    camera.targetX = anchorX - worldX * clamped
    camera.targetY = anchorY - worldY * clamped
    callbacks.onZoomChange?.(Math.round(clamped * 100))
  }

  /** 将镜头平滑聚焦到某一只小猫身上 */
  function focusCat(agentId) {
    const cat = cats.get(agentId)
    if (!cat) return
    selectedAgentId = agentId
    const p = isoToScreen(cat.col, cat.row)
    const targetScale = Math.max(camera.targetScale, width >= 760 ? 1.32 : 1.08)
    camera.targetScale = Math.min(2.0, targetScale)
    camera.targetX = width / 2 - p.x * camera.targetScale
    const usable = width >= 760 ? height : callbacks.getHudBounds?.(false)?.drawerTop ?? height
    camera.targetY = (usable + (width < 760 ? 92 : 0)) / 2 - (p.y - 18) * camera.targetScale
    callbacks.onZoomChange?.(Math.round(camera.targetScale * 100))
  }

  /** 在指定世界网格位置释放星芒庆祝或摸猫粒子 */
  function spawnSparks(col, row, count = 9, warm = false) {
    if (reduceMotion.matches) return
    const p = isoToScreen(col, row)
    const colors = warm
      ? ['#fbbf24', '#fde68a', '#fb923c', '#ffffff']
      : theme === 'night'
        ? ['#5ce0c8', '#7dd3fc', '#d8b4fe', '#fde68a']
        : ['#14b8a6', '#38bdf8', '#f59e0b', '#f472b6']
    for (let i = 0; i < count && sparks.length < (quality === 'eco' ? 12 : 64); i++) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4
      const spd = 0.9 + Math.random() * 1.6
      sparks.push({
        x: p.x + (Math.random() - 0.5) * 10,
        y: p.y - 24 + (Math.random() - 0.5) * 10,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 1.1,
        r: 2.2 + Math.random() * 2.2,
        life: 1,
        decay: 0.018 + Math.random() * 0.014,
        color: colors[i % colors.length]
      })
    }
  }

  /** 触发某只猫猫冒出温柔气泡（供外部事件或摸猫复用） */
  function triggerCatBubble(agentId, text, tone = 'calm', durationMs = 4200, celebrate = false) {
    const cat = cats.get(agentId)
    if (!cat) return
    cat.bubbleText = text
    cat.bubbleTone = tone
    cat.bubbleUntil = performance.now() + durationMs
    if (celebrate) {
      spawnSparks(cat.col, cat.row, 14, tone === 'attention')
    }
  }

  /** 同步最新 Agent 列表到 2.5D 猫猫实体（自动分配工位/求助席/休息区并平滑寻路） */
  function syncAgents(agentList) {
    const nextIds = new Set(agentList.map((a) => a.id))
    if (!nextIds.has(selectedAgentId)) {
      selectedAgentId = null
      toy = null
    }
    for (const id of cats.keys()) {
      if (!nextIds.has(id)) cats.delete(id)
    }

    // 统计已经被占用的工位、会议席与休息区点位（避免闲置小猫扎堆）
    const usedDesks = new Set()
    const usedMeetings = new Set()
    const usedIdleSpots = new Set()
    for (const a of agentList) {
      const existing = cats.get(a.id)
      if (!existing) continue
      if (a.state === 'working' && existing.deskIndex != null) {
        usedDesks.add(existing.deskIndex)
      }
      if ((a.state === 'waiting' || a.state === 'blocked') && existing.meetingIndex != null) {
        usedMeetings.add(existing.meetingIndex)
      }
      if (a.state === 'done' && existing.state === 'done' && existing.idleSpotIndex != null) {
        usedIdleSpots.add(existing.idleSpotIndex)
      }
    }

    /** 挑选一个尚未被占用的休息区/摸鱼点（室内用暖炉茶水间点位，天台用露营/汤池/观星点位） */
    const idlePool = outside ? TERRACE_SPOTS : IDLE_SPOTS
    const pickFreeIdleSpot = (fallbackIdx) => {
      const free = idlePool.findIndex((_, i) => !usedIdleSpots.has(i))
      const chosen = free !== -1 ? free : fallbackIdx % idlePool.length
      usedIdleSpots.add(chosen)
      return chosen
    }

    agentList.forEach((agent, idx) => {
      let cat = cats.get(agent.id)
      const isNew = !cat
      const prevState = cat?.state ?? null

      if (!cat) {
        // 首次入场时挑一个空位，避免多只小猫挤在同一块地砖上
        const initSpotIdx = agent.state === 'done' ? pickFreeIdleSpot(idx) : 0
        const initSpot = idlePool[initSpotIdx]
        cat = {
          id: agent.id,
          agent: agent.agent,
          agentKind: agent.agentKind || 'other',
          title: agent.title,
          workspaceId: agent.workspaceId,
          workspaceName: agent.workspaceName,
          projectId: agent.projectId || null,
          projectName: agent.projectName || agent.workspaceName,
          terminalId: agent.terminalId || null,
          taskTitle: agent.taskTitle,
          state: agent.state,
          stateStartedAt: agent.stateStartedAt,
          col: initSpot.pos[0],
          row: initSpot.pos[1],
          path: [],
          facing: 1,
          activity: initSpot.act,
          deskIndex: null,
          meetingIndex: null,
          idleSpotIndex: initSpotIdx,
          nextRoamAt: performance.now() + 7000 + Math.random() * 11000,
          blinkOffset: Math.random() * 6,
          bubbleText: '',
          bubbleTone: 'calm',
          bubbleUntil: 0,
          displayName: nickname(agent)
        }
        cats.set(agent.id, cat)
      } else {
        cat.agent = agent.agent
        cat.agentKind = agent.agentKind || 'other'
        cat.title = agent.title
        cat.workspaceId = agent.workspaceId
        cat.workspaceName = agent.workspaceName
        cat.projectId = agent.projectId || null
        cat.projectName = agent.projectName || agent.workspaceName
        cat.terminalId = agent.terminalId || null
        cat.taskTitle = agent.taskTitle
        cat.state = agent.state
        cat.stateStartedAt = agent.stateStartedAt
        cat.displayName = nickname(agent)
      }

      // 主管的领结和名牌只依赖身份，不随品种和忙闲状态变化。
      cat.leaderId = agent.leaderId
      cat.isLeader = agent.leaderId === agent.id
      const name = Array.from(cat.displayName)
      cat.nameplate = (cat.isLeader ? '主管 · ' : agent.directoryLinked ? '' : cat.leaderId ? '执行 · ' : '') +
        (name.length > 10 ? name.slice(0, 9).join('') + '…' : cat.displayName)

      // 状态变化或首次加载时，分派目的地房间
      if (isNew || prevState !== agent.state) {
        if (agent.state === 'working') {
          cat.meetingIndex = null
          let deskIdx = cat.deskIndex
          if (deskIdx == null || deskIdx >= WORK_DESKS.length) {
            deskIdx = WORK_DESKS.findIndex((_, i) => !usedDesks.has(i))
            if (deskIdx === -1) deskIdx = idx % WORK_DESKS.length
          }
          usedDesks.add(deskIdx)
          cat.deskIndex = deskIdx
          const target = WORK_DESKS[deskIdx].seat
          if (isNew) {
            cat.col = target[0]
            cat.row = target[1]
            cat.path = []
          } else {
            cat.path = findPath(cat.col, cat.row, target[0], target[1])
          }
          cat.activity = 'typing'
        } else if (agent.state === 'waiting' || agent.state === 'blocked') {
          cat.deskIndex = null
          let mIdx = cat.meetingIndex
          if (mIdx == null || mIdx >= MEETING_SPOTS.length) {
            mIdx = MEETING_SPOTS.findIndex((_, i) => !usedMeetings.has(i))
            if (mIdx === -1) mIdx = idx % MEETING_SPOTS.length
          }
          usedMeetings.add(mIdx)
          cat.meetingIndex = mIdx
          const spot = MEETING_SPOTS[mIdx]
          if (isNew) {
            cat.col = spot.pos[0]
            cat.row = spot.pos[1]
            cat.path = []
          } else {
            cat.path = findPath(cat.col, cat.row, spot.pos[0], spot.pos[1])
          }
          cat.activity = 'attention'
        } else {
          // done / idle：放开工位，安排去休息区打盹或茶水间喝热可可
          cat.deskIndex = null
          cat.meetingIndex = null
          const spotIdx = isNew ? cat.idleSpotIndex : pickFreeIdleSpot(idx)
          cat.idleSpotIndex = spotIdx
          const spot = idlePool[spotIdx]
          if (isNew) {
            cat.col = spot.pos[0]
            cat.row = spot.pos[1]
            cat.path = []
          } else {
            cat.path = findPath(cat.col, cat.row, spot.pos[0], spot.pos[1])
            // 从干活转为完成时原地放一簇小星芒
            if (prevState === 'working') {
              cat.joyUntil = reduceMotion.matches ? 0 : clock + 1
              spawnSparks(cat.col, cat.row, 14, false)
            }
          }
          cat.activity = spot.act
          cat.nextRoamAt = performance.now() + 9000 + Math.random() * 11000
        }
      }
    })
  }

  /** 初始化外围雪花/星尘环境粒子 */
  function rebuildAmbientParticles() {
    if (snowMode === 'off' || snowMode === 'aurora' || reduceMotion.matches) {
      ambientParticles = []
      return
    }
    const count = (quality === 'eco' ? 10 : quality === 'smooth' ? 48 : 28) * (snowMode === 'storm' ? 2 : 1)
    ambientParticles = Array.from({ length: count }, () => ({
      x: Math.random() * Math.max(width, 600),
      y: Math.random() * Math.max(height, 500),
      r: snowMode === 'stardust' ? 1.1 + Math.random() * 1.9 : 1.2 + Math.random() * 2.4,
      vy: snowMode === 'stardust' ? -(0.18 + Math.random() * 0.35) : 0.32 + Math.random() * 0.72,
      vx: (Math.random() - 0.5) * 0.3,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.25 + Math.random() * 0.45
    }))
  }

  /** 绘制整个 2.5D 等距极光猫猫工作室建筑底座与地板 */
  function drawArchitecture(p, pal) {
    const isNight = theme === 'night'

    // 沙盘底下的柔影和两层薄边把地台与背景分开。
    p.shadow(8.2, 7.8, 379, 160, isNight ? 0.45 : 0.2)
    p.box(0, 0, GRID_COLS, GRID_ROWS, 10, '#1d2738', isNight ? '#151d2b' : '#9eb8cb', isNight ? '#101622' : '#85a2b8', -10)
    p.box(0, 0, GRID_COLS, GRID_ROWS, 2, pal.wallTrim, pal.wallTrim, pal.wallRight, -2)

    // 工坊用错缝长木板，其他房间留细砖缝区分材质。
    const floorSeam = isNight ? 'rgba(4, 7, 16, 0.15)' : 'rgba(76, 55, 38, 0.1)'
    for (let c = 0; c < GRID_COLS; c++) {
      for (let r = 0; r < GRID_ROWS; r++) {
        if (c >= 4 && r < 7) continue
        const alt = (c + r) % 2 === 0
        let color
        if (r < 7) {
          color = alt ? pal.serverFloorA : pal.serverFloorB
        } else if (c <= 8 && r >= 7) {
          color = alt ? pal.loungeFloorA : pal.loungeFloorB
        } else if (c >= 8 && c <= 11 && r >= 11) {
          color = alt ? pal.pantryFloorA : pal.pantryFloorB
        } else if (c >= 9 && r >= 7) {
          color = alt ? pal.meetingFloorA : pal.meetingFloorB
        }
        p.diamond(c, r, 1, 1, color, isNight ? 'rgba(255,255,255,0.025)' : 'rgba(22,56,82,0.035)')
      }
    }
    for (let row = 0; row < 14; row++) {
      let col = 4
      let plankLength = 1 + row % 3
      let plank = row
      while (col < GRID_COLS) {
        const length = Math.min(plankLength, GRID_COLS - col)
        p.diamond(col, row / 2, length, 0.5, plank % 3 === 0 ? pal.devFloorA : pal.devFloorB, floorSeam)
        col += length
        plankLength = 3
        plank++
      }
    }

    // 暖炉前的编织地毯用低亮度边缘和同心针脚表现织物。
    const rugPos = isoToScreen(2.1, 10.2)
    ctx.save()
    ctx.translate(rugPos.x, rugPos.y)
    ctx.scale(1, 0.52)
    ctx.beginPath()
    ctx.arc(0, 0, 44, 0, Math.PI * 2)
    ctx.fillStyle = isNight ? '#715454' : '#d4a391'
    ctx.fill()
    ctx.strokeStyle = isNight ? '#a07865' : '#b88272'
    ctx.lineWidth = 2
    ctx.stroke()
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.arc(0, 0, 39, 0, Math.PI * 2)
    ctx.moveTo(34, 0)
    ctx.arc(0, 0, 34, 0, Math.PI * 2)
    ctx.setLineDash([2, 2])
    ctx.stroke()
    ctx.restore()

    // 窗光顺着等距地板落下，炉火暖光覆盖靠近壁炉的地毯和地板。
    for (const [start, end] of WORKSHOP_WINDOWS) {
      const a = isoToScreen(start, 0.2)
      const b = isoToScreen(start, 4.5)
      const light = ctx.createLinearGradient(a.x, a.y, b.x, b.y)
      light.addColorStop(0, isNight ? 'rgba(112, 211, 223, 0.32)' : 'rgba(254, 246, 219, 0.52)')
      light.addColorStop(1, 'rgba(222, 245, 255, 0)')
      p.diamond(start, 0.2, end - start, 4.3, light)
    }
    const hearth = isoToScreen(1.8, 10.15)
    ctx.save()
    ctx.translate(hearth.x, hearth.y)
    ctx.scale(1, 0.52)
    const warmth = ctx.createRadialGradient(0, 0, 6, 0, 0, 56)
    warmth.addColorStop(0, isNight ? 'rgba(255, 153, 80, 0.48)' : 'rgba(255, 194, 113, 0.36)')
    warmth.addColorStop(1, 'rgba(255, 164, 90, 0)')
    ctx.fillStyle = warmth
    ctx.fillRect(-56, -56, 112, 112)
    ctx.restore()

  }

  /** 固定世界坐标的底图只在主题或像素密度变化时重画。 */
  function paintRoom(p, pal) {
    const isNight = theme === 'night'
    const key = theme + floorRatio
    if (key !== floorKey) {
      floor.width = 800 * floorRatio
      floor.height = 460 * floorRatio
      const screen = ctx
      ctx = floor.getContext('2d')
      try {
        ctx.setTransform(floorRatio, 0, 0, floorRatio, 380 * floorRatio, 76 * floorRatio)
        drawArchitecture(createIsoPainter(ctx), pal)
        floorKey = key
      } finally {
        ctx = screen
      }
    }
    ctx.drawImage(floor, -380, -76, 800, 460)
    // 两面后墙保留实时窗景。
    drawBackWallColZero(pal, isNight)
    drawBackWallRowZero(p, pal, isNight)
  }

  /** 绘制右后外墙 (row = 0, col = 0..16) + 落地极光雪景窗 + 装饰猫爪画 */
  function drawBackWallRowZero(p, pal, isNight) {
    const p0 = isoToScreen(0, 0)
    const p1 = isoToScreen(GRID_COLS, 0)

    // 墙正面
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y)
    ctx.lineTo(p1.x, p1.y)
    ctx.lineTo(p1.x, p1.y - WALL_H)
    ctx.lineTo(p0.x, p0.y - WALL_H)
    ctx.closePath()
    ctx.fillStyle = pal.wallLeft
    ctx.fill()

    // 墙顶厚边
    const p0t = isoToScreen(0, -0.24)
    const p1t = isoToScreen(GRID_COLS, -0.24)
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y - WALL_H)
    ctx.lineTo(p1.x, p1.y - WALL_H)
    ctx.lineTo(p1t.x, p1t.y - WALL_H)
    ctx.lineTo(p0t.x, p0t.y - WALL_H)
    ctx.closePath()
    ctx.fillStyle = pal.wallTop
    ctx.fill()

    // 踢脚线
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y - 4)
    ctx.lineTo(p1.x, p1.y - 4)
    ctx.strokeStyle = pal.wallTrim
    ctx.lineWidth = 2
    ctx.stroke()

    // 三扇极光雪景大窗（分别在 col: 1.1..3.0, 7.4..9.6, 11.4..13.6）
    drawWallWindow(p, 1.1, 3.0, pal, isNight)
    for (const [start, end] of WORKSHOP_WINDOWS) drawWallWindow(p, start, end, pal, isNight)

    // 工坊后墙小装饰猫爪画框 (col: 14.2..15.2)
    const f1 = isoToScreen(14.2, 0)
    const f2 = isoToScreen(15.2, 0)
    ctx.beginPath()
    ctx.moveTo(f1.x, f1.y - 20)
    ctx.lineTo(f2.x, f2.y - 20)
    ctx.lineTo(f2.x, f2.y - 44)
    ctx.lineTo(f1.x, f1.y - 44)
    ctx.closePath()
    ctx.fillStyle = isNight ? '#334866' : '#fef3c7'
    ctx.fill()
    ctx.strokeStyle = isNight ? '#5ce0c8' : '#d97706'
    ctx.lineWidth = 1.6
    ctx.stroke()
    const fm = isoToScreen(14.7, 0)
    ctx.fillStyle = isNight ? '#5ce0c8' : '#f59e0b'
    ctx.beginPath()
    ctx.arc(fm.x, fm.y - 30, 3.2, 0, Math.PI * 2)
    ctx.fill()
  }

  /** 绘制后左墙 (row=0) 上的一扇带极光/雪景的斜角窗 */
  function drawWallWindow(p, cStart, cEnd, pal, isNight) {
    const a = isoToScreen(cStart, 0)
    const b = isoToScreen(cEnd, 0)
    const bot = 14
    const top = 48

    ctx.save()
    ctx.beginPath()
    ctx.moveTo(a.x, a.y - bot)
    ctx.lineTo(b.x, b.y - bot)
    ctx.lineTo(b.x, b.y - top)
    ctx.lineTo(a.x, a.y - top)
    ctx.closePath()
    ctx.fillStyle = pal.windowSky
    ctx.fill()
    ctx.clip()

    if (isNight || snowMode === 'aurora') {
      const wave = Math.sin(clock * 0.9 + cStart) * 8
      const grad = ctx.createLinearGradient(a.x, a.y - top, b.x, b.y - bot)
      grad.addColorStop(0, 'rgba(92, 224, 200, 0.55)')
      grad.addColorStop(0.5, 'rgba(139, 92, 246, 0.45)')
      grad.addColorStop(1, 'rgba(56, 189, 248, 0.15)')
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2 - 33 + wave * 0.3, 30, 12, -0.25, 0, Math.PI * 2)
      ctx.fill()
    } else {
      const grad = ctx.createLinearGradient(a.x, a.y - top, b.x, b.y - bot)
      grad.addColorStop(0, phase === 'dusk' ? '#fa997a' : phase === 'dawn' ? '#ffd8b2' : '#c8eafc')
      grad.addColorStop(1, '#fff6e0')
      ctx.fillStyle = grad
      ctx.fillRect(a.x - 10, a.y - top - 10, b.x - a.x + 20, top + 20)
    }

    ctx.fillStyle = 'rgba(255,255,255,0.78)'
    for (let i = 0; i < (snowMode === 'off' ? 0 : 4); i++) {
      const sx = a.x + (b.x - a.x) * ((i * 0.27 + clock * 0.04) % 1)
      const sy = a.y - top + ((clock * 14 + i * 11) % (top - bot))
      ctx.beginPath()
      ctx.ellipse(sx, sy, 1, snowMode === 'rain' ? 3.8 : 1.3, 0.16, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()

    ctx.beginPath()
    ctx.moveTo(a.x, a.y - bot)
    ctx.lineTo(b.x, b.y - bot)
    ctx.lineTo(b.x, b.y - top)
    ctx.lineTo(a.x, a.y - top)
    ctx.closePath()
    ctx.strokeStyle = isNight ? '#6b80a8' : '#ffffff'
    ctx.lineWidth = 2
    ctx.stroke()

    const mid = isoToScreen((cStart + cEnd) / 2, 0)
    ctx.beginPath()
    ctx.moveTo(mid.x, mid.y - bot)
    ctx.lineTo(mid.x, mid.y - top)
    ctx.moveTo(a.x, a.y - (bot + top) / 2)
    ctx.lineTo(b.x, b.y - (bot + top) / 2)
    ctx.strokeStyle = isNight ? 'rgba(134, 160, 204, 0.55)' : 'rgba(255, 255, 255, 0.85)'
    ctx.lineWidth = 1.2
    ctx.stroke()

    // 向室内挑出一截窄窗台，让窗框在缩小时仍有前后层次。
    p.box(cStart - 0.04, 0, cEnd - cStart + 0.08, 0.15, 2, pal.wallTop, pal.wallTrim, pal.wallRight, bot - 2)
  }

  /** 绘制左后外墙 (col = 0, row = 0..14) + 机房通风窗 + 休息区温馨壁画 */
  function drawBackWallColZero(pal, isNight) {
    const p0 = isoToScreen(0, 0)
    const p1 = isoToScreen(0, GRID_ROWS)
    const p0t = isoToScreen(-0.24, 0)
    const p1t = isoToScreen(-0.24, GRID_ROWS)

    // 墙正面
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y)
    ctx.lineTo(p1.x, p1.y)
    ctx.lineTo(p1.x, p1.y - WALL_H)
    ctx.lineTo(p0.x, p0.y - WALL_H)
    ctx.closePath()
    ctx.fillStyle = pal.wallRight
    ctx.fill()

    // 墙顶厚边
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y - WALL_H)
    ctx.lineTo(p1.x, p1.y - WALL_H)
    ctx.lineTo(p1t.x, p1t.y - WALL_H)
    ctx.lineTo(p0t.x, p0t.y - WALL_H)
    ctx.closePath()
    ctx.fillStyle = pal.wallTop
    ctx.fill()

    // 踢脚线
    ctx.beginPath()
    ctx.moveTo(p0.x, p0.y - 4)
    ctx.lineTo(p1.x, p1.y - 4)
    ctx.strokeStyle = pal.wallTrim
    ctx.lineWidth = 2
    ctx.stroke()

    // 左外墙两扇雪景窗（机房靠下 + 休息区壁炉旁）
    for (const [rs, re] of [[5.2, 6.7], [11.2, 13.0]]) {
      const a = isoToScreen(0, rs)
      const b = isoToScreen(0, re)
      ctx.beginPath()
      ctx.moveTo(a.x, a.y - 16)
      ctx.lineTo(b.x, b.y - 16)
      ctx.lineTo(b.x, b.y - 46)
      ctx.lineTo(a.x, a.y - 46)
      ctx.closePath()
      ctx.fillStyle = pal.windowSky
      ctx.fill()
      ctx.strokeStyle = isNight ? '#5d7298' : '#ffffff'
      ctx.lineWidth = 1.8
      ctx.stroke()

      const mid = isoToScreen(0, (rs + re) / 2)
      ctx.beginPath()
      ctx.moveTo(mid.x, mid.y - 16)
      ctx.lineTo(mid.x, mid.y - 46)
      ctx.strokeStyle = isNight ? 'rgba(134, 160, 204, 0.5)' : 'rgba(255, 255, 255, 0.85)'
      ctx.lineWidth = 1.1
      ctx.stroke()
    }
  }

  /** 构建所有需要按深度排序的立体物件（矮隔断墙 + 家具 + 猫猫） */
  function collectDrawableItems(pal) {
    const items = []
    const isNight = theme === 'night'
    const seated = new Map()
    let workingCount = 0
    for (const cat of cats.values()) {
      if (cat.state !== 'working') continue
      workingCount++
      if (!cat.path.length) seated.set(cat.deskIndex, cat)
    }

    // 1. 室内矮隔断墙（半高透视，既分清房间又完全不遮挡小猫！）
    const partH = 20
    const partitions = [
      // 机房与工坊之间
      [3.1, 0.2, 0.25, 3.2],
      [3.1, 5.1, 0.25, 1.9],
      // 上下分区主隔断（留 3 个宽敞门洞）
      [0.2, 7.1, 1.5, 0.25],
      [3.3, 7.1, 3.4, 0.25],
      [8.3, 7.1, 2.4, 0.25],
      [12.3, 7.1, 3.5, 0.25],
      // 休息区与议事厅之间
      [9.1, 7.4, 0.25, 1.3],
      [9.1, 10.1, 0.25, 1.2]
    ]
    for (const [c, r, w, d] of partitions) {
      items.push({
        depth: c + w / 2 + r + d / 2,
        draw: (p) => p.box(c, r, w, d, partH, pal.partitionTop, pal.partitionLeft, pal.partitionRight)
      })
    }

    // 2. 极光机房 · 3 座闪烁 LED 的服务器机柜
    for (let i = 0; i < 3; i++) {
      const r = 1.1 + i * 1.15
      items.push({
        depth: 0.9 + r + 0.5,
        draw: (p) => {
          p.shadow(0.94, r + 0.47, 24, 12)
          p.box(0.45, r, 0.9, 0.85, 38, '#2b3648', '#1f2937', '#111827')
          // 算力有新增时加速风扇。
          const fan = isoToScreen(0.6, r + 0.85)
          ctx.save()
          ctx.translate(fan.x + 4, fan.y - 19)
          ctx.scale(0.78, 1)
          ctx.rotate(clock * (clock < burstUntil ? 12 : workingCount + 1))
          ctx.fillStyle = '#527389'
          for (let blade = 0; blade < 3; blade++) {
            ctx.rotate(Math.PI * 2 / 3)
            ctx.fillRect(0, -1, 5, 2)
          }
          ctx.restore()
          // 动态 LED 指示灯（干活猫越多闪烁越欢快）
          const face = isoToScreen(1.35, r + 0.2)
          for (let row = 0; row < 5; row++) {
            const blink = Math.sin(clock * (clock < burstUntil ? 10 : workingCount > 0 ? 5.5 : 1.8) + i * 2 + row * 1.3) > 0
            ctx.fillStyle = blink ? (row % 2 === 0 ? '#34d399' : '#38bdf8') : '#334155'
            ctx.fillRect(face.x - 10, face.y - 31 + row * 5.5, 3, 2)
            ctx.fillStyle = !blink && workingCount > 0 ? '#fbbf24' : '#334155'
            ctx.fillRect(face.x - 5, face.y - 31 + row * 5.5, 3, 2)
          }
        }
      })
    }

    // 机房值守台
    items.push({
      depth: 1.5 + 5.5,
      draw: (p) => {
        p.box(0.9, 5.1, 1.1, 0.85, 13, pal.deskTop, pal.deskLeft, pal.deskRight)
        p.box(1.15, 5.2, 0.55, 0.22, 11, '#1e293b', '#0f172a', '#0f172a', 13)
        // 小屏幕冰青光
        const scr = isoToScreen(1.45, 5.45)
        ctx.fillStyle = '#38bdf8'
        ctx.fillRect(scr.x - 8, scr.y - 22, 12, 7)
      }
    })

    // 3. 代码工坊 · 实木书架
    items.push({
      depth: 5.2 + 0.4,
      draw: (p) => {
        p.shadow(5.4, 0.7, 33, 12)
        p.box(4.2, 0.2, 2.3, 0.55, 34, '#b78262', '#815840', '#614536')
        p.front(4.33, 0.75, 2.04, 3, 28, '#47372f')
        // 木隔板与错落的书脊跟随书架的透视。
        const bookColors = ['#6aa5a9', '#d59e61', '#bf7a78', '#9a96c1', '#d8c7a5']
        for (const shelf of [3, 17]) {
          p.front(4.3, 0.76, 2.1, shelf, 1.6, '#b18164')
          for (let book = 0; book < 8; book++) {
            p.front(4.41 + book * 0.23, 0.76, 0.18, shelf + 1.6, 6 + (book + shelf) % 4,
              bookColors[(book + shelf) % bookColors.length])
          }
        }
      }
    })

    // 4. 代码工坊 · 6 张带发光屏幕与椅子的工位
    WORK_DESKS.forEach((slot, idx) => {
      const [dc, dr] = slot.desk
      const [sc, sr] = slot.seat
      // 检查是否正有猫猫坐在这张工位敲代码
      const occupant = seated.get(idx)

      // 办公桌 + 发光显示器
      items.push({
        depth: dc + 0.6 + dr + 0.5,
        draw: (p) => {
          // 细桌腿托起桌板，显示器的支架、键盘和桌面留出可见间隙。
          p.shadow(dc + 0.65, dr + 0.48, 30, 12)
          for (const [c, r] of [[0.08, 0.08], [1.01, 0.08], [0.08, 0.64], [1.01, 0.64]]) {
            p.box(dc + c, dr + r, 0.14, 0.14, 11, pal.deskTop, pal.deskLeft, pal.deskRight)
          }
          p.box(dc, dr, 1.25, 0.85, 3, pal.deskTop, pal.deskLeft, pal.deskRight, 10)
          p.front(dc + 0.04, dr + 0.85, 1.17, 12.1, 0.75, 'rgba(255, 237, 208, 0.45)')
          p.box(dc + 0.45, dr + 0.24, 0.34, 0.31, 1, '#516477', '#334155', '#263242', 13)
          p.box(dc + 0.57, dr + 0.27, 0.1, 0.1, 5, '#64748b', '#42576c', '#283748', 14)
          p.box(dc + 0.24, dr + 0.18, 0.78, 0.09, 11, '#526277', '#253448', '#172435', 17)
          p.front(dc + 0.28, dr + 0.27, 0.7, 18, 9, occupant ? '#203e50' : '#172638')
          p.box(dc + 0.36, dr + 0.61, 0.52, 0.16, 0.9, '#dce4eb', '#8093a6', '#64748b', 13)
          p.diamond(dc + 0.39, dr + 0.66, 0.45, 0.032, '#91a3b2', null, 14)
          if (occupant) {
            const screen = isoToScreen(dc + 0.6, dr + 0.5)
            glow(screen.x, screen.y - 17, 32, 'rgba(108,233,255,0.29)')
            if (occupant.tired) {
              p.box(dc + 1, dr + 0.45, 0.18, 0.18, 5, '#814f38', '#fff1d2', '#ddbf9c', 13)
            }
            const prof = CAT_PROFILES[occupant.agentKind] || CAT_PROFILES.other
            const offset = Math.floor(clock * 6 + idx) % 3
            p.front(dc + 0.34, dr + 0.272, 0.42, 24 - offset * 2.3, 1.05, prof.badgeColor)
            p.front(dc + 0.34, dr + 0.272, 0.52, 25.9, 0.75, '#b9d8e5')
          }
        }
      })

      // 工位椅（位于桌子前方的 seat 格）
      items.push({
        depth: sc + 0.2 + sr + 0.15,
        draw: (p) => {
          p.shadow(sc + 0.49, sr + 0.45, 14, 7)
          p.box(sc + 0.28, sr + 0.31, 0.42, 0.32, 1.5, '#64748b', '#334155', '#273447')
          p.box(sc + 0.44, sr + 0.4, 0.12, 0.13, 6, '#64748b', '#425368', '#273447')
          p.box(sc + 0.22, sr + 0.15, 0.55, 0.55, 2.5, slot.chairColor, '#50627e', '#394860', 6)
          if (!occupant) {
            p.box(sc + 0.25, sr + 0.6, 0.48, 0.1, 7, slot.chairColor, '#566983', '#3f4c67', 8)
          }
        }
      })
    })

    // 5. 暖炉的石台、凹进的炉膛与木柴都画在朝向休息区的一侧。
    items.push({
      depth: 0.6 + 9.6,
      draw: (p) => {
        p.shadow(0.8, 9.71, 33, 15)
        p.box(0.12, 8.85, 1.28, 1.69, 3, '#a9928a', '#786968', '#615455')
        p.box(0.17, 8.98, 0.87, 1.43, 25, '#aa9590', '#796d70', '#897671', 3)
        p.box(0.12, 8.9, 0.98, 1.59, 3, '#c0a79a', '#957c75', '#806b65', 28)
        const flame = isoToScreen(1.2, 9.7)
        glow(flame.x, flame.y - 9, 38 + Math.sin(clock * 5) * 4, 'rgba(255,159,74,0.39)')
        const fp = isoToScreen(1.045, 9.12)
        ctx.save()
        ctx.transform(-1, 0.5, 0, 1, fp.x, fp.y)
        ctx.fillStyle = '#b39a8f'
        ctx.beginPath()
        ctx.roundRect(0, -24, 25, 21, [9, 9, 1, 1])
        ctx.fill()
        ctx.fillStyle = '#392b32'
        ctx.beginPath()
        ctx.roundRect(2, -21, 21, 18, [7, 7, 1, 1])
        ctx.fill()
        ctx.fillStyle = '#8d5643'
        ctx.beginPath()
        ctx.roundRect(5, -7, 15, 3, 1.5)
        ctx.fill()
        const flicker = Math.sin(clock * 10) * 1.9
        const fire = ctx.createLinearGradient(0, -18, 0, -5)
        fire.addColorStop(0, '#f87750')
        fire.addColorStop(1, '#ffe69c')
        ctx.fillStyle = fire
        ctx.beginPath()
        ctx.moveTo(7, -6)
        ctx.quadraticCurveTo(5, -13, 12, -18 - flicker)
        ctx.quadraticCurveTo(11, -13, 15, -12)
        ctx.quadraticCurveTo(16, -12, 17, -15 + flicker)
        ctx.quadraticCurveTo(23, -6, 15, -5)
        ctx.quadraticCurveTo(9, -4, 7, -6)
        ctx.fill()
        ctx.restore()
      }
    })

    // 暖色沙发由靠背、扶手和三块独立坐垫拼出轮廓。
    items.push({
      depth: 4.5 + 8.6,
      draw: (p) => {
        const seat = isNight ? '#ba7777' : '#db9489'
        const seam = isNight ? '#965964' : '#b86c66'
        const side = isNight ? '#774956' : '#a15e5d'
        p.shadow(4.48, 8.68, 47, 17)
        p.box(3.18, 8.43, 2.42, 0.6, 3, '#826352', '#725644', '#564137')
        p.box(3.1, 8.15, 2.6, 0.91, 6, seat, seam, side, 3)
        p.box(3.12, 8.15, 2.56, 0.24, 16, seat, seam, side, 5)
        for (let cushion = 0; cushion < 3; cushion++) {
          const c = 3.39 + cushion * 0.68
          p.front(c, 8.39, 0.62, 12, 6, seat)
          p.box(c, 8.42, 0.64, 0.56, 3, seat, seam, side, 9)
        }
        p.box(3.08, 8.35, 0.27, 0.67, 7, seat, seam, side, 9)
        p.box(5.43, 8.35, 0.27, 0.67, 7, seat, seam, side, 9)
        p.box(3.51, 8.43, 0.29, 0.23, 5, '#f1c78e', '#c79866', '#ad8055', 12)
        p.box(5.03, 8.45, 0.28, 0.22, 4, '#a9c7cd', '#789ca7', '#5d828f', 12)
      }
    })
    // 茶几单独参与遮挡排序，避免在后方沙发层盖住走动的猫。
    items.push({
      depth: 4.3 + 9.55,
      draw: (p) => {
        p.shadow(4.3, 9.55, 25, 10)
        for (const [c, r] of [[3.78, 9.32], [4.69, 9.32], [3.78, 9.68], [4.69, 9.68]]) {
          p.box(c, r, 0.1, 0.1, 6, '#d3ae8e', '#a88369', '#866754')
        }
        p.box(3.7, 9.25, 1.2, 0.6, 2.5, '#e1bfa0', '#bd967c', '#9e7962', 6)
        p.box(4.47, 9.47, 0.26, 0.21, 1.4, '#9acfc8', '#77aaa5', '#608e8a', 8.5)
      }
    })

    // 休息区 · 祖母绿台球/毛线球游戏桌
    items.push({
      depth: 5.2 + 11.4,
      draw: (p) => {
        p.shadow(5.3, 11.55, 43, 16)
        for (const [c, r] of [[4.35, 11.03], [6.08, 11.03], [4.35, 11.79], [6.08, 11.79]]) {
          p.box(c, r, 0.18, 0.18, 8, '#947660', '#6c4f3d', '#4f382a')
        }
        p.box(4.2, 10.9, 2.2, 1.2, 4, '#91755f', '#6c4f3d', '#4f382a', 7)
        p.diamond(4.34, 11.04, 1.92, 0.92, isNight ? '#326962' : '#488c7e', null, 11)
        // 桌上的几颗彩色毛线球/台球
        const b1 = isoToScreen(5.0, 11.4)
        const b2 = isoToScreen(5.6, 11.5)
        ctx.fillStyle = '#fde047'
        ctx.beginPath()
        ctx.arc(b1.x, b1.y - 12, 2.3, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#f43f5e'
        ctx.beginPath()
        ctx.arc(b2.x, b2.y - 12, 2.3, 0, Math.PI * 2)
        ctx.fill()
      }
    })

    // 休息区 · 原木双层猫爬架
    items.push({
      depth: 1.1 + 12.2,
      draw: (p) => {
        p.box(0.8, 11.9, 0.8, 0.8, 4, '#ddb892', '#b08968', '#9c6644')
        p.box(1.1, 12.2, 0.22, 0.22, 22, '#e6ccb2', '#c8a98a', '#ab8b6c', 4)
        p.box(0.85, 11.95, 0.75, 0.75, 4, '#f3d5b5', '#c8a98a', '#a68262', 24)
      }
    })

    // 6. 求助议事厅的通透桌架与前后两排座椅。
    items.push({
      depth: 12.6 + 9.8,
      draw: (p) => {
        p.shadow(12.9, 9.83, 53, 22)
        const drawBench = (c, r, back) => {
          p.box(c + 0.085, r + 0.06, 0.34, 0.3, 5, '#668596', '#4b677b', '#3b536b')
          p.box(c, r, 0.52, 0.45, 2.5, '#8bb5cd', '#5f89a6', '#4a728e', 5)
          p.box(c, r + back, 0.52, 0.1, 4.5, '#9ac1d6', '#688caa', '#54758e', 7.5)
        }
        drawBench(12.2, 8.2, 0)
        drawBench(13.2, 8.2, 0)
        for (const [c, r] of [[11.95, 9.07], [13.66, 9.07], [11.95, 10.24], [13.66, 10.24]]) {
          p.box(c, r, 0.17, 0.17, 10, '#b3c9d5', '#7893a7', '#5d788e')
        }
        p.box(11.8, 8.9, 2.2, 1.7, 3, isNight ? '#b0cbda' : '#eef5fa', '#a1b8c9', '#7e99ad', 9)
        p.diamond(12.25, 9.35, 1.3, 0.8, isNight ? '#81aebe' : '#b6dbde', null, 12)
        p.box(12.87, 9.66, 0.26, 0.2, 1.6, '#568996', '#447582', '#396573', 12)
        drawBench(12.2, 10.75, 0.35)
        drawBench(13.2, 10.75, 0.35)
      }
    })
    // 议事厅矮墙边的立式进度白板（正面朝向观众，不遮挡会议桌）
    items.push({
      depth: 13.8 + 7.5,
      draw: (p) => {
        p.box(13.2, 7.35, 1.8, 0.18, 22, '#94a3b8', '#e2edf8', '#cbd5e1', 5)
        const a = isoToScreen(13.3, 7.53)
        const b = isoToScreen(14.9, 7.53)
        ctx.beginPath()
        ctx.moveTo(a.x, a.y - 11)
        ctx.lineTo((a.x + b.x) / 2, (a.y + b.y) / 2 - 19)
        ctx.lineTo(b.x, b.y - 16)
        ctx.strokeStyle = '#14b8a6'
        ctx.lineWidth = 1.8
        ctx.stroke()
      }
    })

    // 7. 小鱼干茶水间 · 复古双门白冰箱（带门缝、银把手与萌猫磁贴）+ 精雕热可可咖啡吧台
    items.push({
      depth: 8.5 + 13.1,
      draw: (p) => {
        // 冰箱主体
        p.shadow(8.55, 13.05, 26, 11)
        p.box(8.05, 12.55, 0.85, 0.82, 30, '#f8fafc', '#d5e0ec', '#b8c7d9')
        // 冰箱双门分割线与银色竖把手（右前侧面）
        const fTop = isoToScreen(8.9, 12.55)
        const fBot = isoToScreen(8.9, 13.37)
        ctx.save()
        ctx.strokeStyle = '#94a3b8'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(fTop.x, fTop.y - 12)
        ctx.lineTo(fBot.x, fBot.y - 12)
        ctx.stroke()
        // 上下两枚银色小把手
        ctx.strokeStyle = '#64748b'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(fBot.x - 4, fBot.y - 24)
        ctx.lineTo(fBot.x - 4, fBot.y - 15)
        ctx.moveTo(fBot.x - 4, fBot.y - 9)
        ctx.lineTo(fBot.x - 4, fBot.y - 4)
        ctx.stroke()
        // 门上两枚彩色便利贴/磁贴
        ctx.fillStyle = '#38bdf8'
        ctx.fillRect(fTop.x - 9, fTop.y - 23, 3.2, 3.2)
        ctx.fillStyle = '#f59e0b'
        ctx.fillRect(fTop.x - 5, fTop.y - 19, 3, 2.6)
        ctx.restore()

        // 吧台桌（往边缘贴齐，给前方留出充裕站位）
        p.shadow(10.05, 13.14, 34, 10)
        p.box(9.21, 12.78, 1.63, 0.64, 11, '#d6bbb0', '#b1988d', '#8e716c')
        p.box(9.15, 12.75, 1.75, 0.72, 2, '#f3e8d8', '#d2c2ad', '#b2a08b', 11)
        p.front(9.32, 13.423, 0.64, 2, 7, '#a28980')
        p.front(10.08, 13.423, 0.64, 2, 7, '#a28980')
        p.front(9.71, 13.425, 0.12, 6.8, 0.9, '#d5bba8')
        p.front(10.59, 13.425, 0.12, 6.8, 0.9, '#d5bba8')
        // 精雕热可可咖啡机（带指示灯与杯托）
        p.box(9.35, 12.88, 0.48, 0.46, 9.5, '#475569', '#334155', '#1e293b', 13)
        const cm = isoToScreen(9.83, 13.15)
        ctx.save()
        // 指示小灯（暖绿 + 暖橘）
        ctx.fillStyle = '#34d399'
        ctx.fillRect(cm.x - 6, cm.y - 20, 2, 2)
        ctx.fillStyle = '#fbbf24'
        ctx.fillRect(cm.x - 3, cm.y - 20, 2, 2)
        // 小奶白热可可杯
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(cm.x - 5.5, cm.y - 15.5, 4, 3.5)
        // 盘子里的小鱼干点心
        const tray = isoToScreen(10.35, 13.05)
        ctx.fillStyle = '#fef3c7'
        ctx.beginPath()
        ctx.ellipse(tray.x, tray.y - 13.5, 5.5, 3, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#f59e0b'
        ctx.fillRect(tray.x - 2.5, tray.y - 14.3, 5, 1.6)

        // 咖啡机上方袅袅热气
        const st = isoToScreen(9.6, 13.1)
        const rise = (clock * 12) % 10
        ctx.strokeStyle = 'rgba(255,255,255,0.65)'
        ctx.lineWidth = 1.2
        ctx.beginPath()
        ctx.moveTo(st.x, st.y - 24 - rise)
        ctx.quadraticCurveTo(st.x + 3, st.y - 28 - rise, st.x - 1, st.y - 32 - rise)
        ctx.stroke()
        ctx.restore()
      }
    })

    // 8. 室内绿植盆栽点缀
    const plants = [
      [3.6, 0.5],
      [14.7, 0.6],
      [2.6, 6.4],
      [7.8, 12.6],
      [14.6, 12.4]
    ]
    for (const [pc, pr] of plants) {
      items.push({
        depth: pc + pr + 0.5,
        draw: (p) => {
          p.shadow(pc + 0.29, pr + 0.3, 15, 7)
          p.box(pc + 0.06, pr + 0.06, 0.4, 0.4, 6, '#bb8971', '#a16d55', '#855441')
          p.box(pc, pr, 0.52, 0.52, 2.5, '#d19a7d', '#b58266', '#9d6d58', 6)
          p.diamond(pc + 0.09, pr + 0.09, 0.34, 0.34, '#6a574f', null, 8.6)
          const { x, y } = isoToScreen(pc + 0.26, pr + 0.26)
          const leaves = [[-5.1, -14.2, -0.93, '#4a906f'], [4.8, -15.8, 0.9, '#397d66'],
            [0.4, -20.2, 0.22, '#71a983'], [-4.5, -19.5, -0.78, '#589a78'], [5, -11.6, 1.2, '#639e78']]
          for (const [dx, dy, angle, color] of leaves) {
            ctx.fillStyle = color
            ctx.beginPath()
            ctx.ellipse(x + dx, y + dy, 3.2, 6, angle, 0, Math.PI * 2)
            ctx.fill()
          }
        }
      })
    }

    // 9. 所有场内萌猫打工人！
    for (const cat of cats.values()) {
      items.push({
        depth: cat.col + cat.row + 0.65,
        draw: (p) => drawCatCharacter(cat, p)
      })
    }

    items.sort((a, b) => a.depth - b.depth)
    return items
  }

  /** 近景柔光采用局部渐变，节能档跳过额外光晕。 */
  function glow(x, y, radius, color) {
    if (quality === 'eco') return
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius)
    gradient.addColorStop(0, color)
    gradient.addColorStop(1, 'transparent')
    ctx.fillStyle = gradient
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
  }

  /** 绘制一只活灵活现的 2.5D 萌猫打工人（支持走动、敲代码、举爪招手、打盹、喝热可可） */
  function drawCatCharacter(cat, painter) {
    const prof = CAT_PROFILES[cat.agentKind] || CAT_PROFILES.other
    const pos = isoToScreen(cat.col, cat.row)
    const isMoving = cat.path.length > 0
    const isWorking = cat.state === 'working' && !isMoving
    const isAttention = (cat.state === 'waiting' || cat.state === 'blocked') && !isMoving
    const isNapping = cat.state === 'done' && !isMoving && cat.activity === 'napping'
    const isCoffee = cat.state === 'done' && !isMoving && cat.activity === 'coffee'
    const isSelected = cat.id === selectedAgentId
    const isHovered = cat.id === hoveredAgentId
    const isProjectHighlighted = highlightedCats?.has(cat.id) || (highlightedProjectId && cat.projectId === highlightedProjectId)

    // 身体自然律动（迈步起伏 / 打字轻颤 / 慢呼吸）
    const bounce = isMoving
      ? Math.abs(Math.sin(clock * 12 + cat.blinkOffset)) * 4.5
      : isWorking
        ? Math.sin(clock * 14 + cat.blinkOffset) * 1.1
        : Math.sin(clock * 2.4 + cat.blinkOffset) * 0.9

    const x = pos.x
    const y = pos.y - bounce - (cat.joyUntil > clock ? Math.abs(Math.sin((cat.joyUntil - clock) * Math.PI * 2)) * 7 : 0)

    // 记录命中区域供鼠标悬停/点击
    hitTargets.push({
      id: cat.id,
      x,
      y: y - (isNapping ? 9 : 19),
      radius: isNapping ? 19 : 23
    })

    ctx.save()

    // 只降低非成员的绘制亮度，保持猫猫在原工位继续工作。
    if (highlightedCats && !highlightedCats.has(cat.id) && !isHovered) ctx.globalAlpha *= 0.3

    // 选中 / 悬停 / 项目高亮脚下光环
    if (isSelected || isHovered || isProjectHighlighted || isAttention) {
      ctx.save()
      ctx.translate(pos.x, pos.y + 1)
      ctx.scale(1, 0.5)
      ctx.beginPath()
      ctx.arc(0, 0, isSelected ? 18 : 15, 0, Math.PI * 2)
      ctx.strokeStyle = isAttention
        ? '#f59e0b'
        : isSelected
          ? '#5ce0c8'
          : 'rgba(125, 211, 252, 0.75)'
      ctx.lineWidth = isSelected ? 2.6 : 1.8
      ctx.stroke()
      ctx.restore()
    }

    // 尾巴从身体侧后方绕出，近侧爪子最后落笔，形成前后关系。
    painter.shadow(cat.col, cat.row, isNapping ? 18 : 14, 6, 0.38)
    const direction = cat.facing
    const tailWag = Math.sin(clock * (isNapping ? 1.8 : 4) + cat.blinkOffset)
    ctx.translate(x, y)
    ctx.lineCap = 'round'
    ctx.strokeStyle = prof.furShade
    ctx.lineWidth = prof.accessory === 'scarf' ? 6.2 : 4.9
    ctx.beginPath()
    ctx.moveTo(-direction * 6, -5)
    if (isNapping) {
      ctx.bezierCurveTo(-direction * 19, -9, -direction * 17, 3, -direction * 7, -0.5)
    } else {
      ctx.bezierCurveTo(-direction * 15, -3, -direction * 20, -8 + tailWag, -direction * 16, -14 + tailWag * 3)
    }
    ctx.stroke()
    ctx.strokeStyle = prof.ear
    ctx.lineWidth *= 0.63
    ctx.beginPath()
    if (isNapping) {
      ctx.moveTo(-direction * 12, 0)
      ctx.quadraticCurveTo(-direction * 10, 1, -direction * 7, -0.5)
    } else {
      ctx.moveTo(-direction * 16.9, -9 + tailWag)
      ctx.quadraticCurveTo(-direction * 18, -11 + tailWag, -direction * 16, -14 + tailWag * 3)
    }
    ctx.stroke()

    if (isNapping) {
      // 蜷睡时压低身子，侧头枕在前爪上，品种花色仍然可见。
      furOval(-direction * 3.3, -6.6, 12.8, 7.1, prof)
      furOval(direction * 7, -1.8, 5.3, 2.6, prof)
      drawCatHead(direction * 5.7, -10, 0.82, direction, cat.agentKind, prof, true)
      if (prof.accessory === 'scarf') {
        ctx.strokeStyle = prof.accent
        ctx.lineWidth = 2.6
        ctx.beginPath()
        ctx.moveTo(direction * 0.7, -2.8)
        ctx.quadraticCurveTo(direction * 3.4, -1.4, direction * 5.1, -2.5)
        ctx.stroke()
      }

      if (cat.isLeader) drawLeaderBow(direction * 2, -3, 0.76)
      const drift = (clock * 9 + cat.blinkOffset * 4) % 16
      ctx.fillStyle = theme === 'night' ? '#aebcd3' : '#61728b'
      ctx.font = '700 8px ui-monospace, sans-serif'
      ctx.fillText('z', direction * 13, -18 - drift * 0.7)
    } else {
      // 小步交替、坐姿前倾和单爪抬起共用身体比例。
      const step = isMoving ? Math.sin(clock * 15 + cat.blinkOffset) * 1.8 : 0
      const headX = isMoving || isWorking ? direction * 2 : direction * 0.8
      const stretch = !isMoving && cat.activity === 'stretch' ? 3 + Math.sin(clock * 2) * 3 : 0
      const headY = isWorking ? cat.tired ? -20 : -22 : -24 + stretch
      furOval(-direction * 1.3, -8.6, 8.7, isWorking ? 7.6 : 8.6, prof)
      ctx.fillStyle = prof.accessory === 'visor' ? '#596578' : 'rgba(255, 251, 244, 0.52)'
      ctx.beginPath()
      ctx.ellipse(direction * 1.2, -8.3, 5.4, 6, direction * 0.17, 0, Math.PI * 2)
      ctx.fill()
      furOval(-direction * 4.8, -1.1 + step, 3.4, 2.45, prof)
      furOval(direction * 4.7, -1.1 - step, 3.6, 2.6, prof)

      if (isWorking) {
        const tap = Math.sin(clock * 22 + cat.blinkOffset) * 1.9
        furOval(direction * 6.2, -9 + tap, 3.25, 2.5, prof)
        furOval(direction * 10.2, -7.1 - tap, 3.05, 2.25, prof)
      } else if (isAttention || (!isMoving && cat.activity === 'wave')) {
        const wave = Math.sin(clock * 10) * 2.1
        ctx.strokeStyle = prof.furShade
        ctx.lineWidth = 4.6
        ctx.beginPath()
        ctx.moveTo(direction * 6, -9)
        ctx.quadraticCurveTo(direction * 11, -13, direction * 12, -20 + wave)
        ctx.stroke()
        furOval(direction * 12, -20 + wave, 3.6, 4.3, prof)
        ctx.fillStyle = '#d8889f'
        ctx.beginPath()
        ctx.ellipse(direction * 12, -19.4 + wave, 1.75, 1.2, 0, 0, Math.PI * 2)
        for (let toe = -1; toe <= 1; toe++) {
          const toeX = direction * 12 + toe * 1.2
          ctx.moveTo(toeX + 0.44, -21.2 + wave)
          ctx.arc(toeX, -21.2 + wave, 0.44, 0, Math.PI * 2)
        }
        ctx.fill()
      } else if (isCoffee) {
        const cupX = direction * 10
        furOval(cupX - direction * 2.5, -7, 3.5, 2.8, prof)
        ctx.fillStyle = '#eaf2f1'
        ctx.beginPath()
        ctx.roundRect(cupX - 2.5, -13, 5, 6.5, [0.6, 0.6, 1.9, 1.9])
        ctx.fill()
        ctx.strokeStyle = '#c3d6da'
        ctx.lineWidth = 0.9
        ctx.beginPath()
        ctx.arc(cupX + 2.5, -10.8, 1.5, -Math.PI / 2, Math.PI / 2)
        ctx.stroke()
        ctx.fillStyle = '#855947'
        ctx.beginPath()
        ctx.ellipse(cupX, -13, 2.4, 0.85, 0, 0, Math.PI * 2)
        ctx.fill()
      }

      const blink = Math.sin(clock * 0.9 + cat.blinkOffset) > 0.97
      drawCatHead(headX, headY, 1, direction, cat.agentKind, prof, blink)
      if (cat.isLeader) drawLeaderBow(headX, headY + 9, 1)
      else drawCatAccessory(headX, headY, headY + 23.5, prof)
      if (isWorking) glow(headX + 7, headY + 3, 13, 'rgba(124,235,255,0.25)')
      if (cat.fedUntil > performance.now()) {
        ctx.fillStyle = '#ffc465'
        ctx.beginPath()
        ctx.ellipse(8, -11, 5, 2.2, 0, 0, Math.PI * 2)
        ctx.moveTo(11, -11)
        ctx.lineTo(16, -14)
        ctx.lineTo(16, -8)
        ctx.fill()
      }
    }

    // 脚下名牌与头顶气泡统一延迟到顶层绘制，避免被隔断墙或家具遮挡
    ctx.restore()
  }

  /** 在所有立体家具和猫猫之上绘制清晰名牌与气泡（永远不被墙体或吧台啃字） */
  function drawAllCatOverlays() {
    const now = performance.now()
    const sortedCats = [...cats.values()].sort((a, b) => a.col + a.row - (b.col + b.row))
    for (const cat of sortedCats) {
      const prof = CAT_PROFILES[cat.agentKind] || CAT_PROFILES.other
      const pos = isoToScreen(cat.col, cat.row)
      const isMoving = cat.path.length > 0
      const isWorking = cat.state === 'working' && !isMoving
      const isAttention = (cat.state === 'waiting' || cat.state === 'blocked') && !isMoving
      const isHovered = cat.id === hoveredAgentId
      const isSelected = cat.id === selectedAgentId

      if (highlightedCats && !highlightedCats.has(cat.id) && !isHovered && !isAttention) continue
      // 拥挤时为角色让出空间，只给当前关注的猫显示完整浮层。
      if (cat.isLeader || cats.size <= 8 || isSelected || isHovered || isAttention) {
        // 地毯与前排睡垫交错，后排长名牌靠右避开前排猫脸。
        const offset = cat.isLeader && cat.activity === 'napping' && cat.idleSpotIndex === 0 ? 24 : 0
        drawCatNameplate(cat, pos.x + offset, pos.y + 13, prof)
      }

      if (cat.bubbleText && now < cat.bubbleUntil) {
        drawSpeechBubble(pos.x, pos.y - 48, cat.bubbleText, cat.bubbleTone)
      } else if (isAttention && (cats.size <= 8 || isSelected || isHovered)) {
        drawSpeechBubble(pos.x, pos.y - 48, '等你批示 🐾', 'attention')
      } else if (isWorking && (isHovered || isSelected)) {
        const tip = cat.taskTitle ? cat.taskTitle.slice(0, 16) : '专注敲代码中…'
        drawSpeechBubble(pos.x, pos.y - 48, tip, 'working')
      }
    }
  }

  // 预先解析共用轮廓，动画帧只改变姿态和着色。
  const headShape = new Path2D(CAT_HEAD)
  const fluffyHead = new Path2D(CAT_FLUFF)
  const earShape = new Path2D(CAT_EAR)
  const innerEarShape = new Path2D(CAT_EAR_INNER)
  const muzzleShape = new Path2D(CAT_MUZZLE)
  const coatShapes = new Map(Object.entries(CAT_COATS).map(([kind, marks]) => [
    kind, marks.map(([path, color]) => [new Path2D(path), color])
  ]))

  /** 用同方向的柔光为身体、脚爪及面部统一塑形。 */
  function furLight(x, y, radius, prof) {
    const light = ctx.createLinearGradient(x - radius, y - radius, x + radius, y + radius)
    light.addColorStop(0, prof.fur)
    light.addColorStop(0.48, prof.fur)
    light.addColorStop(1, prof.furShade)
    return light
  }

  function furOval(x, y, rx, ry, prof) {
    ctx.fillStyle = furLight(x, y, ry, prof)
    ctx.strokeStyle = prof.furShade
    ctx.lineWidth = 0.8
    ctx.beginPath()
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  }

  /** 从耳背到眼睛逐层上色，小面积高光和鼻口表现近侧面。 */
  function drawCatHead(x, y, scale, facing, kind, prof, eyesClosed) {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(scale * facing, scale)
    ctx.fillStyle = prof.ear
    ctx.fill(earShape)
    ctx.fillStyle = prof.earInner
    ctx.fill(innerEarShape)
    const head = prof.accessory === 'scarf' ? fluffyHead : headShape
    ctx.fillStyle = furLight(0, 0, 10, prof)
    ctx.fill(head)
    ctx.strokeStyle = prof.furShade
    ctx.lineWidth = 0.85
    ctx.stroke(head)
    for (const [shape, color] of coatShapes.get(kind) || []) {
      ctx.fillStyle = color
      ctx.fill(shape)
    }
    ctx.fillStyle = prof.accessory === 'visor' ? '#687382' : '#fff7ee'
    ctx.fill(muzzleShape)

    const eyeLine = prof.accessory === 'visor' ? '#e0f5f5' : '#433d49'
    for (const eyeX of [-4.1, 4.1]) {
      ctx.beginPath()
      if (eyesClosed) {
        ctx.strokeStyle = eyeLine
        ctx.lineWidth = 1
        ctx.moveTo(eyeX - 1.6, -0.5)
        ctx.quadraticCurveTo(eyeX, 1.1, eyeX + 1.6, -0.5)
        ctx.stroke()
      } else {
        ctx.ellipse(eyeX, -1, 1.95, 2.25, 0, 0, Math.PI * 2)
        ctx.fillStyle = prof.eye
        ctx.fill()
        ctx.beginPath()
        ctx.ellipse(eyeX + 0.1, -0.9, 0.85, 1.42, 0, 0, Math.PI * 2)
        ctx.fillStyle = '#202d40'
        ctx.fill()
        ctx.beginPath()
        ctx.arc(eyeX - 0.55, -1.75, 0.65, 0, Math.PI * 2)
        ctx.fillStyle = '#ffffff'
        ctx.fill()
      }
    }
    ctx.fillStyle = '#aa6478'
    ctx.beginPath()
    ctx.moveTo(-1.45, 1.25)
    ctx.lineTo(1.45, 1.25)
    ctx.quadraticCurveTo(0.8, 3.1, 0, 2.8)
    ctx.quadraticCurveTo(-0.8, 3.1, -1.45, 1.25)
    ctx.fill()
    ctx.strokeStyle = '#7e5964'
    ctx.lineWidth = 0.6
    ctx.beginPath()
    ctx.moveTo(0, 2.75)
    ctx.lineTo(0, 3.65)
    ctx.quadraticCurveTo(-1.25, 4.9, -2.5, 3.95)
    ctx.moveTo(0, 3.65)
    ctx.quadraticCurveTo(1.25, 4.9, 2.5, 3.95)
    ctx.stroke()
    ctx.strokeStyle = prof.accessory === 'visor' ? '#a2aebd' : '#947d83'
    ctx.beginPath()
    ctx.moveTo(5.5, 2.8)
    ctx.lineTo(8.3, 1.9)
    ctx.moveTo(5.5, 4)
    ctx.lineTo(8.3, 4.3)
    ctx.stroke()
    ctx.restore()
  }

  /** 绘制猫咪专属装扮（冰蓝围巾、极客眼镜、蝴蝶结、赛博护目镜等） */
  // 琥珀色双翼领结与深蓝宝石扣，睡姿缩小到前爪上方。
  function drawLeaderBow(x, y, scale) {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(scale, scale)
    ctx.lineWidth = 0.9
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#874316'
    ctx.fillStyle = '#ffc44f'
    for (const side of [-1, 1]) {
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.lineTo(side * 5, -2.8)
      ctx.quadraticCurveTo(side * 6, 0, side * 5, 2.8)
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
    }
    ctx.fillStyle = '#17355b'
    ctx.beginPath()
    ctx.arc(0, 0, 1.8, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  function drawCatAccessory(x, headY, bodyY, prof) {
    if (prof.accessory === 'scarf') {
      ctx.fillStyle = prof.accent
      ctx.beginPath()
      ctx.roundRect(x - 7.5, bodyY - 15.8, 15, 3.6, 1.8)
      ctx.fill()
      ctx.fillRect(x + 2.2, bodyY - 14.2, 3.2, 5.2)
      ctx.fillStyle = '#e0f7ff'
      ctx.beginPath()
      ctx.arc(x, bodyY - 11.8, 1.4, 0, Math.PI * 2)
      ctx.fill()
    } else if (prof.accessory === 'glasses') {
      ctx.strokeStyle = '#1e293b'
      ctx.lineWidth = 1.2
      ctx.strokeRect(x - 6.2, headY - 2.6, 4.8, 3.8)
      ctx.strokeRect(x + 1.4, headY - 2.6, 4.8, 3.8)
      ctx.beginPath()
      ctx.moveTo(x - 1.4, headY - 0.8)
      ctx.lineTo(x + 1.4, headY - 0.8)
      ctx.stroke()
      // 小蓝领带
      ctx.fillStyle = prof.accent
      ctx.beginPath()
      ctx.moveTo(x, bodyY - 14)
      ctx.lineTo(x - 1.8, bodyY - 9)
      ctx.lineTo(x + 1.8, bodyY - 9)
      ctx.closePath()
      ctx.fill()
    } else if (prof.accessory === 'bowtie') {
      ctx.fillStyle = prof.accent
      ctx.beginPath()
      ctx.moveTo(x, bodyY - 14)
      ctx.lineTo(x - 4.2, bodyY - 16)
      ctx.lineTo(x - 4.2, bodyY - 12)
      ctx.closePath()
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(x, bodyY - 14)
      ctx.lineTo(x + 4.2, bodyY - 16)
      ctx.lineTo(x + 4.2, bodyY - 12)
      ctx.closePath()
      ctx.fill()
    } else if (prof.accessory === 'visor') {
      ctx.fillStyle = prof.accent
      ctx.beginPath()
      ctx.roundRect(x - 6.6, headY - 2.3, 13.2, 3.4, 1.7)
      ctx.fill()
    } else if (prof.accessory === 'starclip') {
      ctx.fillStyle = '#fde68a'
      ctx.beginPath()
      ctx.arc(x + 5.8, headY - 5.5, 2.2, 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.fillStyle = prof.accent
      ctx.beginPath()
      ctx.moveTo(x - 5, bodyY - 15)
      ctx.lineTo(x + 5, bodyY - 15)
      ctx.lineTo(x, bodyY - 10.5)
      ctx.closePath()
      ctx.fill()
    }
  }

  /** 绘制猫猫脚下简洁名牌 */
  function drawCatNameplate(cat, cx, cy, prof) {
    const label = cat.nameplate
    const isNight = theme === 'night'
    ctx.save()
    ctx.font = '700 9px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
    const tw = ctx.measureText(label).width
    const pw = tw + 16
    const ph = 14
    ctx.fillStyle = isNight ? 'rgba(9, 15, 28, 0.86)' : 'rgba(252, 254, 255, 0.92)'
    ctx.strokeStyle =
      cat.state === 'waiting' || cat.state === 'blocked'
        ? '#f59e0b'
        : cat.state === 'working'
          ? prof.badgeColor
          : isNight
            ? 'rgba(148, 163, 184, 0.32)'
            : 'rgba(51, 65, 85, 0.2)'
    ctx.lineWidth = 1
    ctx.beginPath()
    if (cat.isLeader) {
      ctx.fillStyle = '#493224'
      ctx.strokeStyle = '#ffcd68'
    }
    ctx.roundRect(cx - pw / 2, cy - ph / 2, pw, ph, 4)
    ctx.fill()
    ctx.stroke()

    // 左侧小状态灯
    ctx.fillStyle =
      cat.state === 'waiting' || cat.state === 'blocked'
        ? '#f59e0b'
        : cat.state === 'working'
          ? '#34d399'
          : '#94a3b8'
    ctx.beginPath()
    ctx.arc(cx - pw / 2 + 6, cy, 2.3, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = cat.isLeader ? '#ffe1a0' : isNight ? '#eef6ff' : '#132537'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, cx - pw / 2 + 11, cy + 0.5)
    ctx.restore()
  }

  /** 绘制猫猫头顶温柔气泡 */
  function drawSpeechBubble(cx, cy, text, tone) {
    const isNight = theme === 'night'
    ctx.save()
    ctx.font = '600 9.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
    const clipped = text.length > 22 ? `${text.slice(0, 21)}…` : text
    const tw = ctx.measureText(clipped).width
    const pw = tw + 16
    const ph = 19
    const bx = cx - pw / 2
    const by = cy - ph

    ctx.fillStyle =
      tone === 'attention'
        ? isNight
          ? 'rgba(54, 34, 12, 0.94)'
          : 'rgba(255, 248, 235, 0.96)'
        : isNight
          ? 'rgba(16, 28, 52, 0.92)'
          : 'rgba(255, 255, 255, 0.95)'
    ctx.strokeStyle =
      tone === 'attention'
        ? '#f59e0b'
        : tone === 'celebrate' || tone === 'working'
          ? '#5ce0c8'
          : isNight
            ? 'rgba(148, 188, 232, 0.45)'
            : 'rgba(20, 143, 138, 0.35)'
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.roundRect(bx, by, pw, ph, 8)
    ctx.fill()
    ctx.stroke()

    ctx.fillStyle =
      tone === 'attention'
        ? isNight
          ? '#fde68a'
          : '#9a3412'
        : isNight
          ? '#eef6ff'
          : '#132537'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(clipped, cx, by + ph / 2 + 0.5)
    ctx.restore()
  }

  /** 每帧仿真更新：小猫沿路径平滑行走 + 闲置猫猫定时自主换区摸鱼 */
  function updateSimulation(dt) {
    const now = performance.now()
    if (now > nextEventAt && !reduceMotion.matches && quality !== 'eco') {
      nextEventAt = now + 45000 + Math.random() * 60000
      meteorAt = clock
      const idle = [...cats.values()].find(c => c.state === 'done' && c.bubbleUntil < now)
      if (idle) triggerCatBubble(idle.id, '快看，流星！', 'calm', 2200)
    }
    const wallTime = Date.now()
    const walkSpeed = 2.6 // 格 / 秒

    for (const cat of cats.values()) {
      cat.tired = cat.state === 'working' && wallTime - cat.stateStartedAt >= 1800000
      if (cat.path.length > 0) {
        const next = cat.path[0]
        const dx = next.col - cat.col
        const dy = next.row - cat.row
        const dist = Math.hypot(dx, dy)
        const step = walkSpeed * dt
        if (Math.abs(dx - dy) > 0.02) {
          cat.facing = dx - dy >= 0 ? 1 : -1
        }
        if (dist <= step) {
          cat.col = next.col
          cat.row = next.row
          cat.path.shift()
        } else {
          cat.col += (dx / dist) * step
          cat.row += (dy / dist) * step
        }
      } else if (cat.state === 'done' && now >= cat.nextRoamAt && !reduceMotion.matches) {
        if (outside) {
          // 天台休息猫在篝火软垫、观星台、汤池边与热可可吧台之间惬意漫步
          cat.nextRoamAt = now + 15000 + Math.random() * 12000
          const candidates = TERRACE_SPOTS.slice().sort(() => Math.random() - 0.5)
          const target = candidates.find(({ pos: [c, r] }) =>
            [...cats.values()].every(other => Math.hypot((other.path.at(-1)?.col ?? other.col) - c, (other.path.at(-1)?.row ?? other.row) - r) > 1.65))
          if (target) {
            cat.activity = target.act === 'lounge' && Math.random() > 0.5 ? (Math.random() > 0.5 ? 'wave' : 'stretch') : target.act
            cat.path = [{ col: target.pos[0], row: target.pos[1] }]
          }
          continue
        }
        roam(cat, cats, now, triggerCatBubble)
      }
    }

    // 镜头平滑阻尼跟随
    const ease = Math.min(1, dt * 9)
    camera.x += (camera.targetX - camera.x) * ease
    camera.y += (camera.targetY - camera.y) * ease
    camera.scale += (camera.targetScale - camera.scale) * ease

    // 互动星芒粒子物理衰减
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i]
      s.x += s.vx * stepFactor
      s.y += s.vy * stepFactor
      s.vy += 0.03 * stepFactor
      s.life -= s.decay * stepFactor
      if (s.life <= 0) sparks.splice(i, 1)
    }
  }

  /** 绘制背景昼夜渐变 + 极夜极光幕布 + 飘雪环境粒子 */
  function drawBackdropAtmosphere(pal) {
    const grad = ctx.createLinearGradient(0, 0, 0, height)
    grad.addColorStop(0, pal.bgTop)
    if (phase === 'dusk' || phase === 'dawn') grad.addColorStop(0.45, phase === 'dusk' ? '#f6b59e' : '#ffe6cb')
    grad.addColorStop(1, phase === 'late' ? '#050a16' : pal.bgBottom)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, width, height)

    // 极夜顶部柔和极光光带
    if (clock - meteorAt < 1.6) {
      const x = width * (0.22 + 0.44 * (clock - meteorAt))
      const y = height * (0.1 + 0.15 * (clock - meteorAt))
      ctx.strokeStyle = theme === 'night' ? '#ffeabd' : '#e8a952'
      ctx.beginPath()
      ctx.moveTo(x - 55, y - 18)
      ctx.lineTo(x, y)
      ctx.stroke()
    }
    if (theme === 'night' || snowMode === 'aurora') {
      ctx.save()
      const shift = Math.sin(clock * 0.35) * 35
      const aurora = ctx.createRadialGradient(width * 0.52 + shift, height * 0.14, 10, width * 0.5, height * 0.18, width * 0.55)
      aurora.addColorStop(0, snowMode === 'aurora' ? 'rgba(46, 239, 191, 0.38)' : 'rgba(92, 224, 200, 0.14)')
      aurora.addColorStop(0.5, 'rgba(139, 92, 246, 0.07)')
      aurora.addColorStop(1, 'transparent')
      ctx.globalAlpha = snowMode === 'aurora' ? 1 : 0.72
      ctx.fillStyle = aurora
      ctx.fillRect(0, 0, width, height * 0.55)
      ctx.restore()
    }

    // 飘雪 / 极光星尘外围氛围
    if (ambientParticles.length > 0) {
      const isStardust = snowMode === 'stardust'
      for (const pt of ambientParticles) {
        pt.phase += 0.015 * stepFactor
        pt.x += (snowMode === 'storm' ? -2.3 : snowMode === 'rain' ? -0.8 : pt.vx + Math.sin(pt.phase) * 0.22) * stepFactor
        pt.y += (snowMode === 'rain' ? 5.8 : snowMode === 'storm' ? 2.4 : pt.vy) * stepFactor
        if (!isStardust && pt.y > height + 8) {
          pt.y = -8
          pt.x = Math.random() * width
        } else if (isStardust && pt.y < -8) {
          pt.y = height + 8
          pt.x = Math.random() * width
        }
        if (pt.x < -8) pt.x = width + 6
        if (pt.x > width + 8) pt.x = -6

        ctx.save()
        ctx.globalAlpha = pt.alpha * (isStardust ? 0.55 + 0.45 * Math.sin(pt.phase * 2) : 1)
        ctx.fillStyle = theme === 'night' ? (isStardust ? '#7ceee0' : '#dbeafe') : '#ffffff'
        ctx.beginPath()
        if (snowMode === 'rain') ctx.ellipse(pt.x, pt.y, 0.7, 6, 0.14, 0, Math.PI * 2)
        else ctx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
    }
  }

  /** 主渲染循环 */
  function frame(ts) {
    if (document.visibilityState === 'hidden') return
    rafId = requestAnimationFrame(frame)
    if (ts + 0.7 < nextFrameAt) return
    const fps = reduceMotion.matches ? 10 : quality === 'eco' ? 15 : quality === 'smooth' ? 60 : cats.size ? 30 : 15
    const interval = 1000 / fps
    nextFrameAt = Math.max(ts - interval / 2, nextFrameAt) + interval
    const dt = lastTs ? Math.min(0.12, (ts - lastTs) / 1000) : 0.016
    stepFactor = dt * 60
    lastTs = ts
    if (!reduceMotion.matches) {
      clock += dt
    }
    updateSimulation(dt)

    const pal = getPalette()
    drawBackdropAtmosphere(pal)

    hitTargets = []
    ctx.save()
    ctx.translate(camera.x, camera.y)
    ctx.scale(camera.scale, camera.scale)

    const painter = createIsoPainter(ctx)
    if (outside) {
      // 天台改为与室内一致的三层管线：地面底层 -> 景物与猫咪 2.5D 深度排序 -> 外缘标牌
      const isNight = theme === 'night'
      const eco = quality === 'eco'
      drawTerraceBase(ctx, painter, isoToScreen, isNight, clock, eco)
      const drawables = collectTerraceItems(ctx, isoToScreen, isNight, clock, eco)
      for (const cat of cats.values()) {
        drawables.push({
          depth: cat.col + cat.row + 0.65,
          draw: (p) => drawCatCharacter(cat, p)
        })
      }
      drawables.sort((a, b) => a.depth - b.depth)
      for (const item of drawables) item.draw(painter)
      drawTerraceTags(painter, isNight, studioSignText)
      if (toy) {
        ctx.beginPath()
        ctx.moveTo(toy.x + 16, toy.y - 42)
        ctx.quadraticCurveTo(toy.x + 12, toy.y - 3, toy.x, toy.y)
        ctx.lineWidth = 1.5
        ctx.strokeStyle = '#785661'
        ctx.stroke()
        ctx.fillStyle = '#ea6574'
        ctx.beginPath()
        ctx.arc(toy.x, toy.y, 5, 0, 2 * Math.PI)
        ctx.fill()
      }
    } else {
      paintRoom(painter, pal)

      // 按深度排序渲染所有矮墙、家具与猫咪身体
      const drawables = collectDrawableItems(pal)
      for (const item of drawables) {
        item.draw(painter)
      }

      // 五大功能区中文标牌（绘制在家具之后、房间外缘空位，绝不被吧台或矮墙遮挡！）
      const isNight = theme === 'night'
      // 顶部后墙悬挂当前所属项目门牌，切项目时跟着换牌子！
      if (studioSignText) {
        painter.roomTag(6.7, -1.9, `🐾 ${studioSignText}`, pal.tagDev, isNight, true)
      }
      painter.roomTag(10.3, 3.6, '代码工坊', pal.tagDev, isNight)
      painter.roomTag(0.8, 0.25, '极光机房', pal.tagServer, isNight)
      painter.roomTag(3.8, 14.1, '暖炉客厅', pal.tagLounge, isNight)
      painter.roomTag(13.6, 13.15, '求助议事厅', pal.tagMeeting, isNight)
      painter.roomTag(10.3, 14.0, '小鱼干茶水间', pal.tagPantry, isNight)

    }

    // 最顶层绘制猫猫名牌与说话气泡，保证文字清晰锐利不被遮挡
    drawAllCatOverlays()

    // 世界空间内的互动星芒粒子
    for (const s of sparks) {
      ctx.save()
      ctx.globalAlpha = Math.max(0, s.life)
      ctx.fillStyle = s.color
      ctx.beginPath()
      ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }

    ctx.restore()
  }

  /** 画布坐标转世界局部坐标，命中检测哪只小猫被点击/悬停 */
  function hitTestCat(clientX, clientY) {
    const rect = canvas.getBoundingClientRect()
    const wx = (clientX - rect.left - camera.x) / camera.scale
    const wy = (clientY - rect.top - camera.y) / camera.scale
    for (let i = hitTargets.length - 1; i >= 0; i--) {
      const t = hitTargets[i]
      if (Math.hypot(wx - t.x, wy - t.y) <= t.radius) {
        return cats.get(t.id) || null
      }
    }
    return null
  }

  /* ==================== 鼠标拖拽平移、滚轮缩放与摸猫点击 ==================== */
  let dragging = false
  let moved = false
  let dragStartX = 0
  let dragStartY = 0
  let camStartX = 0
  let camStartY = 0

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    dragging = true
    moved = false
    dragStartX = e.clientX
    dragStartY = e.clientY
    camStartX = camera.targetX
    camStartY = camera.targetY
    canvas.setPointerCapture(e.pointerId)
  })

  canvas.addEventListener('pointermove', (e) => {
    if (dragging) {
      const dx = e.clientX - dragStartX
      const dy = e.clientY - dragStartY
      if (Math.hypot(dx, dy) > 4) moved = true
      camera.targetX = camStartX + dx
      camera.targetY = camStartY + dy
      return
    }
    // 天台上的逗猫棒按 5 Hz 更新目标，只有选中的空闲猫跟随鼠标。
    const pet = cats.get(selectedAgentId)
    if (outside && pet && !reduceMotion.matches && performance.now() > nextChase) {
      nextChase = performance.now() + 200
      const x = (e.offsetX - camera.x) / camera.scale
      const y = (e.offsetY - camera.y) / camera.scale
      const col = x / TILE_W + y / TILE_H
      const row = y / TILE_H - x / TILE_W
      if (isTerraceWalkable(col, row)) {
        toy = { x, y }
        pet.activity = 'lounge'
        pet.nextRoamAt = performance.now() + 6000
        pet.path = [{ col, row }]
      }
    }
    const hit = hitTestCat(e.clientX, e.clientY)
    hoveredAgentId = hit?.id ?? null
    canvas.style.cursor = hit ? 'pointer' : 'grab'
  })

  canvas.addEventListener('pointerup', (e) => {
    if (!dragging) return
    dragging = false
    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId)
    }
    if (!moved) {
      const hit = hitTestCat(e.clientX, e.clientY)
      if (hit) {
        selectedAgentId = hit.id
        const actKey =
          hit.state === 'waiting' || hit.state === 'blocked'
            ? 'attention'
            : hit.state === 'working'
              ? 'working'
              : hit.activity || 'lounge'
        const pool = PET_LINES[actKey] || PET_LINES.lounge
        const msg = pool[Math.floor(Math.random() * pool.length)]
        triggerCatBubble(hit.id, msg, actKey === 'attention' ? 'attention' : 'calm', 3600, true)
        callbacks.onCatSelect?.(hit)
      } else {
        const rect = canvas.getBoundingClientRect()
        const mx = (e.clientX - rect.left - camera.x) / camera.scale
        const my = (e.clientY - rect.top - camera.y) / camera.scale
        if (!outside && mx > -92 && mx < 8 && my > -16 && my < 65) {
          callbacks.onServer?.()
          return
        }
        selectedAgentId = null
        callbacks.onCatSelect?.(null)
      }
    }
  })

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const factor = e.deltaY < 0 ? 1.12 : 0.89
      setZoom(camera.targetScale * factor, e.clientX - rect.left, e.clientY - rect.top)
    },
    { passive: false }
  )

  canvas.addEventListener('dblclick', (e) => {
    const hit = hitTestCat(e.clientX, e.clientY)
    if (hit) {
      callbacks.onCatOpen?.(hit)
    } else {
      fitView(false)
    }
  })

  /** 响应画布尺寸变化（支持侧边栏自由拖拽缩放） */
  function resize() {
    const rect = canvas.parentElement.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, quality === 'eco' ? 1 : quality === 'balanced' ? 1.5 : 2)
    floorRatio = quality === 'eco' ? 1 : 2
    width = Math.max(280, Math.round(rect.width))
    height = Math.max(280, Math.round(rect.height))
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    rebuildAmbientParticles()
    fitView(true)
  }

  const ro = new ResizeObserver(resize)
  ro.observe(canvas.parentElement)
  resize()
  // 避免标签隐藏仍空转，恢复时不补算离开期间的动画帧。
  function resume() {
    if (rafId) cancelAnimationFrame(rafId)
    lastTs = nextFrameAt = 0
    if (document.visibilityState !== 'hidden') rafId = requestAnimationFrame(frame)
  }
  document.addEventListener('visibilitychange', resume)
  reduceMotion.addEventListener('change', rebuildAmbientParticles)
  resume()

  return {
    syncAgents,
    configure(prefs, period, usage) {
      phase = period
      if (!reduceMotion.matches && lastUsage != null && usage > lastUsage) burstUntil = clock + 6
      lastUsage = usage
      if (quality !== prefs.quality) {
        quality = prefs.quality
        resize()
      }
    },
    feed(id) {
      const cat = cats.get(id)
      if (!cat) return
      cat.fedUntil = performance.now() + 3000
      triggerCatBubble(id, '小鱼干收到，谢谢老板！', 'celebrate', 2800, true)
    },
    clearSelection() { selectedAgentId = null; toy = null },
    setTerrace(enabled) {
      if (outside === enabled) return
      outside = enabled
      toy = null
      cats.clear()
      sparks.length = 0
      fitView()
    },
    setTheme(nextTheme) {
      theme = nextTheme === 'day' ? 'day' : 'night'
    },
    setSnowMode(mode) {
      if (snowMode === mode) return
      snowMode = mode
      rebuildAmbientParticles()
    },
    setHighlightCats(ids) {
      highlightedCats = ids
    },
    setHighlightProject(projectId) {
      highlightedProjectId = projectId || null
    },
    setStudioTitle(title) {
      studioSignText = title || '极光雪猫'
    },
    focusCat,
    triggerCatBubble,
    celebrateAll() {
      for (const cat of cats.values()) {
        spawnSparks(cat.col, cat.row, 10, false)
      }
    },
    zoomIn() {
      setZoom(camera.targetScale * 1.18)
    },
    zoomOut() {
      setZoom(camera.targetScale * 0.84)
    },
    zoomReset() {
      const center = isoToScreen(7.8, 6.8)
      camera.targetScale = 1
      camera.targetX = width / 2 - center.x
      camera.targetY = height / 2 - (center.y - 16)
      callbacks.onZoomChange?.(100)
    },
    fitView,
    refreshFit() {
      // 只有自动适配的镜头跟随信息卡变化，保留手动缩放、拖拽和聚焦。
      const fit = camera.fit
      if (fit && fit.x === camera.targetX && fit.y === camera.targetY && fit.scale === camera.targetScale) fitView()
    },
    destroy() {
      if (rafId) cancelAnimationFrame(rafId)
      document.removeEventListener('visibilitychange', resume)
      reduceMotion.removeEventListener('change', rebuildAmbientParticles)
      ro.disconnect()
    }
  }
}
