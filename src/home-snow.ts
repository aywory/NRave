// Crown bounds on the original 1837 × 856 landscape, from the near slope to the valley.
const crowns = [
  [201, 112, 76, 146], [301, 269, 54, 85], [379, 342, 68, 115],
  [450, 359, 82, 161], [540, 490, 63, 121], [594, 525, 72, 138],
  [681, 546, 95, 172], [764, 619, 88, 167], [902, 693, 78, 135],
  [1053, 734, 42, 89], [1162, 686, 28, 65], [1379, 743, 44, 82],
]

export function startSnow(page: HTMLElement) {
  const ridge = page.querySelector<HTMLElement>('.home-ridge')!
  for (const [i, [x, y, w, h]] of crowns.entries()) {
    const crown = document.createElement('div')
    crown.className = 'home-crown'
    crown.style.cssText = `--x:${x};--y:${y};--w:${w};--h:${h};--period:${6 + i % 4}s;--delay:-${i * .42}s`
    ridge.append(crown)
  }
  const canvas = page.querySelector('canvas')!
  const menu = page.querySelector<HTMLElement>('.home-actions')!
  const toggle = page.querySelector<HTMLButtonElement>('.home-motion')!
  const ctx = canvas.getContext('2d')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const key = 'nrave.home.allowMotion'
  let allowMotion = false
  try { allowMotion = localStorage.getItem(key) === '1' } catch { /* Storage is optional. */ }
  const flakes = Array.from({ length: 320 }, () => ({
    x: Math.random(), y: Math.random(), depth: Math.random() ** 2, phase: Math.random() * Math.PI * 2,
  }))
  let frame = 0
  let last = 0
  let time = 0

  const draw = (now: number) => {
    if (!ctx) return
    frame = requestAnimationFrame(draw)
    if (now - last < 30) return
    time += Math.min(now - last, 100) / 1000
    last = now
    const { width, height } = canvas
    const bounds = menu.getBoundingClientRect()
    const origin = canvas.getBoundingClientRect()
    ctx.clearRect(0, 0, width, height)
    ctx.fillStyle = '#eef7ff'
    const count = Math.min(flakes.length, Math.max(64, width * height / 7200))
    for (let i = 0; i < count; i++) {
      const { x, y, depth, phase } = flakes[i]
      const speed = 26 + 54 * depth
      const px = (x * width + time * speed * .32 + 10 * Math.sin(time * .8 + phase) + 12) % (width + 8) - 4
      const py = (y * height + time * speed) % (height + 8) - 4
      // Fade before reaching the controls, even when the join form or saved queue expands.
      const dx = Math.max(bounds.left - origin.left - px, px + origin.left - bounds.right, 0)
      const dy = Math.max(bounds.top - origin.top - py, py + origin.top - bounds.bottom, 0)
      const distance = Math.hypot(dx, dy)
      if (distance < 16 || (py < 65 && (px < 220 || (!toggle.hidden && px > width - 250)))) continue
      ctx.globalAlpha = (.32 + .4 * depth) * Math.min(1, (distance - 16) / 70)
      ctx.beginPath()
      ctx.ellipse(px, py, .65 + depth, .85 + depth * 1.45, -.3, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  function sync() {
    const enabled = !reduced.matches || allowMotion
    page.toggleAttribute('data-motion', enabled)
    toggle.hidden = !reduced.matches
    toggle.textContent = enabled ? 'Отключить анимацию' : 'Включить анимацию'
    cancelAnimationFrame(frame)
    canvas.width = canvas.clientWidth
    canvas.height = canvas.clientHeight
    if (enabled && !document.hidden) frame = requestAnimationFrame(draw)
  }
  toggle.addEventListener('click', () => {
    allowMotion = !allowMotion
    try { localStorage.setItem(key, allowMotion ? '1' : '0') } catch { /* Apply for this page only. */ }
    sync()
  })
  new ResizeObserver(sync).observe(canvas)
  reduced.addEventListener('change', sync)
  document.addEventListener('visibilitychange', sync)
  sync()
}
