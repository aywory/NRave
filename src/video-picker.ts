import { VIDEO_SEARCH_QUERY_LIMIT, type VideoSearchProvider, type VideoSearchResult } from '../shared/video-search.js'
import { bindIndexedVideoSearch } from './indexed-video-search.js'

const sources = { youtube: 'YouTube', rutube: 'RUTUBE', vk: 'VK Видео', link: 'По ссылке' }
type Source = keyof typeof sources

export function videoPickerMarkup(host: boolean) {
  const linkLabel = host ? 'Ссылка на видео' : 'Предложить видео'
  const openLabel = host ? 'Открыть видео' : 'Отправить ведущему'
  return `<dialog id="video-picker" class="video-picker" aria-labelledby="video-picker-title">
    <div class="video-picker-body">
      <div class="dialog-header">
        <h2 id="video-picker-title">Выбрать видео</h2>
        <button id="video-picker-close" class="dialog-close" type="button" aria-label="Закрыть выбор видео">×</button>
      </div>
      <div class="video-picker-sources" role="group" aria-label="Источник видео">
        ${Object.entries(sources).map(([id, label]) => `<button type="button" data-video-source="${id}" aria-pressed="${id === 'youtube'}">${label}</button>`).join('')}
      </div>
      <button id="indexed-search-launch" class="button secondary" type="button" hidden>Искать по названию</button>
      <form id="video-search-form" class="video-search-form">
        <label class="sr-only" for="video-search-query">Название видео</label>
        <input id="video-search-query" type="search" placeholder="Название видео" autocomplete="off" required minlength="2" maxlength="${VIDEO_SEARCH_QUERY_LIMIT}" />
        <button class="button" type="submit">Найти</button>
      </form>
      <form id="media-form" class="media-link" hidden>
        <label for="media-url" class="sr-only">${linkLabel}</label>
        <input id="media-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="Вставить ссылку на видео" autocomplete="off" required />
        <span id="media-provider" class="media-provider" hidden></span>
        ${host ? '<button id="media-queue-add" class="media-queue-add" type="button" aria-label="Добавить ссылку в очередь" hidden><span aria-hidden="true">+</span> В очередь</button>' : ''}
        <button id="media-submit" class="media-submit" type="submit" aria-label="${openLabel}" title="${openLabel}"><span class="media-arrow" aria-hidden="true"></span></button>
      </form>
      <p id="video-picker-feedback" class="video-picker-status" role="status" hidden></p>
      <p id="video-search-status" class="video-picker-status" role="status" hidden></p>
      <a id="video-search-attribution" class="video-search-attribution" target="_blank" rel="noopener noreferrer" hidden><img alt="YouTube" width="84" height="20" /></a>
      <ul id="video-search-results" class="video-search-results" aria-label="Найденные видео" hidden></ul>
    </div>
  </dialog>`
}

export function bindVideoPicker(dialog: HTMLDialogElement, {
  host, search, pick, sourceChanged, messageOf,
}: {
  host: boolean
  search: (provider: VideoSearchProvider, query: string, signal: AbortSignal) => Promise<VideoSearchResult[]>
  pick: (url: string, addToQueue: boolean) => void
  sourceChanged: () => void
  messageOf: (error: unknown) => string
}) {
  const searchForm = dialog.querySelector<HTMLFormElement>('#video-search-form')!
  const query = dialog.querySelector<HTMLInputElement>('#video-search-query')!
  const submit = searchForm.querySelector<HTMLButtonElement>('button')!
  const linkForm = dialog.querySelector<HTMLFormElement>('#media-form')!
  const url = dialog.querySelector<HTMLInputElement>('#media-url')!
  const status = dialog.querySelector<HTMLElement>('#video-search-status')!
  const results = dialog.querySelector<HTMLUListElement>('#video-search-results')!
  const attribution = dialog.querySelector<HTMLAnchorElement>('#video-search-attribution')!
  const feedback = dialog.querySelector<HTMLElement>('#video-picker-feedback')!
  const sourceButtons = dialog.querySelectorAll<HTMLButtonElement>('[data-video-source]')
  const indexedLaunch = dialog.querySelector<HTMLButtonElement>('#indexed-search-launch')!
  const indexed = bindIndexedVideoSearch(dialog.closest<HTMLElement>('#room-screen')!, host, pick)
  let source: Source = 'youtube'
  let lookup: AbortController | null = null
  let disabled = false
  let queueFull = false

  function showStatus(text: string, error = false) {
    status.textContent = text
    status.classList.toggle('error-text', error)
    status.hidden = !text
  }

  function updateControls() {
    submit.disabled = disabled || lookup !== null
    indexedLaunch.disabled = disabled
    for (const tab of sourceButtons) tab.disabled = disabled
    for (const button of results.querySelectorAll('button')) {
      button.disabled = disabled || (queueFull && button.classList.contains('video-result-queue'))
    }
  }

  indexedLaunch.addEventListener('click', () => {
    if (disabled || !indexed || (source !== 'vk' && source !== 'rutube')) return
    dialog.close()
    void indexed.show(source)
  })

  function cancelLookup() {
    if (!lookup) return
    lookup.abort()
    lookup = null
    showStatus('')
    updateControls()
  }

  function renderResults(videos: VideoSearchResult[], title: string) {
    if (source === 'youtube' && videos.length) {
      const original = new URL('https://www.youtube.com/results')
      original.searchParams.set('search_query', title)
      attribution.href = original.href
      attribution.querySelector('img')!.src = 'https://www.gstatic.com/youtube/img/branding/youtubelogo/svg/youtubelogo_dark.svg'
      attribution.hidden = false
    }
    results.replaceChildren(...videos.map((video) => {
      const row = document.createElement('li')
      const select = document.createElement('button')
      select.type = 'button'
      select.className = 'video-result-select'
      select.title = video.title
      select.setAttribute('aria-label', `${host ? 'Открыть' : 'Предложить'} ${video.title}`)
      select.addEventListener('click', () => pick(video.url, false))

      const cover = document.createElement('span')
      cover.className = 'video-result-cover'
      if (video.thumbnail) {
        const image = document.createElement('img')
        image.src = video.thumbnail
        image.alt = ''
        image.loading = 'lazy'
        image.addEventListener('error', () => image.remove(), { once: true })
        cover.append(image)
      }
      const copy = document.createElement('span')
      copy.className = 'video-result-copy'
      const title = document.createElement('strong')
      title.textContent = video.title
      copy.append(title)
      if (video.channel) {
        const channel = document.createElement('span')
        channel.textContent = video.channel
        copy.append(channel)
      }
      select.append(cover, copy)
      row.append(select)
      if (host) {
        const add = document.createElement('button')
        add.className = 'media-queue-add video-result-queue'
        add.type = 'button'
        add.textContent = 'В очередь'
        add.setAttribute('aria-label', `Добавить в очередь ${video.title}`)
        add.addEventListener('click', () => pick(video.url, true))
        row.append(add)
      }
      return row
    }))
    results.hidden = videos.length === 0
    showStatus(videos.length ? '' : 'Видео не найдены. Попробуйте другое название.')
  }

  searchForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (disabled || (source !== 'youtube' && source !== 'rutube')) return
    const title = query.value.trim().replace(/\s+/g, ' ')
    if (title.length < 2) {
      showStatus('Введите хотя бы два символа.', true)
      return
    }
    cancelLookup()
    const controller = new AbortController()
    lookup = controller
    results.replaceChildren()
    results.hidden = true
    attribution.hidden = true
    feedback.hidden = true
    showStatus(`Ищем на ${sources[source]}…`)
    updateControls()
    try {
      const videos = await search(source, title, controller.signal)
      if (lookup === controller) renderResults(videos, title)
    } catch (error) {
      if (lookup === controller) showStatus(messageOf(error), true)
    } finally {
      if (lookup === controller) {
        lookup = null
        updateControls()
      }
    }
  })

  for (const button of sourceButtons) button.addEventListener('click', () => {
    const next = button.dataset.videoSource as Source
    if (next === source) return
    source = next
    cancelLookup()
    results.replaceChildren()
    results.hidden = true
    attribution.hidden = true
    showStatus('')
    feedback.hidden = true
    const byIndex = Boolean(indexed) && (source === 'rutube' || source === 'vk')
    const byLink = source === 'vk' || source === 'link' || byIndex
    indexedLaunch.hidden = !byIndex
    searchForm.hidden = byLink
    linkForm.hidden = !byLink
    url.placeholder = source === 'vk' || source === 'rutube' ? `Ссылка на ролик ${sources[source]}` : 'Вставить ссылку на видео'
    for (const tab of sourceButtons) tab.setAttribute('aria-pressed', String(tab === button))
    sourceChanged()
  })

  dialog.querySelector('#video-picker-close')!.addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close() })
  dialog.addEventListener('close', () => {
    cancelLookup()
    feedback.hidden = true
  })

  return {
    get source() { return source },
    get indexedSearchOpen() { return Boolean(indexed?.open) },
    closeIndexedSearch() { indexed?.close() },
    open() {
      dialog.showModal()
      dialog.querySelector<HTMLButtonElement>('[data-video-source][aria-pressed="true"]')!.focus({ preventScroll: true })
    },
    setControls(busy: boolean, full: boolean) {
      disabled = busy
      queueFull = full
      updateControls()
    },
  }
}
