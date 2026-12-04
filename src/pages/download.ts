import { header } from '../site-shell.js'
import { parseMediaLink } from '../../shared/media-links.js'
import { uploadedVideoTitle } from '../../shared/uploads.js'
import { watchAppUpdates } from '../app-updates.js'
import type { DownloadInfo, DownloadVariant } from '../download-media.js'

type ProviderDownload = {
  title: string
  variants: { height: number | null; width?: number | null; href: string }[]
}

class ProviderDownloadError extends Error {}

function videoUrl(text: string) {
  try {
    const url = new URL(text.trim())
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    if (location.protocol === 'https:' && url.protocol !== 'https:') return null
    url.hash = ''
    return url
  } catch {
    return null
  }
}

function embeddedProvider(url: URL) {
  try {
    const { media } = parseMediaLink(url.href)
    return media.provider === 'file' ? null : media.provider
  } catch {
    return null
  }
}

function videoName(url: URL) {
  const name = url.pathname.split('/').at(-1) || 'Видео'
  let decoded = name
  try { decoded = decodeURIComponent(name) } catch { /* Keep the address spelling if it is malformed. */ }
  return uploadedVideoTitle(decoded.replace(/\.(mp4|webm)$/i, '').replace(/[<>:"|?*]/g, ' '))
}

function qualityRow(label: string, dimensions: string, container: string, control: HTMLElement) {
  const item = document.createElement('li')
  item.innerHTML = '<span class="download-quality"><strong></strong><small></small></span><span class="download-format"></span>'
  item.querySelector('strong')!.textContent = label
  item.querySelector('small')!.textContent = dimensions
  item.querySelector('.download-format')!.textContent = container.toUpperCase()
  control.className = 'button secondary'
  control.textContent = 'Скачать'
  control.setAttribute('aria-label', `Скачать ${label === 'Оригинал' ? 'оригинал' : label}`)
  item.append(control)
  return item
}

export function showDownload(app: HTMLElement) {
  document.title = 'Скачать видео — NRAVE'
  app.innerHTML = `${header()}<main class="shell download-page">
    <h1>Скачать видео</h1>
    <p class="download-hint" id="download-hint">Вставьте ссылку на VK Видео, RUTUBE, MP4 или WebM, чтобы выбрать разрешение.</p>
    <div class="download-card">
      <form id="download-form" novalidate>
        <label class="sr-only" for="download-url">Ссылка на видео</label>
        <div class="download-url-row">
          <input type="url" id="download-url" placeholder="Вставить ссылку на видео" aria-describedby="download-hint" inputmode="url" autocomplete="off" spellcheck="false" enterkeyhint="go" required />
          <button class="button primary" id="check-download" type="submit">Найти видео</button>
        </div>
      </form>
      <div class="download-work" id="download-work" hidden>
        <div><p id="download-action" role="status"></p><progress id="download-progress" max="1" aria-label="Подготовка видео" hidden></progress></div>
        <button class="button secondary" id="cancel-download" type="button">Отменить</button>
      </div>
      <p class="download-notice" id="download-notice" role="status" hidden></p>
      <div class="download-results" id="download-results" hidden>
        <h2 id="download-title"></h2>
        <ul id="download-qualities" aria-label="Разрешение видео"></ul>
      </div>
      <a class="button secondary download-action-link" id="download-original-source" target="_blank" rel="noopener noreferrer" hidden>Открыть исходный файл</a>
      <a class="button secondary download-action-link" id="save-video" hidden>Сохранить файл</a>
    </div>
  </main>`

  const form = app.querySelector<HTMLFormElement>('#download-form')!
  const field = app.querySelector<HTMLInputElement>('#download-url')!
  const check = app.querySelector<HTMLButtonElement>('#check-download')!
  const work = app.querySelector<HTMLElement>('#download-work')!
  const action = app.querySelector<HTMLElement>('#download-action')!
  const progress = app.querySelector<HTMLProgressElement>('#download-progress')!
  const notice = app.querySelector<HTMLElement>('#download-notice')!
  const results = app.querySelector<HTMLElement>('#download-results')!
  const title = app.querySelector<HTMLElement>('#download-title')!
  const qualities = app.querySelector<HTMLUListElement>('#download-qualities')!
  const openFile = app.querySelector<HTMLAnchorElement>('#download-original-source')!
  const save = app.querySelector<HTMLAnchorElement>('#save-video')!
  let operation: AbortController | null = null
  let tools: typeof import('../download-media.js') | undefined

  function report(message: string, error = false) {
    notice.textContent = message
    notice.hidden = !message
    notice.classList.toggle('error-text', error)
  }

  function clearSavedFile() {
    const previous = save.getAttribute('href')
    save.removeAttribute('href')
    save.hidden = true
    if (previous) window.setTimeout(() => URL.revokeObjectURL(previous), 1000)
  }

  function resetResults() {
    results.hidden = true
    qualities.replaceChildren()
    openFile.hidden = true
    openFile.removeAttribute('href')
    clearSavedFile()
    report('')
  }

  function setBusy(busy: boolean) {
    field.disabled = check.disabled = busy
    for (const button of qualities.querySelectorAll('button')) button.disabled = busy
    work.hidden = !busy
  }

  async function run(label: string, task: (signal: AbortSignal) => Promise<void>, checkOnly = false) {
    if (operation) return
    const controller = new AbortController()
    operation = controller
    const timer = checkOnly ? window.setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), 25_000) : undefined
    action.textContent = label
    progress.hidden = true
    progress.removeAttribute('value')
    report('')
    setBusy(true)
    try {
      await task(controller.signal)
    } catch (error) {
      const reason = controller.signal.reason
      if (reason?.name === 'TimeoutError') report('Источник отвечает слишком долго. Попробуйте ещё раз.', true)
      else if (controller.signal.aborted) report('Действие отменено.')
      else if (error instanceof ProviderDownloadError || (tools && error instanceof tools.VideoDownloadError)) report(error.message, true)
      else report('Браузеру не удалось получить видео по этой ссылке.', true)
    } finally {
      window.clearTimeout(timer)
      setBusy(false)
      operation = null
    }
  }

  function offerOpenFile(url: URL) {
    if (!/\.(mp4|webm)$/i.test(url.pathname)) return
    openFile.href = url.href
    openFile.hidden = false
  }

  function showResults(name: string, rows: HTMLLIElement[]) {
    title.textContent = name
    qualities.replaceChildren(...rows)
    results.hidden = false
  }

  async function findProviderVideo(url: URL, signal: AbortSignal) {
    const response = await fetch('/api/download/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.href }),
      signal,
    })
    const info = await response.json() as ProviderDownload & { error?: string }
    if (!response.ok) throw new ProviderDownloadError(info.error || 'Источник не предоставил видео для скачивания.')
    signal.throwIfAborted()
    const rows = info.variants.map(({ height, width, href }) => {
      const link = document.createElement('a')
      link.href = href
      link.download = ''
      if (link.origin !== location.origin) {
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      }
      return qualityRow(height ? `${height}p` : 'Оригинал', width && height ? `${width} × ${height}` : '', 'mp4', link)
    })
    showResults(info.title, rows)
  }

  function showQualities(url: URL, info: DownloadInfo) {
    const media = tools!
    const name = videoName(url)
    const rows = [undefined, ...info.variants].map((variant: DownloadVariant | undefined) => {
      const container = variant?.container ?? info.container
      const label = variant ? `${variant.height}p` : 'Оригинал'
      const dimensions = variant ? '' : `${info.width} × ${info.height}`
      const button = document.createElement('button')
      button.type = 'button'
      button.addEventListener('click', () => {
        clearSavedFile()
        openFile.hidden = true
        void run(variant ? `Готовим видео в ${label}…` : 'Получаем оригинал…', async (signal) => {
          if (variant) progress.hidden = false
          let blob: Blob
          try {
            blob = variant ? await media.downloadResized(url, variant, signal, (fraction) => { progress.value = fraction })
              : await media.downloadOriginal(url, container, signal)
          } catch (error) {
            if (!variant && !signal.aborted) offerOpenFile(url)
            throw error
          }
          signal.throwIfAborted()
          save.href = URL.createObjectURL(blob)
          save.download = `${name}${variant ? `-${label}` : ''}.${container}`
          save.hidden = false
          save.click()
        })
      })
      return qualityRow(label, dimensions, container, button)
    })
    showResults(name, rows)
    if (!info.variants.length && info.height > 240) report('Для этого файла в браузере доступно исходное разрешение.')
  }

  app.querySelector('#cancel-download')!.addEventListener('click', () => operation?.abort())
  field.addEventListener('input', resetResults)
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    resetResults()
    const url = videoUrl(field.value)
    if (!url) {
      report('Вставьте действительную HTTPS-ссылку на видеофайл.', true)
      field.focus()
      return
    }
    const provider = embeddedProvider(url)
    if (provider === 'youtube') {
      report('Сейчас скачивание доступно для VK Видео, RUTUBE и прямых ссылок MP4 или WebM.', true)
      return
    }
    if (provider === 'vk' || provider === 'rutube') {
      void run('Ищем доступные качества…', (signal) => findProviderVideo(url, signal), true)
      return
    }
    void run('Проверяем видео…', async (signal) => {
      tools ??= await import('../download-media.js')
      let info: DownloadInfo
      try {
        info = await tools.inspectDownload(url, signal)
      } catch (error) {
        if (!signal.aborted && !(error instanceof tools.VideoDownloadError)) offerOpenFile(url)
        throw error
      }
      signal.throwIfAborted()
      showQualities(url, info)
    }, true)
  })
  watchAppUpdates(() => !operation && !field.value.trim())
}
