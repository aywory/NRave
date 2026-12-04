import { uploadedVideoTitle } from '../../shared/uploads.js'
import { messageOf, post } from '../api.js'
import { watchAppUpdates } from '../app-updates.js'
import { bindHomePreview, homePreviewMarkup } from '../home-preview.js'
import { readSavedQueue } from '../room-preferences.js'
import { element, formatTime, header } from '../site-shell.js'
import { readWatchBookmark, type WatchBookmark } from '../watch-bookmark.js'

export function showHome(app: HTMLElement) {
  app.innerHTML = `<div class="home-page">
    ${header(true)}
    <main class="shell home" aria-label="Главная NRAVE">
      <section class="home-actions" aria-label="Просмотр">
        <div class="room-tv">
          <svg class="room-tv-drawing" viewBox="0 0 340 174" fill="none" aria-hidden="true" focusable="false">
            <defs>
              <linearGradient id="room-tv-edge" x1="36" y1="30" x2="308" y2="147" gradientUnits="userSpaceOnUse">
                <stop stop-color="currentColor" stop-opacity=".48" />
                <stop offset=".45" stop-color="currentColor" stop-opacity=".76" />
                <stop offset="1" stop-color="currentColor" stop-opacity=".37" />
              </linearGradient>
              <linearGradient id="room-tv-glass" x1="281" y1="38" x2="54" y2="143" gradientUnits="userSpaceOnUse">
                <stop stop-color="currentColor" stop-opacity=".145" />
                <stop offset=".58" stop-color="currentColor" stop-opacity=".07" />
                <stop offset="1" stop-color="currentColor" stop-opacity=".023" />
              </linearGradient>
            </defs>
            <path d="M168 28 151 9m17 19 24-22M74 153l-7 11m199-11 7 11" stroke="currentColor" stroke-opacity=".58" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
            <rect x="22" y="27" width="296" height="128" rx="20" fill="var(--surface)" stroke="url(#room-tv-edge)" stroke-width="1.25" vector-effect="non-scaling-stroke" />
            <rect x="33" y="38" width="274" height="105" rx="12" fill="url(#room-tv-glass)" stroke="currentColor" stroke-opacity=".24" vector-effect="non-scaling-stroke" />
            <circle cx="287" cy="149" r="1.5" fill="currentColor" fill-opacity=".72" />
          </svg>
          <button class="button primary create-button" id="create-room" type="button">Новая комната
            <svg class="home-door" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 21h16M6 21V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v16M7 4l8-2v19l-8 1V4m5 8v.02"/></svg>
          </button>
        </div>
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
  </div>`

  const previewIdle = bindHomePreview(element('home-preview'))
  const create = element<HTMLButtonElement>('create-room')
  const resume = element<HTMLButtonElement>('resume-room')
  const resumeFile = element<HTMLInputElement>('resume-file')
  const saved = readWatchBookmark()
  const error = element('create-error')
  const uploadProgress = element<HTMLProgressElement>('resume-upload-progress')
  const uploadPanel = element('resume-upload')
  let upload: AbortController | undefined
  watchAppUpdates(() => !create.disabled && previewIdle())
  if (saved) {
    element('resume-title').textContent = saved.title
    element('resume-time').textContent = formatTime(saved.position)
    if (saved.kind === 'file') resume.title = 'Выбрать тот же файл и продолжить просмотр'
    element('home-resume').hidden = false
  }

  async function createRoom(bookmark?: WatchBookmark, file?: File) {
    if (create.disabled) return
    create.disabled = true
    resume.disabled = true
    error.hidden = true
    let roomId: string | undefined
    try {
      await post('/api/session')
      const selection = bookmark?.kind === 'link'
        ? { resume: { url: bookmark.url, position: bookmark.position } } : {}
      const room = await post<{ id: string }>('/api/rooms', { ...selection, queue: readSavedQueue() })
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
      location.assign(`/r/${room.id}`)
    } catch (failure) {
      if (roomId) void post(`/api/rooms/${roomId}/close`).catch(() => {})
      error.textContent = upload?.signal.aborted ? 'Загрузка отменена.'
        : failure instanceof Error && failure.name === 'UploadError' ? failure.message : messageOf(failure)
      error.hidden = false
      create.disabled = false
      resume.disabled = false
    } finally {
      upload = undefined
      uploadPanel.hidden = true
    }
  }

  create.addEventListener('click', () => void createRoom())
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
  window.addEventListener('pagehide', () => upload?.abort())
}
