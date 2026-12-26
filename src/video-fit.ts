export const videoFitKey = 'nrave-video-fit'
export type VideoFit = 'cover' | 'contain'

export function readVideoFit(): VideoFit {
  try {
    if (localStorage.getItem(videoFitKey) === 'contain') return 'contain'
  } catch { /* Use the default when storage is disabled. */ }
  return 'cover'
}

export function saveVideoFit(value: VideoFit) {
  try { localStorage.setItem(videoFitKey, value); return true } catch { return false }
}

export function bindVideoFit(screen: HTMLElement, menu: HTMLElement) {
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'frame-fit'
  toggle.innerHTML = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path/></svg>'
  menu.before(toggle)
  function apply(mode: VideoFit) {
    screen.dataset.videoFit = mode
    const crop = mode === 'cover'
    toggle.title = crop ? 'Показать целиком' : 'Заполнить экран'
    toggle.setAttribute('aria-label', toggle.title)
    toggle.querySelector('path')!.setAttribute('d', crop
      ? 'M3 8h5V3m8 0v5h5M3 16h5v5m8 0v-5h5'
      : 'M3 8V3h5m8 0h5v5M3 16v5h5m8 0h5v-5')
  }
  apply(readVideoFit())
  toggle.addEventListener('click', () => {
    const next = screen.dataset.videoFit === 'cover' ? 'contain' : 'cover'
    apply(next)
    saveVideoFit(next)
  })
  window.addEventListener('storage', event => {
    if (!event.key || event.key === videoFitKey) apply(readVideoFit())
  })
}
