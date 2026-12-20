import { uploadedVideoTitle } from '../../shared/uploads.js'
import { messageOf, post, setRoomConnection } from '../api.js'
import { watchAppUpdates } from '../app-updates.js'
import { bindHomePreview, homePreviewMarkup } from '../home-preview.js'
import { parseRoomLink } from '../room-link.js'
import { readSavedQueue, setSavedQueueRoom } from '../room-preferences.js'
import { element, formatTime, header, privacyLink } from '../site-shell.js'
import { readWatchBookmark, type WatchBookmark } from '../watch-bookmark.js'

export function showHome(app: HTMLElement) {
  app.innerHTML = `<div class="home-page">
    ${header('download')}
    <main class="shell home" aria-label="Главная NRAVE">
      <section class="home-actions" aria-label="Просмотр">
        <button class="button primary create-button" id="create-room" type="button">Новая комната
          <svg class="home-door" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 21h16M6 21V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v16M7 4l8-2v19l-8 1V4m5 8v.02"/></svg>
        </button>
        <section class="saved-queue" id="saved-queue" hidden>
          <label><input type="checkbox" id="restore-queue" autocomplete="off" /> <span id="restore-label"></span></label>
          <details><summary>Проверить ссылки</summary>
            <p>Если перенести очередь, все участники увидят ссылки, включая параметры доступа.</p>
            <ol id="saved-queue-items"></ol>
          </details>
        </section>
        <form class="home-join" id="join-form" aria-labelledby="join-label" novalidate>
          <label class="sr-only" id="join-label" for="join-link">Войти по ссылке в комнату</label>
          <div class="home-join-row">
            <span class="home-join-icon" aria-hidden="true"></span>
            <input id="join-link" type="url" placeholder="Ссылка на комнату" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" required />
            <button class="button" id="join-room" type="submit">Войти</button>
          </div>
          <p class="error-text" id="join-error" role="alert" hidden>Вставьте ссылку на комнату NRAVE.</p>
        </form>
        <div class="home-resume" id="home-resume" hidden>
          <button class="home-resume-button" id="resume-room" type="button">
            <span class="home-resume-icon" aria-hidden="true"><span class="play-icon"></span></span>
            <span class="home-resume-copy"><strong>Продолжить просмотр</strong><span id="resume-title"></span></span>
            <time id="resume-time" class="home-resume-time"></time>
          </button>
          <input id="resume-file" type="file" accept=".mp4,.webm,video/mp4,video/webm" hidden />
          <div class="home-resume-upload" id="resume-upload" hidden>
            <progress id="resume-upload-progress" max="100" value="0" aria-label="Загрузка видео для комнаты"></progress>
            <button class="text-button" id="cancel-resume-upload" type="button">Отменить</button>
          </div>
        </div>
        <p class="error-text" id="create-error" role="alert" hidden></p>
        <ul class="home-sources" aria-label="Источники видео"><li>YouTube</li><li>VK Видео</li><li>RUTUBE</li><li>Свой файл</li></ul>
      </section>
      ${homePreviewMarkup()}
    </main>
    <footer class="home-footer">${privacyLink}</footer>
  </div>`

  const previewIdle = bindHomePreview(element('home-preview'))
  const create = element<HTMLButtonElement>('create-room')
  const resume = element<HTMLButtonElement>('resume-room')
  const join = element<HTMLButtonElement>('join-room')
  const joinLink = element<HTMLInputElement>('join-link')
  const joinError = element('join-error')
  const resumeFile = element<HTMLInputElement>('resume-file')
  const saved = readWatchBookmark()
  const error = element('create-error')
  const uploadProgress = element<HTMLProgressElement>('resume-upload-progress')
  const uploadPanel = element('resume-upload')
  const restore = element<HTMLInputElement>('restore-queue')
  let savedQueue = readSavedQueue()
  function showSavedQueue() {
    restore.checked = false
    element('saved-queue').hidden = !savedQueue.length
    element('restore-label').textContent = `Перенести прошлую очередь (${savedQueue.length})`
    element('saved-queue-items').replaceChildren(...savedQueue.map(({ title, url }) => {
      const row = document.createElement('li')
      const address = document.createElement('span')
      address.textContent = url
      row.append(title, address)
      return row
    }))
  }
  showSavedQueue()
  let upload: AbortController | undefined
  watchAppUpdates(() => !create.disabled && !restore.checked && !joinLink.value.trim() && previewIdle())
  if (saved) {
    element('resume-title').textContent = saved.title
    element('resume-time').textContent = formatTime(saved.position)
    if (saved.kind === 'file') resume.title = 'Выбрать тот же файл и продолжить просмотр'
    element('home-resume').hidden = false
  }

  function setOpeningRoom(opening: boolean) {
    create.disabled = opening
    restore.disabled = opening
    resume.disabled = opening
    join.disabled = opening
  }

  async function createRoom(bookmark?: WatchBookmark, file?: File) {
    if (create.disabled) return
    const queue = restore.checked ? savedQueue : []
    setOpeningRoom(true)
    error.hidden = true
    let roomId: string | undefined
    try {
      await post('/api/session')
      const selection = bookmark?.kind === 'link'
        ? { resume: { url: bookmark.url, position: bookmark.position } } : {}
      const room = await post<{ id: string; connectionId: string }>('/api/rooms', queue.length ? { ...selection, queue } : selection)
      setRoomConnection(room.connectionId)
      roomId = room.id
      if (file) {
        upload = new AbortController()
        uploadProgress.value = 0
        uploadPanel.hidden = false
        const { uploadVideo } = await import('../upload.js')
        await uploadVideo(`/api/rooms/${room.id}`, file, upload.signal, (fraction) => {
          uploadProgress.value = Math.floor(fraction * 100)
        }, bookmark?.position)
      }
      setSavedQueueRoom(room.id, queue)
      location.assign(`/r/${room.id}`)
    } catch (failure) {
      if (roomId) void post(`/api/rooms/${roomId}/close`).catch(() => {})
      error.textContent = upload?.signal.aborted ? 'Загрузка отменена.'
        : failure instanceof Error && failure.name === 'UploadError' ? failure.message : messageOf(failure)
      error.hidden = false
      setOpeningRoom(false)
    } finally {
      upload = undefined
      uploadPanel.hidden = true
    }
  }

  create.addEventListener('click', () => void createRoom())
  element<HTMLFormElement>('join-form').addEventListener('submit', (event) => {
    event.preventDefault()
    if (join.disabled) return
    const url = parseRoomLink(joinLink.value)
    if (url) {
      setOpeningRoom(true)
      location.assign(url.href)
      return
    }
    joinLink.setAttribute('aria-invalid', 'true')
    joinLink.setAttribute('aria-describedby', joinError.id)
    joinError.hidden = false
    joinLink.focus()
  })
  joinLink.addEventListener('input', () => {
    joinLink.removeAttribute('aria-invalid')
    joinLink.removeAttribute('aria-describedby')
    joinError.hidden = true
  })
  resume.addEventListener('click', () => {
    if (saved?.kind === 'file') resumeFile.click()
    else if (saved) void createRoom(saved)
  })
  resumeFile.addEventListener('change', () => {
    const file = resumeFile.files?.[0]
    resumeFile.value = ''
    if (!file || saved?.kind !== 'file') return
    if (uploadedVideoTitle(file.name) !== saved.title || (saved.size !== undefined && file.size !== saved.size)) {
      error.textContent = 'Выберите тот же файл, который смотрели в прошлый раз.'
      error.hidden = false
      return
    }
    void createRoom(saved, file)
  })
  element('cancel-resume-upload').addEventListener('click', () => upload?.abort())
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return
    setOpeningRoom(false)
    savedQueue = readSavedQueue()
    showSavedQueue()
  })
  window.addEventListener('pagehide', () => upload?.abort())
}
