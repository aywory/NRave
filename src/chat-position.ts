const storageKey = 'nrave-chat-position'
type Position = { x: number; y: number }
const clamp = (n: number) => Math.min(1, Math.max(0, n))

function readPosition(): Position | null {
  try {
    const p = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) return { x: clamp(p.x), y: clamp(p.y) }
  } catch { /* Use the initial position. */ }
  return null
}

export function bindChatPosition(screen: HTMLElement, chat: HTMLElement) {
  const form = chat.querySelector('form')!
  const handle = document.createElement('button')
  handle.type = 'button'
  handle.className = 'chat-grip'
  handle.title = 'Перетащить чат · двойной щелчок для сброса'
  handle.setAttribute('aria-label', 'Переместить чат стрелками, Home — вернуть на место')
  handle.innerHTML = '<svg width="14" height="24" viewBox="0 0 14 24" fill="currentColor" aria-hidden="true"><path stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="0 6" d="M4 6v13M10 6v13"/></svg>'
  form.querySelector('#chat-attach')!.before(handle)
  let position = readPosition()
  let drag: { id: number; dx: number; dy: number; original: Position | null } | undefined
  const margin = 8

  function range() {
    return {
      width: Math.max(1, screen.clientWidth - chat.offsetWidth - margin * 2),
      height: Math.max(1, screen.clientHeight - form.offsetHeight - margin * 2),
    }
  }

  // Anchor the composer, so a short history can also be dragged to the top.
  function render() {
    const p = screen.classList.contains('glass-room') && position
    chat.toggleAttribute('data-moved', Boolean(p))
    chat.toggleAttribute('data-down', Boolean(p && p.y < .5))
    if (!p) return
    const { width, height } = range()
    const x = Math.round(width * p.x) + margin
    const down = p.y < .5
    // Keep the menu and the playback controls usable even at the corners.
    const nearToolbar = down && x + chat.offsetWidth > screen.clientWidth - 120
    const minimum = down ? margin : 76
    const edge = Math.max(minimum, Math.round(height * (down ? p.y : 1 - p.y)) + margin)
    chat.style.setProperty('--chat-x', x + 'px')
    chat.style.setProperty('--chat-edge', nearToolbar
      ? `max(${edge}px, var(--toolbar-offset, 12px) + 52px)` : edge + 'px')
  }
  function save() {
    try {
      if (position) localStorage.setItem(storageKey, JSON.stringify(position))
      else localStorage.removeItem(storageKey)
    } catch { /* Position still applies to this room. */ }
  }
  function move(x: number, y: number) {
    const { width, height } = range()
    position = { x: clamp((x - margin) / width), y: clamp((y - margin) / height) }
    render()
  }
  handle.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || drag) return
    const rect = form.getBoundingClientRect()
    drag = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top, original: position }
    handle.setPointerCapture(event.pointerId)
    screen.classList.add('moving-chat')
  })
  handle.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return
    const bounds = screen.getBoundingClientRect()
    move(event.clientX - drag.dx - bounds.left, event.clientY - drag.dy - bounds.top)
  })
  function finish(commit: boolean) {
    if (!drag) return
    const { original, id } = drag
    drag = undefined
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
    screen.classList.remove('moving-chat')
    if (commit) save()
    else { position = original; render() }
  }
  handle.addEventListener('pointerup', event => { if (drag?.id === event.pointerId) finish(true) })
  handle.addEventListener('lostpointercapture', () => finish(false))
  handle.addEventListener('dblclick', () => { position = null; render(); save() })
  handle.addEventListener('keydown', event => {
    if (event.key === 'Escape') return finish(false)
    if (event.key === 'Home') position = null
    else {
      const step = event.shiftKey ? 50 : 10
      const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0
      const dy = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0
      if (!dx && !dy) return
      const box = form.getBoundingClientRect()
      const bounds = screen.getBoundingClientRect()
      move(box.left - bounds.left + dx, box.top - bounds.top + dy)
    }
    event.preventDefault()
    render()
    save()
  })
  const observer = new ResizeObserver(render)
  observer.observe(screen)
  observer.observe(form)
  return render
}
