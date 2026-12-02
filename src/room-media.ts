import { MediaError, parseMediaLink } from '../shared/media-links.js'
import type { MediaSource } from '../shared/playback.js'
import { UPLOAD_LIMIT_MIB } from '../shared/uploads.js'
import { saveableQueue, VIDEO_QUEUE_LIMIT, type VideoQueue } from '../shared/video-queue.js'
import type { VideoSearchResult } from '../shared/video-search.js'
import { bindPlatformPicker, platformPickerMarkup } from './platform-picker.js'
import { saveQueue } from './room-preferences.js'
import type { Role, Suggestion } from './sync.js'
import { bindVideoPicker, videoPickerMarkup } from './video-picker.js'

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

export function mediaToolbarMarkup(host: boolean) {
  const linkLabel = host ? 'Ссылка на видео' : 'Предложить видео'
  const openLabel = host ? 'Открыть видео' : 'Отправить ведущему'
  return `<div id="media-toolbar" class="media-toolbar">
    <form id="media-form" class="media-link">
      <label for="media-url" class="sr-only">${linkLabel}</label>
      <input id="media-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="${host ? 'Вставить ссылку на видео' : linkLabel}" autocomplete="off" required />
      <span id="media-provider" class="media-provider" hidden></span>
      ${host ? '<button id="media-queue-add" class="media-queue-add" type="button" aria-label="Добавить ссылку в очередь" title="Добавить ссылку в очередь" hidden><span aria-hidden="true">+</span> В очередь</button>' : ''}
      <button id="media-submit" class="media-submit" type="submit" aria-label="${openLabel}" title="${openLabel}"><span class="media-arrow" aria-hidden="true"></span></button>
    </form>
    ${platformPickerMarkup()}
    ${host ? `<input id="media-file" type="file" accept="video/mp4,video/webm,.mp4,.webm" aria-label="Файл с компьютера" hidden />
      <button id="choose-file" class="media-icon-button" type="button" aria-label="Файл с компьютера" title="Файл с компьютера · MP4 или WebM до ${UPLOAD_LIMIT_MIB} МиБ"><span class="upload-icon" aria-hidden="true"></span></button>` : ''}
    <button id="queue-toggle" class="media-icon-button" type="button" aria-label="Очередь видео" title="Очередь видео" aria-expanded="false" aria-controls="room-queue"><span class="queue-icon" aria-hidden="true"></span><span id="queue-count" class="queue-count" aria-hidden="true" hidden></span></button>
    ${videoPickerMarkup()}
    <div class="media-popover" id="media-popover" hidden>
      <div id="media-notice" class="media-notice" hidden>
        <p id="media-feedback" role="status"></p>
        ${host ? '<progress id="upload-progress" max="100" value="0" aria-label="Загрузка файла" hidden></progress><button id="cancel-upload" class="text-button" type="button" hidden>Отменить загрузку</button>' : ''}
      </div>
      <section id="room-queue" class="video-queue" aria-labelledby="queue-title" hidden>
        <div class="queue-heading"><h2 id="queue-title">Очередь</h2>${host ? '<button id="queue-skip" class="button secondary queue-skip" type="button" aria-label="Пропустить текущее видео" title="Включить следующее видео" disabled>Пропустить <span aria-hidden="true">⏭</span></button>' : ''}</div>
        ${host ? '<div id="source-suggestion" class="source-suggestion" hidden><div><strong>Гость предложил видео</strong><span id="suggestion-title"></span></div><div class="suggestion-actions"><button id="open-suggestion" class="button secondary" type="button">Открыть</button><button id="queue-suggestion" class="button secondary" type="button">В очередь</button><button id="dismiss-suggestion" class="text-button" type="button">Отклонить</button></div></div>' : ''}
        <p id="queue-empty" class="queue-empty">Очередь пуста</p>
        <ol id="queue-items" class="queue-items" aria-label="Видео в очереди"></ol>
      </section>
    </div>
  </div>`
}

type MediaRequest = <T>(path: string, body?: object, signal?: AbortSignal) => Promise<T>

export function bindRoomMedia(
  toolbar: HTMLElement, roomId: string, role: Role, request: MediaRequest, messageOf: (error: unknown) => string,
) {
  const element = <T extends HTMLElement = HTMLElement>(id: string) => toolbar.querySelector<T>(`#${id}`)!
  const host = role === 'host'
  const dialog = element<HTMLDialogElement>('video-picker')
  const pickerFeedback = element('video-picker-feedback')
  const form = element<HTMLFormElement>('media-form')
  const url = element<HTMLInputElement>('media-url')
  const submit = element<HTMLButtonElement>('media-submit')
  const badge = element('media-provider')
  const popover = element('media-popover')
  const notice = element('media-notice')
  const feedback = element('media-feedback')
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
  let feedbackTimer = 0
  let removal: { trigger: HTMLButtonElement; panel: HTMLElement } | null = null

  const picker = bindVideoPicker(dialog, {
    host,
    async search(provider, query, signal) {
      const { results } = await request<{ results: VideoSearchResult[] }>(`${endpoint}/search`, { provider, query }, signal)
      return results
    },
    pick: selectVideo,
    messageOf,
  })
  const platformPicker = bindPlatformPicker(toolbar, () => {
    setQueueOpen(false)
    showFeedback('')
    picker.open()
  }, async (selectedUrl) => {
    const added = await selectVideo(selectedUrl, false)
    if (!added && !closed && !url.value) {
      url.value = selectedUrl
      updateDraft()
    }
    return added
  })

  function updateControls() {
    const disabled = pending || closed
    const full = queue.items.length >= VIDEO_QUEUE_LIMIT
    platformPicker.setDisabled(disabled, closed)
    picker.setControls(disabled, full)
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

  function updatePopover() {
    popover.hidden = drawer.hidden && notice.hidden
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
    if (open && drawer.hidden) {
      const surface = popover.hidden ? popover : drawer
      surface.classList.add('queue-opening')
    } else if (!open) {
      dismissRemoval()
      popover.classList.remove('queue-opening')
      drawer.classList.remove('queue-opening')
    }
    drawer.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    updatePopover()
  }

  function showFeedback(text: string, error = false, temporary = false) {
    window.clearTimeout(feedbackTimer)
    const message = dialog.open ? pickerFeedback : feedback
    const surface = dialog.open ? pickerFeedback : notice
    message.textContent = text
    message.classList.toggle('error-text', error)
    surface.hidden = !text
    updatePopover()
    if (temporary) feedbackTimer = window.setTimeout(() => {
      message.textContent = ''
      surface.hidden = true
      updatePopover()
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
      if (closed) return false
      if (consume && url.value === draft) {
        url.value = ''
        updateDraft()
      }
      if (close) {
        if (drawer.contains(document.activeElement)) toggle.focus({ preventScroll: true })
        setQueueOpen(false)
        if (dialog.open) dialog.close()
      }
      showFeedback(success, false, Boolean(success))
      return true
    } catch (failure) {
      if (!closed) showFeedback(messageOf(failure), true)
      return false
    } finally {
      pending = false
      updateControls()
    }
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

  element('choose-video').addEventListener('click', () => setQueueOpen(false))
  toggle.addEventListener('click', () => {
    platformPicker.close()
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
      if (!drawer.hidden) setQueueOpen(false)
      if (!pending && !notice.hidden) showFeedback('')
    }
  })
  url.addEventListener('input', () => {
    updateDraft()
    if (!pending && !notice.hidden) showFeedback('')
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
    let upload: AbortController | null = null
    choose.addEventListener('click', () => file.click())
    cancel.addEventListener('click', () => upload?.abort())
    window.addEventListener('pagehide', () => upload?.abort())
    file.addEventListener('change', async () => {
      const selected = file.files?.[0]
      file.value = ''
      if (!selected || pending || closed) return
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
        setQueueOpen(false)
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
    hasDraft() {
      return pending || Boolean(url.value) || platformPicker.active || dialog.open || picker.indexedSearchOpen || !drawer.hidden
    },
    closeQueue() {
      setQueueOpen(false)
      platformPicker.close()
    },
    setMedia(media: MediaSource, terminal: boolean) {
      if (closed !== terminal) {
        closed = terminal
        url.disabled = terminal
        toggle.disabled = terminal
        if (closed) {
          setQueueOpen(false)
          if (dialog.open) dialog.close()
          picker.closeIndexedSearch()
          showFeedback('')
        }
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
      toggle.classList.toggle('has-suggestion', Boolean(value))
    },
    setQueue(value: VideoQueue) {
      if (value.revision <= queue.revision) return
      queue = value
      // An untouched, empty room should not clear the last saved queue.
      if (host && (value.revision > 0 || value.items.length > 0)) saveQueue(saveableQueue(value.items))
      count.textContent = String(value.items.length)
      count.hidden = !value.items.length
      empty.hidden = Boolean(value.items.length)
      if (items.contains(document.activeElement)) toggle.focus({ preventScroll: true })
      dismissRemoval()
      items.replaceChildren(...value.items.map(({ id, media }, index) => {
        const row = document.createElement('li')
        const line = document.createElement('div')
        line.className = 'queue-row'
        row.append(line)
        const copy = document.createElement('div')
        copy.className = 'queue-copy'
        const title = document.createElement('strong')
        const service = platform(media)
        const name = queueTitle(media, service, index)
        title.textContent = name
        title.title = name
        const label = document.createElement('span')
        label.className = 'queue-platform'
        label.textContent = service
        copy.append(title, label)
        line.append(copy)
        if (host) {
          const play = document.createElement('button')
          play.className = 'queue-item-button queue-play'
          play.type = 'button'
          play.title = 'Включить'
          play.setAttribute('aria-label', `Включить ${name}`)
          play.innerHTML = '<span class="play-icon" aria-hidden="true"></span>'
          play.addEventListener('click', () => void change('queue', { action: 'play', id }, { close: true }))
          const remove = document.createElement('button')
          remove.className = 'queue-item-button queue-remove'
          remove.type = 'button'
          remove.title = 'Убрать из очереди'
          remove.setAttribute('aria-label', `Убрать из очереди ${name}`)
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
        return row
      }))
      updateControls()
    },
  }
}
