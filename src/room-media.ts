import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_MIB, videoFileType } from '../shared/uploads.js'
import { MediaError, parseMediaLink } from '../shared/media-links.js'
import type { MediaSource } from '../shared/playback.js'
import { needsYoutubeMetadata, saveableQueue, VIDEO_QUEUE_LIMIT, type VideoQueue } from '../shared/video-queue.js'
import { bindVideoPanel } from './video-panel.js'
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
  const inlineAdd = element<HTMLButtonElement>('media-queue-add')
  let canOpen = host
  const skip = host ? element<HTMLButtonElement>('queue-skip') : null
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

  const fileChoice = host ? element('file-choice') : null
  const queueFile = host ? element<HTMLButtonElement>('file-queue') : null
  let dropped: File | null = null
  const panel = bindVideoPanel(toolbar, () => {
    setQueueOpen(false)
    resetDrop()
  })

  function resetDrop() {
    dropped = null
    form.hidden = false
    form.classList.remove('file-over')
    if (fileChoice) fileChoice.hidden = true
  }

  function updateControls() {
    const disabled = pending || closed
    const full = queue.items.length >= VIDEO_QUEUE_LIMIT
    pickerToggle.disabled = closed || Boolean(upload)
    if (closed) panel.close()
    submit.disabled = disabled
    for (const button of drawer.querySelectorAll<HTMLButtonElement>('button')) button.disabled = disabled
    if (inlineAdd) {
      inlineAdd.hidden = !canOpen || !selection
      inlineAdd.disabled = disabled || full
    }
    if (queueFile) {
      queueFile.disabled = disabled || full
      queueFile.title = full ? 'Очередь заполнена' : ''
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
    const insidePicker = panel.isOpen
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
    try {
      await request(`${endpoint}/${operation}`, body)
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
    if (close) panel.close()
    showFeedback(success, false, Boolean(success))
    return true
  }

  function selectVideo(videoUrl: string, addToQueue: boolean, consume = false) {
    const body = { url: videoUrl }
    if (addToQueue) return change('queue', { ...body, action: 'add' }, { consume, success: 'Добавлено в очередь.' })
    if (canOpen) return change('source', body, { consume, close: true })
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
    if (event.key !== 'Escape') return
    if (dropped) {
      event.preventDefault()
      resetDrop()
      url.focus()
      return
    }
    if (drawer.hidden) return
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

  form.addEventListener('dragover', (event) => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    const allowed = host && !pending && !closed
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
    form.classList.toggle('file-over', allowed)
  })
  form.addEventListener('dragleave', (event) => {
    if (!(event.relatedTarget instanceof Node && form.contains(event.relatedTarget))) form.classList.remove('file-over')
  })
  form.addEventListener('drop', (event) => {
    form.classList.remove('file-over')
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    if (pending || closed) return
    if (!host) return showFeedback('Файл может загрузить только ведущий.', true)
    const files = event.dataTransfer.files
    if (files.length !== 1) return showFeedback('Перетащите один файл.', true)
    const file = files[0]
    if (!videoFileType(file.name)) return showFeedback('Подойдут файлы MP4 и WebM.', true)
    if (!file.size || file.size > MAX_UPLOAD_BYTES) return showFeedback(`Нужен непустой файл до ${UPLOAD_LIMIT_MIB} МиБ.`, true)
    showFeedback('')
    setQueueOpen(false)
    dropped = file
    form.hidden = true
    element('file-name').textContent = file.name
    if (fileChoice) fileChoice.hidden = false
    element('file-open').focus()
  })

  async function uploadFile(queued: boolean) {
    if (!dropped || pending || closed) return
    const selected = dropped
    const progress = element<HTMLProgressElement>('upload-progress')
    const cancel = element<HTMLButtonElement>('cancel-upload')
    panel.close()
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
      }, 0, queued)
      showFeedback(queued ? 'Файл добавлен в очередь.' : '', false, true)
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
  }

  if (host) {
    element('file-open').addEventListener('click', () => void uploadFile(false))
    queueFile?.addEventListener('click', () => void uploadFile(true))
    element('discard-file').addEventListener('click', () => {
      resetDrop()
      url.focus()
    })
    element('cancel-upload').addEventListener('click', () => upload?.abort())
    window.addEventListener('pagehide', () => upload?.abort())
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
    setAccess(allowed: boolean) {
      if (host || allowed === canOpen) return
      canOpen = allowed
      url.placeholder = allowed ? 'Вставьте ссылку на видео' : 'Предложить видео'
      form.querySelector('label')!.textContent = url.placeholder
      submit.title = allowed ? 'Открыть видео' : 'Отправить ведущему'
      submit.setAttribute('aria-label', submit.title)
      updateControls()
    },
    cancelUpload: () => upload?.abort(),
    hasDraft() {
      return pending || Boolean(url.value) || panel.visible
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
