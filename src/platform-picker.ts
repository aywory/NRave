import { parseMediaLink } from '../shared/media-links.js'
import { VIDEO_PICKER_CHANNEL, VIDEO_PICKER_LIFETIME, VIDEO_PLATFORMS } from '../shared/video-platforms.js'

type Platform = keyof typeof VIDEO_PLATFORMS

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

export function bindPlatformPicker(toolbar: HTMLElement, selectVideo: (url: string) => Promise<boolean>, onClose: () => void) {
  const toggle = toolbar.querySelector<HTMLButtonElement>('#choose-video')!
  const status = toolbar.querySelector<HTMLElement>('#platform-status')!
  const install = toolbar.querySelector<HTMLElement>('#platform-install')!
  const platforms = [...toolbar.querySelectorAll<HTMLButtonElement>('[data-platform]')]
  const panel = bindPlatformPanel(toolbar, onClose)
  let disabled = false
  let timer = 0
  let selection: { id: string; platform: Platform; opened: boolean } | null = null

  function showStatus(text = '', offerInstall = false) {
    status.textContent = text
    status.hidden = !text
    install.hidden = !offerInstall
  }

  function updateControls() {
    toggle.disabled = disabled
    for (const button of platforms) button.disabled = disabled || selection?.opened === false
  }

  function clearSelection() {
    window.clearTimeout(timer)
    selection = null
    updateControls()
  }

  function send(data: object) {
    window.postMessage({ channel: VIDEO_PICKER_CHANNEL, ...data }, location.origin)
  }

  for (const button of platforms) button.addEventListener('click', () => {
    const platform = button.dataset.platform as Platform
    const id = crypto.randomUUID()
    clearSelection()
    selection = { id, platform, opened: false }
    showStatus(`Открываем ${VIDEO_PLATFORMS[platform].name}…`)
    updateControls()
    send({ type: 'open', id, provider: platform })
    timer = window.setTimeout(() => {
      clearSelection()
      showStatus('Для выбора на площадке подключи расширение в Brave или Chrome на компьютере.', true)
    }, 2200)
  })

  window.addEventListener('message', async (event) => {
    const message = event.data
    if (event.source !== window || event.origin !== location.origin || message?.channel !== VIDEO_PICKER_CHANNEL) return
    if (message.type === 'selected') {
      const active = selection
      let received = false
      let added = false
      if (active && active.id === message.id) {
        try { received = parseMediaLink(message.url).media.provider === active.platform } catch { /* Ignore invalid links. */ }
        clearSelection()
        showStatus()
        if (received) {
          panel.close()
          added = await selectVideo(message.url)
        }
      }
      send({ type: 'result', id: message.id, received, added })
      return
    }
    if (!selection || selection.id !== message.id) return
    if (message.type === 'closed') {
      clearSelection()
      showStatus()
    } else if (message.type === 'opened') {
      window.clearTimeout(timer)
      if (!message.opened) {
        clearSelection()
        showStatus('Площадка не открылась. Перезагрузи расширение или вставь ссылку.')
        return
      }
      selection.opened = true
      showStatus(`Выбери ролик в открытой вкладке ${VIDEO_PLATFORMS[selection.platform].name}.`)
      updateControls()
      panel.close()
      timer = window.setTimeout(() => {
        clearSelection()
        showStatus('Время выбора истекло. Открой площадку ещё раз.')
      }, VIDEO_PICKER_LIFETIME)
    }
  })

  return {
    get active() { return Boolean(selection) || panel.visible },
    get isOpen() { return panel.isOpen },
    open: panel.open,
    close: panel.close,
    setDisabled(value: boolean, terminal: boolean) {
      disabled = value
      if (terminal) {
        clearSelection()
        panel.close()
        return
      }
      updateControls()
    },
  }
}
