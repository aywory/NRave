import { uploadedVideoTitle } from '../../shared/uploads.js'
import { messageOf, post, setRoomConnection } from '../api.js'
import { watchAppUpdates } from '../app-updates.js'
import '../home.css'
import { startSnow } from '../home-snow.js'
import { parseRoomLink } from '../room-link.js'
import { readSavedQueue, setSavedQueueRoom } from '../room-preferences.js'
import { cinemaBrand, element, formatTime } from '../site-shell.js'
import { readWatchBookmark, type WatchBookmark } from '../watch-bookmark.js'

const homeScene = `<div class="home-page">
    <div class="home-mist" aria-hidden="true"></div>
    <div class="home-forest" aria-hidden="true">
      <div class="home-ridge"><div class="home-clouds"></div></div>
    </div>
    <canvas class="home-snow" aria-hidden="true"></canvas>
    <header class="home-header">
      ${cinemaBrand}
      <button class="home-motion" type="button" hidden>Включить анимацию</button>
    </header>`

async function requestRoom(options: object) {
  await post('/api/session')
  const room = await post<{ id: string; connectionId: string }>('/api/rooms', options)
  setRoomConnection(room.connectionId)
  return room
}

export function showClosedRoom(app: HTMLElement) {
  document.title = 'Комната закрыта — NRAVE'
  app.innerHTML = `${homeScene}
    <main class="home closed-room">
      <section class="home-actions">
        <h1><span>Комната</span> <span>закрыта</span></h1>
        <p id="room-error">Эта ссылка больше не действует.</p>
        <div class="home-buttons">
          <a href="/"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7"/></svg>На главную</a>
          <button id="new-room" type="button">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>Создать комнату
          </button>
        </div>
        <p class="error-text" id="create-error" role="alert" hidden></p>
      </section>
    </main>
  </div>`
  startSnow(app.querySelector<HTMLElement>('.home-page')!)
  const create = element<HTMLButtonElement>('new-room')
  const error = element('create-error')
  watchAppUpdates(() => !create.disabled)
  create.addEventListener('click', async () => {
    create.disabled = true
    error.hidden = true
    try {
      const room = await requestRoom({})
      setSavedQueueRoom(room.id, [])
      location.assign(`/r/${room.id}`)
    } catch (failure) {
      error.textContent = messageOf(failure)
      error.hidden = false
      create.disabled = false
    }
  })
  window.addEventListener('pageshow', event => { if (event.persisted) create.disabled = false })
}

export function showHome(app: HTMLElement) {
  app.innerHTML = `${homeScene}
    <main class="home" aria-label="Главная NRAVE">
      <section class="home-actions" aria-label="Просмотр">
        <h1><span>Смотрим</span> <span>вместе?</span></h1>
        <div class="home-buttons">
          <button id="create-room" type="button">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16"/></svg>
            Создать комнату
          </button>
          <button id="toggle-join" type="button" aria-expanded="false" aria-controls="join-form">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.8 1.8M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.8-1.8"/></svg>
            Войти по ссылке
          </button>
        </div>
        <form class="home-join" id="join-form" aria-labelledby="join-label" novalidate hidden>
          <label class="sr-only" id="join-label" for="join-link">Войти по ссылке в комнату</label>
          <div class="home-join-row">
            <span class="home-join-icon" aria-hidden="true"></span>
            <input id="join-link" type="url" placeholder="Ссылка на комнату" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" required />
            <button class="button" id="join-room" type="submit">Войти</button>
          </div>
          <p class="error-text" id="join-error" role="alert" hidden>Вставьте ссылку на комнату NRAVE.</p>
        </form>
        <ul class="home-sources" aria-label="Источники видео"><li>YouTube</li><li>VK Видео</li><li>RUTUBE</li><li>Свой файл</li></ul>
        <section class="saved-queue" id="saved-queue" hidden>
          <label><input type="checkbox" id="restore-queue" autocomplete="off" /> <span id="restore-label"></span></label>
          <details><summary>Проверить ссылки</summary>
            <p>Если перенести очередь, все участники увидят ссылки, включая параметры доступа.</p>
            <ol id="saved-queue-items"></ol>
          </details>
        </section>
        <div class="home-resume" id="home-resume" hidden>
          <button class="home-resume-button" id="resume-room" type="button">
            <span class="home-resume-icon" aria-hidden="true"></span>
            <span class="home-resume-copy">
              <span>Продолжить с <span id="resume-time"></span></span>
              <strong id="resume-title"></strong>
            </span>
          </button>
          <input id="resume-file" type="file" accept=".mp4,.webm,video/mp4,video/webm" hidden />
          <div class="home-resume-upload" id="resume-upload" hidden>
            <progress id="resume-upload-progress" max="100" value="0" aria-label="Загрузка видео для комнаты"></progress>
            <button class="text-button" id="cancel-resume-upload" type="button">Отменить</button>
          </div>
        </div>
        <p class="error-text" id="create-error" role="alert" hidden></p>
      </section>
    </main>
  </div>`

  startSnow(app.querySelector<HTMLElement>('.home-page')!)
  const joinForm = element<HTMLFormElement>('join-form')
  const toggleJoin = element<HTMLButtonElement>('toggle-join')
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
  watchAppUpdates(() => !create.disabled && !restore.checked && joinForm.hidden && !joinLink.value.trim())
  if (saved) {
    element('resume-title').textContent = saved.title
    element('resume-time').textContent = formatTime(saved.position)
    if (saved.duration && Number.isFinite(saved.duration) && saved.duration > 0) {
      resume.style.setProperty('--watched', Math.min(100, saved.position / saved.duration * 100) + '%')
    }
    if (saved.kind === 'file') resume.title = 'Выбрать тот же файл и продолжить просмотр'
    element('home-resume').hidden = false
  }

  function setOpeningRoom(opening: boolean) {
    create.disabled = opening
    restore.disabled = opening
    resume.disabled = opening
    toggleJoin.disabled = opening
    join.disabled = opening
  }

  async function createRoom(bookmark?: WatchBookmark, file?: File) {
    if (create.disabled) return
    const queue = restore.checked ? savedQueue : []
    setOpeningRoom(true)
    error.hidden = true
    let roomId: string | undefined
    try {
      const selection = bookmark?.kind === 'link'
        ? { resume: { url: bookmark.url, position: bookmark.position } } : {}
      const room = await requestRoom(queue.length ? { ...selection, queue } : selection)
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
  function setJoinVisible(visible: boolean) {
    joinForm.hidden = !visible
    toggleJoin.setAttribute('aria-expanded', String(visible))
    if (visible) joinLink.focus()
    else toggleJoin.focus()
  }
  toggleJoin.addEventListener('click', () => setJoinVisible(Boolean(joinForm.hidden)))
  joinForm.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setJoinVisible(false)
  })
  joinForm.addEventListener('submit', (event) => {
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
