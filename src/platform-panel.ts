import { VIDEO_PLATFORMS } from '../shared/video-platforms.js'

export type Platform = keyof typeof VIDEO_PLATFORMS

const marks: Record<Platform, string> = {
  youtube: '<rect x="2" y="5" width="20" height="14" rx="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m10 8.5 6 3.5-6 3.5Z"/>',
  vk: '<rect x="2" y="2" width="20" height="20" rx="5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 7.2 18 12l-9.5 4.8Z"/><path d="M5.8 8.5v7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  rutube: '<rect x="2" y="2" width="20" height="20" rx="5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M7 17.5v-11h5a3 3 0 0 1 0 6H7m4 0 4.5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="18" cy="6.8" r="1.4"/>',
}

function mark(platform: Platform) {
  return `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">${marks[platform]}</svg>`
}

export function platformPickerMarkup(content: string) {
  const platforms = Object.keys(VIDEO_PLATFORMS) as Platform[]
  return `<button id="choose-video" class="media-icon-button platform-toggle" type="button" title="Выбрать видео или открыть очередь" aria-controls="platform-picker" aria-expanded="false">
      <span class="platform-toggle-label">Видео</span>
      <span class="platform-toggle-marks" aria-hidden="true">${platforms.map(mark).join('')}</span>
    </button>
    <section class="platform-picker" id="platform-picker" aria-label="Видеоплощадки" hidden inert>
      <div class="platform-picker-content">
        <div class="platform-options">${platforms.map((platform) => `<button type="button" class="platform-option" data-platform="${platform}">${mark(platform)}<span>${VIDEO_PLATFORMS[platform].name}</span></button>`).join('')}</div>
        <p class="platform-status" id="platform-status" role="status" hidden></p>
        <div class="platform-install" id="platform-install" hidden>
          <a href="/nrave-extension.zip" download>Скачать расширение</a>
          <p>Распакуй архив. В Brave или Chrome на ПК открой страницу расширений, включи режим разработчика и нажми «Загрузить распакованное». Выбери папку с manifest.json и обнови комнату.</p>
        </div>
        ${content}
      </div>
    </section>`
}

export function bindPlatformPanel(toolbar: HTMLElement, onClose: () => void) {
  const toggle = toolbar.querySelector<HTMLButtonElement>('#choose-video')!
  const panel = toolbar.querySelector<HTMLElement>('#platform-picker')!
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
    if (!open && panel.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    panel.inert = !open
    panel.toggleAttribute('data-open', open)
    toggle.setAttribute('aria-expanded', String(open))
    if (open) {
      panel.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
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
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !opened) return
    event.preventDefault()
    setOpen(false)
    toggle.focus({ preventScroll: true })
  })
  document.addEventListener('click', (event) => {
    if (event.target instanceof Node && !toggle.contains(event.target) && !panel.contains(event.target)) setOpen(false)
  })

  return {
    get isOpen() { return opened },
    get visible() { return !panel.hidden },
    open() { setOpen(true) },
    close() { setOpen(false, true) },
  }
}
