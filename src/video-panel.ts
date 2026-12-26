export function bindVideoPanel(toolbar: HTMLElement, onClose: () => void) {
  const toggle = toolbar.querySelector<HTMLButtonElement>('#choose-video')!
  const panel = toolbar.querySelector<HTMLElement>('#video-panel')!
  const restoreFocus = () => {
    const trigger = toggle.closest('[inert]') ? document.getElementById('room-menu-toggle') : toggle
    trigger?.focus({ preventScroll: true })
  }
  let opened = false
  let panelVersion = 0

  function hidePanel() {
    panel.hidden = true
    onClose()
  }

  function setOpen(open: boolean, immediate = false) {
    if (open === opened && (open || !immediate || panel.hidden)) return
    const version = ++panelVersion
    opened = open
    if (open && panel.hidden) {
      panel.hidden = false
      // Apply the collapsed layout before starting the transition.
      panel.getBoundingClientRect()
    }
    if (!open && panel.contains(document.activeElement)) restoreFocus()
    panel.inert = !open
    panel.toggleAttribute('data-open', open)
    toggle.setAttribute('aria-expanded', String(open))
    if (open) {
      if (matchMedia('(pointer: fine)').matches) panel.querySelector('input')?.focus({ preventScroll: true })
      return
    }
    const animations = immediate ? [] : panel.getAnimations()
    if (!animations.length) {
      hidePanel()
      return
    }
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (version === panelVersion) hidePanel()
    })
  }

  toggle.addEventListener('click', () => setOpen(!opened))
  panel.querySelector('#close-video-panel')!.addEventListener('click', () => setOpen(false))
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !opened) return
    event.preventDefault()
    setOpen(false)
    restoreFocus()
  })
  document.addEventListener('click', (event) => {
    if (event.target instanceof Node && !toggle.contains(event.target) && !panel.contains(event.target)) setOpen(false)
  })

  return {
    get isOpen() { return opened },
    get visible() { return !panel.hidden },
    close() { setOpen(false, true) },
  }
}
