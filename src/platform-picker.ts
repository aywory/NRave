import { parseMediaLink } from '../shared/media-links.js'
import { VIDEO_PICKER_CHANNEL, VIDEO_PICKER_LIFETIME, VIDEO_PLATFORMS } from '../shared/video-platforms.js'

type Platform = keyof typeof VIDEO_PLATFORMS

const marks: Record<Platform, string> = {
  youtube: '<rect x="1" y="4" width="22" height="16" rx="5" fill="#ff0033"/><path d="m10 8.2 6.3 3.8-6.3 3.8Z" fill="#fff"/>',
  vk: '<rect x="1" y="1" width="22" height="22" rx="6" fill="#f02742"/><path d="M7.2 6.8c0-.8.9-1.3 1.6-.9l10 5.2a1 1 0 0 1 0 1.8l-10 5.2c-.7.4-1.6-.1-1.6-.9V6.8Z" fill="#fff"/><path d="M5.4 8.1v7.8" stroke="#98c9ff" stroke-width="1.8" stroke-linecap="round"/>',
  rutube: '<rect x="1" y="1" width="22" height="22" rx="6" fill="#100943"/><path d="M7 18V6.5h5a3.1 3.1 0 0 1 0 6.2H7m4 0 4.4 5.3" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><circle cx="18.5" cy="6.5" r="1.55" fill="#ed143b"/>',
}

function mark(platform: Platform) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${marks[platform]}</svg>`
}

export function platformPickerMarkup() {
  const platforms = Object.keys(VIDEO_PLATFORMS) as Platform[]
  return `<button id="choose-video" class="media-icon-button platform-toggle" type="button" aria-label="Выбрать площадку" title="Выбрать площадку" aria-controls="platform-picker" aria-expanded="false">${platforms.map(mark).join('')}</button>
    <section class="platform-picker" id="platform-picker" aria-label="Видеоплощадки" hidden>
      <div class="platform-options">${platforms.map((platform) => `<button type="button" class="platform-option" data-platform="${platform}">${mark(platform)}<span>${VIDEO_PLATFORMS[platform].name}</span></button>`).join('')}</div>
      <p class="platform-status" id="platform-status" role="status" hidden></p>
      <div class="platform-install" id="platform-install" hidden>
        <a href="/nrave-extension.zip" download>Скачать расширение</a>
        <p>Распакуй архив. В Brave или Chrome на ПК открой страницу расширений, включи режим разработчика и нажми «Загрузить распакованное». Выбери папку с manifest.json и обнови комнату.</p>
      </div>
      <button type="button" class="text-button platform-search" id="open-video-search">Поиск по названию в NRAVE</button>
    </section>`
}

export function bindPlatformPicker(toolbar: HTMLElement, openSearch: () => void, selectVideo: (url: string) => Promise<boolean>) {
  const toggle = toolbar.querySelector<HTMLButtonElement>('#choose-video')!
  const panel = toolbar.querySelector<HTMLElement>('#platform-picker')!
  const status = panel.querySelector<HTMLElement>('#platform-status')!
  const install = panel.querySelector<HTMLElement>('#platform-install')!
  const platforms = [...panel.querySelectorAll<HTMLButtonElement>('[data-platform]')]
  const search = panel.querySelector<HTMLButtonElement>('#open-video-search')!
  let disabled = false
  let timer = 0
  let selection: { id: string; platform: Platform; opened: boolean } | null = null

  function setOpen(open: boolean) {
    if (!open && panel.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    panel.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    if (open) (platforms.find((button) => !button.disabled) ?? search).focus({ preventScroll: true })
  }

  function showStatus(text = '', offerInstall = false) {
    status.textContent = text
    status.hidden = !text
    install.hidden = !offerInstall
  }

  function updateControls() {
    toggle.disabled = disabled
    search.disabled = disabled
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
          setOpen(false)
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
      setOpen(false)
      timer = window.setTimeout(() => {
        clearSelection()
        showStatus('Время выбора истекло. Открой площадку ещё раз.')
      }, VIDEO_PICKER_LIFETIME)
    }
  })

  toggle.addEventListener('click', () => setOpen(Boolean(panel.hidden)))
  search.addEventListener('click', () => { setOpen(false); openSearch() })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || panel.hidden) return
    event.preventDefault()
    setOpen(false)
    toggle.focus({ preventScroll: true })
  })
  document.addEventListener('click', (event) => {
    if (event.target instanceof Node && !toggle.contains(event.target) && !panel.contains(event.target)) setOpen(false)
  })

  return {
    get active() { return Boolean(selection) || !panel.hidden },
    close() { setOpen(false) },
    setDisabled(value: boolean, terminal: boolean) {
      disabled = value
      if (terminal) {
        clearSelection()
        setOpen(false)
        return
      }
      updateControls()
    },
  }
}
