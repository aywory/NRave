import { parseMediaLink } from '../shared/media-links.js'
import { VIDEO_PICKER_CHANNEL, VIDEO_PICKER_LIFETIME, VIDEO_PLATFORMS } from '../shared/video-platforms.js'
import { bindPlatformPanel, type Platform } from './platform-panel.js'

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
