/** 按快照的本地日期标注七个点，跨月、跨年或跨午夜都不挪动旧数据。 */
export function showInsights(body, usage) {
  if (!usage?.available || usage.dailyTokens?.length !== 7) {
    body.textContent = '用量数据暂未就绪，请稍后重试。'
    return
  }
  const values = usage.dailyTokens
  const peak = Math.max(...values)
  if (!peak) {
    body.innerHTML = '<div class="empty-hint">近 7 天暂无用量记录</div>'
    return
  }

  // 纵轴使用整刻度。相邻点之间的控制点与端点同高，曲线不超过实际峰值。
  const step = 10 ** Math.floor(Math.log10(peak / 4)) / 2
  const unit = Math.max(1, Math.ceil(peak / 4 / step) * step)
  const heights = values.map(value => 100 * value / (unit * 4))
  let path = `M0 ${100 - heights[0]}`
  for (let i = 1; i < heights.length; i++) {
    const mid = i * 100 - 50
    path += ` C${mid} ${100 - heights[i - 1]} ${mid} ${100 - heights[i]} ${i * 100} ${100 - heights[i]}`
  }

  const ticks = [0, 1, 2, 3, 4].map(i => {
    const text = (i * unit).toLocaleString('en-US', { notation: 'compact', maximumSignificantDigits: 3 })
    return `<div class="token-grid" style="bottom:${i * 25}%"><span>${text}</span></div>`
  })
  const dates = values.map((value, i) => {
    const day = new Date(usage.updatedAt)
    day.setDate(day.getDate() - 6 + i)
    const label = `${day.getMonth() + 1}/${day.getDate()}`
    const exact = value.toLocaleString('zh-CN')
    return `<button class="token-day" style="left:${i / 6 * 100}%;--ratio:${heights[i] / 100}"
      aria-label="${label}，${exact} Token">
      <span>${label}</span><i></i><b>${exact}</b></button>`
  })

  body.innerHTML = `<div class="token-trend" role="group" aria-label="每日 Token 用量">
    ${ticks.join('')}
    <svg viewBox="0 0 600 100" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="aurora-fill" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".34"/>
          <stop offset="1" stop-color="currentColor" stop-opacity=".015"/>
        </linearGradient>
        <linearGradient id="aurora-line">
          <stop stop-color="var(--sky)"/><stop offset=".68" stop-color="currentColor"/>
        </linearGradient>
      </defs>
      <path d="${path} V100 H0 Z" fill="url(#aurora-fill)"/>
      <path d="${path}" fill="none" stroke="url(#aurora-line)" stroke-width="2.6"
        vector-effect="non-scaling-stroke" stroke-linecap="round"/>
    </svg>
    ${dates.join('')}
  </div>`

  // 默认点亮峰值，鼠标、触摸和键盘都可查看当天的准确数字。
  const plot = body.firstElementChild
  const buttons = plot.querySelectorAll('button')
  const highlight = button => {
    plot.querySelector('.active')?.classList.remove('active')
    button.classList.add('active')
  }
  const reset = () => highlight(plot.querySelector(':focus') || buttons[values.indexOf(peak)])
  buttons.forEach(button => {
    button.onpointerenter = button.onfocus = button.onclick = () => highlight(button)
  })
  plot.onpointerleave = reset
  plot.onfocusout = reset
  reset()
}
