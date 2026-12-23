import { MediaError, parseMediaLink } from '../shared/media-links.js'
import type { MediaSource } from '../shared/playback.js'
import { needsYoutubeMetadata, saveableQueue, VIDEO_QUEUE_LIMIT, type VideoQueue } from '../shared/video-queue.js'
import { bindPlatformPicker } from './platform-picker.js'
import { saveQueue } from './room-preferences.js'
import type { Role, Suggestion } from './room-protocol.js'

function platform(media: MediaSource) {
  if (media.provider === 'file') {
    if (media.url.startsWith('/')) return 'Файл'
    return new URL(media.url).pathname.toLowerCase().endsWith('.webm') ? 'WebM' : 'MP4'
  }
  return { demo: 'Тестовое видео', youtube: 'YouTube', vk: 'VK Видео', rutube: 'RUTUBE' }[media.provider]
}

function queueTitle(media: MediaSource, service: string, index: number) {
  if (media.id) {
    return media.title && media.title !== service && media.title !== media.id ? media.title : `Видео ${index + 1}`
  }
  if (media.provider !== 'file' || media.url.startsWith('/')) return media.title
  const filename = new URL(media.url).pathname.split('/').at(-1) || media.title
  try { return decodeURIComponent(filename) } catch { return filename }
}

type MediaRequest = <T>(path: string, body?: object) => Promise<T>
type MediaChange = { placement?: 'queued' | 'opened' | 'started' }

export function bindRoomMedia(
  toolbar: HTMLElement, roomId: string, role: Role, request: MediaRequest, messageOf: (error: unknown) => string,
) {
  const element = <T extends HTMLElement = HTMLElement>(id: string) => toolbar.querySelector<T>(`#${id}`)!
  const host = role === 'host'
  const form = element<HTMLFormElement>('media-form')
  const linkFeedback = element('media-link-feedback')
  const url = element<HTMLInputElement>('media-url')
  const submit = element<HTMLButtonElement>('media-submit')
  const badge = element('media-provider')
  const notice = element('media-notice')
  const feedback = element('media-feedback')
  const pickerToggle = element<HTMLButtonElement>('choose-video')
  const pickerTitle = pickerToggle.title
  const toggle = element<HTMLButtonElement>('queue-toggle')
  const count = element('queue-count')
  const drawer = element('room-queue')
  const items = element<HTMLOListElement>('queue-items')
  const empty = element('queue-empty')
  const inlineAdd = host ? element<HTMLButtonElement>('media-queue-add') : null
  const skip = host ? element<HTMLButtonElement>('queue-skip') : null
  const choose = host ? element<HTMLButtonElement>('choose-file') : null
  const endpoint = `/api/rooms/${roomId}`
  let selection: MediaSource | null = null
  let queue: VideoQueue = { revision: -1, items: [] }
  let current: MediaSource | null = null
  let suggestion: Suggestion | null = null
  let pending = false
  let closed = false
  let upload: AbortController | null = null
  let feedbackTimer = 0
  let removal: { trigger: HTMLButtonElement; panel: HTMLElement } | null = null

  const platformPicker = bindPlatformPicker(toolbar, async (selectedUrl) => {
    const added = host
      ? await change('queue', { action: 'select', url: selectedUrl }, { close: true })
      : await selectVideo(selectedUrl, false)
    if (!added && !closed && !url.value) {
      url.value = selectedUrl
      updateDraft()
      if (!pending) {
        platformPicker.open()
        showFeedback(feedback.textContent, true)
      }
    }
    return added
  }, () => setQueueOpen(false))

  function updateControls() {
    const disabled = pending || closed
    const full = queue.items.length >= VIDEO_QUEUE_LIMIT
    platformPicker.setDisabled(disabled, closed)
    submit.disabled = disabled
    if (choose) choose.disabled = disabled
    for (const button of drawer.querySelectorAll<HTMLButtonElement>('button')) button.disabled = disabled
    if (inlineAdd) {
      inlineAdd.hidden = !selection
      inlineAdd.disabled = disabled || full
    }
    if (skip) skip.disabled = disabled || !queue.items.length
  }

  function updateDraft() {
    try { selection = parseMediaLink(url.value).media } catch { selection = null }
    const source = selection ?? (!url.value && current?.provider !== 'demo' ? current : null)
    badge.hidden = !source
    if (source) {
      badge.dataset.provider = source.provider
      badge.textContent = platform(source)
    }
    updateControls()
  }

  function dismissRemoval(restoreFocus = false) {
    if (!removal) return
    const { trigger, panel } = removal
    removal = null
    trigger.setAttribute('aria-expanded', 'false')
    if (restoreFocus) trigger.focus({ preventScroll: true })
    panel.hidden = true
  }

  function setQueueOpen(open: boolean) {
    if (!open) dismissRemoval()
    drawer.classList.toggle('queue-opening', open)
    drawer.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
  }

  function updateQueueLabels(row: Element, media: MediaSource, index: number) {
    const service = platform(media)
    const name = queueTitle(media, service, index)
    const needsCheck = needsYoutubeMetadata(media)
    const title = row.querySelector('strong')!
    title.textContent = name
    title.title = name
    row.querySelector('.queue-platform')!.textContent = needsCheck ? `${service} · нужна проверка` : service
    const play = row.querySelector<HTMLButtonElement>('.queue-play')
    if (play) {
      play.title = needsCheck ? 'Проверить и включить' : 'Включить'
      play.setAttribute('aria-label', `Включить ${name}`)
      row.querySelector('.queue-remove')!.setAttribute('aria-label', `Убрать из очереди ${name}`)
    }
  }

  function showFeedback(text: string, error = false, temporary = false) {
    window.clearTimeout(feedbackTimer)
    const insidePicker = platformPicker.isOpen
    const message = insidePicker ? linkFeedback : feedback
    const surface = insidePicker ? linkFeedback : notice
    if (insidePicker) notice.hidden = true
    else linkFeedback.hidden = true
    message.textContent = text
    message.classList.toggle('error-text', error)
    surface.hidden = !text
    if (temporary) feedbackTimer = window.setTimeout(() => {
      message.textContent = ''
      surface.hidden = true
    }, 2800)
  }

  async function change(
    operation: 'source' | 'suggestion' | 'queue', body: object,
    { consume = false, close = false, success = '' } = {},
  ) {
    if (pending || closed) return false
    const draft = url.value
    pending = true
    updateControls()
    showFeedback(operation === 'queue' && !('url' in body) ? 'Обновляем очередь…' : 'Проверяем ссылку…')
    let result: MediaChange
    try {
      result = await request<MediaChange>(`${endpoint}/${operation}`, body)
    } catch (failure) {
      if (!closed) showFeedback(messageOf(failure), true)
      return false
    } finally {
      pending = false
      updateControls()
    }
    if (closed) return false
    if (consume && url.value === draft) {
      url.value = ''
      updateDraft()
    }
    if (close) platformPicker.close()
    const message = result.placement === 'queued' ? 'Добавлено в очередь.' : success
    showFeedback(message, false, Boolean(message))
    return true
  }

  function selectVideo(videoUrl: string, addToQueue: boolean, consume = false) {
    const body = { url: videoUrl }
    if (addToQueue) return change('queue', { ...body, action: 'add' }, { consume, success: 'Добавлено в очередь.' })
    if (host) return change('source', body, { consume, close: true })
    return change('suggestion', body, { consume, close: true, success: 'Предложение отправлено.' })
  }

  function submitLink(addToQueue = false) {
    if (pending || closed) return
    try { parseMediaLink(url.value) } catch (error) {
      showFeedback(error instanceof MediaError ? error.message : messageOf(error), true)
      return
    }
    void selectVideo(url.value, addToQueue, true)
  }

  pickerToggle.addEventListener('click', () => showFeedback(''))
  toggle.addEventListener('click', () => {
    toggle.focus({ preventScroll: true })
    setQueueOpen(Boolean(drawer.hidden))
  })
  toolbar.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || drawer.hidden) return
    event.preventDefault()
    if (removal) {
      dismissRemoval(true)
      return
    }
    setQueueOpen(false)
    toggle.focus({ preventScroll: true })
  })
  document.addEventListener('click', (event) => {
    if (event.target instanceof Node && !toolbar.contains(event.target)) {
      if (!pending && !notice.hidden) showFeedback('')
    }
  })
  url.addEventListener('input', () => {
    updateDraft()
    if (!pending) showFeedback('')
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    submitLink()
  })
  inlineAdd?.addEventListener('click', () => submitLink(true))
  skip?.addEventListener('click', () => {
    const next = queue.items[0]
    if (next) void change('queue', { action: 'play', id: next.id })
  })

  if (choose) {
    const file = element<HTMLInputElement>('media-file')
    const progress = element<HTMLProgressElement>('upload-progress')
    const cancel = element<HTMLButtonElement>('cancel-upload')
    choose.addEventListener('click', () => file.click())
    cancel.addEventListener('click', () => upload?.abort())
    window.addEventListener('pagehide', () => upload?.abort())
    file.addEventListener('change', async () => {
      const selected = file.files?.[0]
      file.value = ''
      if (!selected || pending || closed) return
      platformPicker.close()
      const controller = new AbortController()
      upload = controller
      pending = true
      updateControls()
      progress.value = 0
      progress.hidden = false
      cancel.hidden = false
      showFeedback('Загружаем видео…')
      try {
        const { uploadVideo } = await import('./upload.js')
        await uploadVideo(endpoint, selected, controller.signal, (fraction) => {
          const percent = Math.floor(fraction * 100)
          progress.value = percent
          const label = percent < 100 ? `Загружаем видео… ${percent}%` : 'Готовим видео для комнаты…'
          if (feedback.textContent !== label) feedback.textContent = label
        })
        showFeedback('')
      } catch (error) {
        showFeedback(controller.signal.aborted ? 'Загрузка отменена.'
          : error instanceof Error && error.name === 'UploadError' ? error.message : messageOf(error), !controller.signal.aborted)
      } finally {
        upload = null
        pending = false
        updateControls()
        cancel.hidden = true
        progress.hidden = true
      }
    })
    element('open-suggestion').addEventListener('click', () => {
      if (suggestion) void change('source', { url: suggestion.url }, { close: true })
    })
    element('queue-suggestion').addEventListener('click', () => {
      if (suggestion) void change('queue', { action: 'add', url: suggestion.url }, { success: 'Добавлено в очередь.' })
    })
    element('dismiss-suggestion').addEventListener('click', () => {
      if (suggestion) void change('suggestion', { url: suggestion.url })
    })
  }

  return {
    cancelUpload: () => upload?.abort(),
    hasDraft() {
      return pending || Boolean(url.value) || platformPicker.active
    },
    setMedia(media: MediaSource, terminal: boolean) {
      if (closed !== terminal) {
        closed = terminal
        url.disabled = terminal
        toggle.disabled = terminal
        if (closed) showFeedback('')
        updateControls()
      }
      if (current === media) return
      current = media
      if (!url.value) updateDraft()
    },
    setSuggestion(value: Suggestion | null) {
      if (!host) return
      suggestion = value
      element('source-suggestion').hidden = !value
      element('suggestion-title').textContent = value ? new URL(value.url).hostname + ' · ' + value.title : ''
      toggle.title = value ? 'Очередь видео · гость предложил видео' : 'Очередь видео'
      pickerToggle.title = value ? 'Видео · гость предложил видео' : pickerTitle
      pickerToggle.classList.toggle('has-suggestion', Boolean(value))
    },
    setQueue(value: VideoQueue, reset = false) {
      if (!reset && value.revision <= queue.revision) return
      const replaceSaved = reset && (queue.revision > 0 || queue.items.length > 0)
      const sameItems = !reset && value.items.length === queue.items.length
        && value.items.every(({ id }, index) => id === queue.items[index].id)
      queue = value
      if (host) saveQueue(roomId, saveableQueue(value.items), replaceSaved || value.revision > 0 || value.items.length > 0)
      count.textContent = String(value.items.length)
      count.hidden = !value.items.length
      empty.hidden = Boolean(value.items.length)
      if (sameItems) {
        value.items.forEach(({ media }, index) => updateQueueLabels(items.children[index], media, index))
        return
      }
      if (items.contains(document.activeElement)) toggle.focus({ preventScroll: true })
      dismissRemoval()
      items.replaceChildren(...value.items.map(({ id, media }, index) => {
        const row = document.createElement('li')
        const line = document.createElement('div')
        line.className = 'queue-row'
        row.append(line)
        const copy = document.createElement('div')
        copy.className = 'queue-copy'
        const label = document.createElement('span')
        label.className = 'queue-platform'
        copy.append(document.createElement('strong'), label)
        line.append(copy)
        if (host) {
          const play = document.createElement('button')
          play.className = 'queue-item-button queue-play'
          play.type = 'button'
          play.innerHTML = '<span class="play-icon" aria-hidden="true"></span>'
          play.addEventListener('click', () => void change('queue', { action: 'play', id }, { close: true }))
          const remove = document.createElement('button')
          remove.className = 'queue-item-button queue-remove'
          remove.type = 'button'
          remove.title = 'Убрать из очереди'
          remove.textContent = '×'

          const confirm = document.createElement('div')
          confirm.className = 'queue-confirm'
          confirm.id = `queue-confirm-${id}`
          confirm.hidden = true
          confirm.setAttribute('role', 'group')
          confirm.setAttribute('aria-label', 'Подтверждение удаления')
          confirm.innerHTML = '<p>Убрать из очереди?</p><div class="queue-confirm-actions"><button class="button secondary queue-cancel" type="button">Отмена</button><button class="button secondary queue-confirm-remove" type="button">Убрать</button></div>'
          const cancel = confirm.querySelector<HTMLButtonElement>('.queue-cancel')!
          const apply = confirm.querySelector<HTMLButtonElement>('.queue-confirm-remove')!
          remove.setAttribute('aria-controls', confirm.id)
          remove.setAttribute('aria-expanded', 'false')
          remove.addEventListener('click', () => {
            const opening = removal?.trigger !== remove
            dismissRemoval(!opening)
            if (!opening) return
            removal = { trigger: remove, panel: confirm }
            remove.setAttribute('aria-expanded', 'true')
            confirm.hidden = false
            cancel.focus({ preventScroll: true })
            confirm.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          })
          cancel.addEventListener('click', () => dismissRemoval(true))
          apply.addEventListener('click', () => {
            dismissRemoval()
            toggle.focus({ preventScroll: true })
            void change('queue', { action: 'remove', id })
          })
          line.append(play, remove)
          row.append(confirm)
        }
        updateQueueLabels(row, media, index)
        return row
      }))
      updateControls()
    },
  }
}
