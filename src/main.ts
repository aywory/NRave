import { DEMO_DURATION, otherRole, shouldWaitForIssue } from '../shared/playback.js'
import { CHAT_LIMIT } from '../shared/chat.js'
import { uploadedVideoTitle } from '../shared/uploads.js'
import { watchAppUpdates } from './app-updates.js'
import { bindChat } from './chat.js'
import { bindRoomMedia, mediaToolbarMarkup } from './room-media.js'
import { RoomPlayer, type PlayerView, type Presence, type Role } from './sync.js'
import { readWatchBookmark, trackWatchBookmark, type WatchBookmark } from './watch-bookmark.js'
import './style.css'

const app = document.querySelector<HTMLDivElement>('#app')!
const brand = `<a class="brand" href="/" aria-label="NRAVE, главная"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">NRAVE</span></a>`
const themeStorageKey = 'nrave-theme'
const themes = [
  { id: 'graphite', name: 'Графит' },
  { id: 'night', name: 'Ночной эфир' },
  { id: 'cinema', name: 'Кинозал' },
] as const

function applyTheme(preference: string | null) {
  const theme = themes.find(({ id }) => id === preference) ?? themes[0]
  const root = document.documentElement
  root.dataset.theme = theme.id
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--page').trim())
  return theme.id
}

function themePickerMarkup() {
  const current = document.documentElement.dataset.theme
  return `<div class="theme-picker" id="theme-picker" role="radiogroup" aria-label="Тема оформления" hidden>
    ${themes.map(({ id, name }) => `<label class="theme-option">
      <input class="sr-only" type="radio" name="nrave-theme" value="${id}" ${id === current ? 'checked' : ''} />
      <span class="theme-swatch" data-theme="${id}" aria-hidden="true"></span>
      <span>${name}</span><span class="theme-check" aria-hidden="true"></span>
    </label>`).join('')}
  </div>`
}

class ApiError extends Error {}

async function post<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  const data = await response.json()
  if (!response.ok) throw new ApiError(data.error)
  return data as T
}

function messageOf(error: unknown) {
  return error instanceof ApiError ? error.message : 'Связь с сервером прервалась. Попробуйте ещё раз.'
}

function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

function header() {
  return `<header class="site-header"><div class="shell header-inner">${brand}<a class="privacy-link" href="/privacy" target="_blank" rel="noopener">Конфиденциальность</a></div></header>`
}

const youtubeTerms = '<a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener">Условия YouTube</a>'
const googlePrivacy = '<a href="https://policies.google.com/privacy" target="_blank" rel="noopener">Политика Google</a>'

function showPrivacy() {
  document.title = 'Конфиденциальность — NRAVE'
  app.innerHTML = `${header()}<main class="shell message-page privacy-page">
    <h1>Конфиденциальность и условия</h1>
    <p>NRAVE создаёт анонимную сессию в cookie, чтобы браузер мог вернуться на своё место в комнате. Cookie действует два дня с последнего входа. Сервер хранит выбранную ссылку, позицию, очередь видео, роли, последнее предложение и до 80 сообщений. Чат доступен участникам комнаты. Смена гостя очищает чат. Когда ведущий закрывает комнату, сервер удаляет её данные. Через 24 часа комната перестаёт открываться, а данные удаляются при очистке истёкших комнат.</p>
    <p>При загрузке видео NRAVE хранит временную копию для участников комнаты. Доступ заканчивается при смене видео, закрытии комнаты или через 24 часа с её создания. Истёкшие файлы удаляются при очистке комнат.</p>
    <p>Для «Продолжить просмотр» браузер ведущего сохраняет ссылку или название файла и последнюю позицию. Закладка удаляется вместе с данными сайта.</p>
    <p>При просмотре браузер обращается к выбранному источнику видео. Плееры YouTube, VK Видео и RUTUBE могут использовать собственные cookie, получать данные подключения и показывать рекламу. NRAVE использует YouTube API Services для проверки возможности встраивания и управления плеером.</p>
    <p>При подключении YouTube вы соглашаетесь с условиями сервиса YouTube и политикой конфиденциальности NRAVE. Согласие хранится в вашем браузере и удаляется вместе с данными сайта. ${youtubeTerms}, ${googlePrivacy}.</p>
  </main>`
  watchAppUpdates(() => true)
}

function showHome() {
  app.innerHTML = `<div class="home-page">
    ${header()}
    <main class="shell home">
      <div class="home-copy">
        <h1>Видео и чат. <span>Одна комната.</span></h1>
        <p>Друг войдёт по твоей ссылке и увидит видео с той же позиции.</p>
        <button class="button primary create-button" id="create-room" type="button">Создать комнату<span class="home-arrow" aria-hidden="true"></span></button>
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
      </div>
      <figure class="home-preview" aria-label="Пример комнаты с видео и чатом">
        <div class="home-preview-frame" aria-hidden="true">
          <div class="home-preview-header">
            <span class="brand home-preview-brand"><span class="brand-mark"></span>NRAVE</span>
            <span class="home-preview-address">youtu.be/R6MlUcmOul8</span>
          </div>
          <div class="home-preview-layout">
            <div class="home-preview-player">
              <div class="home-preview-stage"><img id="home-preview-image" width="960" height="400" alt="" /></div>
              <div class="home-preview-controls">
                <span class="home-preview-play"><span class="play-icon"></span></span>
                <span class="home-preview-progress"></span>
                <span class="home-preview-time">03:22 / 12:14</span>
              </div>
            </div>
            <div class="home-preview-chat">
              <p class="home-preview-peer">Северный Енот</p>
              <div class="home-preview-messages">
                <p>Я на месте.<time>21:14</time></p>
                <p>Включаю!<time>21:14</time></p>
              </div>
              <div class="home-preview-compose">Сообщение</div>
            </div>
          </div>
        </div>
        <figcaption>
          <span>Пример комнаты</span>
          <span class="home-preview-credit"><a href="https://mango.blender.org/about/" target="_blank" rel="noopener">Tears of Steel</a> · Blender Foundation · <a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noopener">CC BY 3.0</a> · кадр обрезан</span>
        </figcaption>
      </figure>
    </main>
  </div>`

  const image = element<HTMLImageElement>('home-preview-image')
  void import('./assets/home-room-preview.jpg?inline').then(({ default: source }) => {
    image.src = source
  }).catch(() => { /* The landing page works if the preview image fails to load. */ })

  const create = element<HTMLButtonElement>('create-room')
  const resume = element<HTMLButtonElement>('resume-room')
  const resumeFile = element<HTMLInputElement>('resume-file')
  const saved = readWatchBookmark()
  const error = element('create-error')
  const uploadProgress = element<HTMLProgressElement>('resume-upload-progress')
  const uploadPanel = element('resume-upload')
  let upload: AbortController | undefined
  watchAppUpdates(() => !create.disabled)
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
        ? { resume: { url: bookmark.url, position: bookmark.position } } : undefined
      const room = await post<{ id: string }>('/api/rooms', selection)
      roomId = room.id
      if (file) {
        upload = new AbortController()
        uploadProgress.value = 0
        uploadPanel.hidden = false
        const { uploadVideo } = await import('./upload.js')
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

function showRoomError(detail: string) {
  app.innerHTML = `${header()}<main class="shell message-page"><h1>Вход в комнату</h1><p id="room-error" role="alert"></p><a class="button secondary" href="/">На главную</a></main>`
  element('room-error').textContent = detail
  watchAppUpdates(() => true)
}

function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  return `${hours ? `${hours}:` : ''}${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function updateSeekFill(slider: HTMLInputElement) {
  const duration = Number(slider.max)
  const fill = duration > 0 ? slider.valueAsNumber / duration * 100 : 0
  slider.style.setProperty('--seek-fill', `${fill}%`)
}

function memberStatus(member: Presence[Role], fallback: string) {
  if (!member.online) return fallback
  if (member.ready) return 'Готов к просмотру'
  if (member.issue === 'ad') return 'Смотрит рекламу'
  if (member.issue === 'loading') return 'Загружает видео'
  return 'Подключён'
}

function renderPresence(presence: Presence, role: Role) {
  const labels = {
    'member-count': `${Number(presence.host.online) + Number(presence.guest.online)} / 2`,
    'host-status': memberStatus(presence.host, 'Переподключается'),
    'guest-status': memberStatus(presence.guest, presence.guestJoined ? 'Переподключается' : 'Ожидаем вход'),
  }
  for (const [id, label] of Object.entries(labels)) {
    const status = element(id)
    if (status.textContent !== label) status.textContent = label
  }
  const other = role === 'host' ? presence.guest : presence.host
  element('chat-panel').dataset.peerOnline = String(other.online)
  if (role === 'host') {
    element('invite-room').hidden = presence.guestJoined
    const replace = element('replace-guest')
    replace.hidden = !presence.guestJoined
    replace.dataset.epoch = String(presence.guestEpoch)
  }
}

function renderRoom(roomId: string, role: Role) {
  const host = role === 'host'
  document.title = 'Комната просмотра — NRAVE'
  document.body.classList.add('room-page')
  app.innerHTML = `<div class="room-screen" id="room-screen">
    <header class="site-header room-header">
      <div class="shell header-inner">${brand}
        ${mediaToolbarMarkup(host)}
        <div class="room-tools">
          <button class="room-action-button media-visibility" id="media-visibility" type="button" aria-label="Свернуть панель видео" title="Свернуть панель видео" aria-controls="media-toolbar" aria-expanded="true"><span class="media-visibility-icon" aria-hidden="true"></span></button>
          ${host ? '<button class="room-action-button" id="invite-room" type="button" aria-label="Скопировать приглашение" title="Скопировать ссылку и пригласить друга"><span class="copy-icon" aria-hidden="true"></span></button>' : ''}
          <div id="room-menu" class="room-menu" data-open="false">
            <button id="room-menu-toggle" class="room-menu-toggle" type="button" aria-label="Действия комнаты" title="Действия комнаты" aria-expanded="false" aria-controls="room-menu-panel"><span aria-hidden="true"></span></button>
            <div id="room-menu-panel" class="room-menu-panel" inert>
              <div class="room-menu-clip">
                <div class="room-menu-list" role="group" aria-label="Действия комнаты">
                  ${host ? `<button id="replace-guest" type="button" aria-label="Сменить гостя" title="Сменить гостя" hidden><span class="room-menu-icon" aria-hidden="true">⇄</span><span class="room-menu-label">Сменить гостя</span></button>
                  <button id="transfer-control" type="button" aria-label="Передать управление" title="Передать управление" hidden><span class="room-menu-icon" aria-hidden="true">⏯︎</span><span class="room-menu-label">Передать управление</span></button>
                  <button id="close-room" type="button" aria-label="Закрыть комнату" title="Закрыть комнату"><span class="room-menu-icon" aria-hidden="true">×</span><span class="room-menu-label">Закрыть комнату</span></button>` : '<a href="/" aria-label="Выйти из комнаты" title="Выйти из комнаты"><span class="room-menu-icon" aria-hidden="true">↪</span><span class="room-menu-label">Выйти из комнаты</span></a>'}
                  <a href="/privacy" target="_blank" rel="noopener" aria-label="Конфиденциальность" title="Конфиденциальность"><span class="room-menu-icon" aria-hidden="true">ⓘ</span><span class="room-menu-label">Конфиденциальность</span></a>
                  <button id="theme-toggle" type="button" aria-label="Сменить тему" title="Сменить тему" aria-expanded="false" aria-controls="theme-picker"><span class="theme-icon" aria-hidden="true"></span></button>
                </div>
              </div>
            </div>
            ${themePickerMarkup()}
          </div>
        </div>
      </div>
      ${host ? `<p id="invite-status" class="invite-status" role="status" hidden></p><section id="invite-dialog" class="shell invite-panel" aria-labelledby="invite-title" hidden>
        <div class="dialog-header"><h2 id="invite-title">Приглашение</h2><button type="button" class="dialog-close" id="dismiss-invite" aria-label="Закрыть приглашение">×</button></div>
        <div class="invite-row"><label for="invite-url" class="sr-only">Ссылка-приглашение</label><input id="invite-url" class="invite-url" type="url" readonly /><button class="button primary" id="copy-invite" type="button">Скопировать ссылку</button></div>
        <p id="copy-feedback" role="status">Ссылка действует 30 минут.</p>
      </section><p class="shell error-text" id="invite-error" role="alert" hidden></p>` : ''}
    </header>
    <main class="shell room-layout">
        <h1 class="sr-only">Комната просмотра</h1>
        <div class="room-main">
        <section class="player-panel" aria-labelledby="media-title">
          <h2 class="sr-only" id="media-title">Тестовое видео</h2>
          <div class="player-stage" id="player-stage"><span class="player-placeholder">Загружаем видео…</span></div>
          <div class="controls">
            <button class="transport-button" id="transport" type="button" aria-label="Воспроизвести" title="Воспроизвести" ${host ? '' : 'hidden'} disabled><span class="play-icon" aria-hidden="true"></span></button>
            <input id="seek" aria-label="Перемотка" class="seek" type="range" min="0" max="${DEMO_DURATION}" value="0" step="0.1" ${host ? '' : 'hidden'} disabled />
            <div class="guest-transport" id="passive-transport" ${host ? 'hidden' : ''}><span class="play-icon" id="guest-transport-icon" aria-hidden="true"></span><span class="sr-only" id="guest-transport-state">На паузе</span></div>
            <progress id="progress" class="progress" value="0" max="${DEMO_DURATION}" aria-label="Позиция видео" ${host ? 'hidden' : ''}></progress>
            <div class="control-tray"><span class="time"><span id="position">00:00</span><span class="time-total" id="duration"> / 01:00</span></span><button class="control-button sound-button" id="sound" type="button" aria-label="Включить звук" title="Включить звук" hidden><span class="speaker-icon" aria-hidden="true"></span></button></div>
          </div>
          <div class="connection-badge" id="connection" role="status"><span class="status-dot" aria-hidden="true"></span><span id="connection-text">Подключаемся</span></div>
          <div class="player-message" id="player-message" hidden><span id="player-message-text" role="status"></span><button class="button secondary" id="player-action" type="button" hidden></button></div>
          <div class="player-message consent" id="youtube-consent" hidden>
            <div><strong>Подключить YouTube</strong><p>Плеер обращается к YouTube и может показывать рекламу. Продолжая, вы принимаете условия YouTube и политику NRAVE.</p><p>${youtubeTerms} · ${googlePrivacy} · <a href="/privacy" target="_blank" rel="noopener">Политика NRAVE</a></p></div>
            <button class="button primary" id="allow-youtube" type="button">Подключить YouTube</button>
          </div>
        </section>
        </div>
        <section class="chat-panel" id="chat-panel" aria-labelledby="chat-title">
          <div class="chat-heading">
            <div class="chat-identity">
              <div class="chat-name">
                <h2 id="chat-title">Чат</h2>
                <span id="peer-position" class="chat-peer-time" title="Позиция собеседника" hidden></span>
              </div>
              <span id="playback-owner" class="chat-watch-state" role="status" hidden></span>
            </div>
            <div class="chat-watch">
              <div class="chat-presence" role="status"><span class="status-dot" aria-hidden="true"></span><span id="host-status" ${host ? 'class="sr-only"' : ''}>Подключаемся</span><span id="guest-status" ${host ? '' : 'class="sr-only"'}>Ожидаем вход</span><span id="member-count" class="sr-only">0 / 2</span></div>
              <button class="wait-button" id="wait-for-peer" type="button" hidden>Подождать</button>
              <span id="watch-wait-state" class="chat-watch-state" role="status" hidden></span>
            </div>
          </div>
          <div class="chat-history">
            <div class="chat-thread">
              <div id="chat-log" class="chat-log" role="log" tabindex="0" aria-label="Сообщения комнаты" aria-live="polite" aria-relevant="additions"><ul id="chat-messages"></ul></div>
              <div id="chat-scrollbar" class="chat-scrollbar" aria-hidden="true" hidden><span class="chat-scroll-thumb"></span></div>
              <button id="chat-new" class="button secondary chat-new" type="button" hidden>Новые сообщения</button>
            </div>
            <span id="chat-typing" class="chat-typing" role="status" hidden>Печатает…</span>
          </div>
          <p id="chat-feedback" class="chat-feedback" role="status" hidden></p>
          <form id="chat-form" class="chat-form">
            <div id="chat-reply" class="chat-reply" hidden>
              <div class="chat-reply-copy"><strong id="chat-reply-author"></strong><span id="chat-reply-text"></span></div>
              <button id="cancel-reply" class="cancel-reply" type="button" aria-label="Отменить ответ" title="Отменить ответ"><span aria-hidden="true">×</span></button>
            </div>
            <label for="chat-input" class="sr-only">Сообщение</label><textarea id="chat-input" rows="1" maxlength="${CHAT_LIMIT}" enterkeyhint="send" placeholder="Сообщение"></textarea>
            <button id="chat-emoji-toggle" class="chat-emoji-toggle" type="button" aria-label="Эмодзи" title="Добавить эмодзи" aria-controls="chat-emoji-picker" aria-expanded="false"><span class="emoji-icon" aria-hidden="true"></span></button>
            <button id="chat-send" class="button primary chat-send" type="submit" aria-label="Отправить" title="Отправить" disabled><span class="chat-send-icon" aria-hidden="true"></span></button>
          </form>
          <div id="chat-emoji-picker" class="chat-emoji-picker" role="group" aria-label="Эмодзи для сообщения" hidden></div>
          <div id="chat-actions" class="chat-actions" role="group" aria-label="Действия с сообщением" hidden>
            <div id="chat-reaction-options" class="chat-reaction-options" role="group" aria-label="Реакции"></div>
            <button id="chat-reply-action" class="chat-reply-action" type="button"><span aria-hidden="true">↩</span> Ответить</button>
          </div>
        </section>
    </main>
    </div>`

  const stage = element('player-stage')
  const transport = element<HTMLButtonElement>('transport')
  const seek = element<HTMLInputElement>('seek')
  const progress = element<HTMLProgressElement>('progress')
  const passive = element('passive-transport')
  const wait = element<HTMLButtonElement>('wait-for-peer')
  const waitingStatus = element('watch-wait-state')
  const controlStatus = element('playback-owner')
  const peerPosition = element('peer-position')
  const transfer = host ? element<HTMLButtonElement>('transfer-control') : null
  const peerRole = otherRole(role)
  const rememberPosition = host ? trackWatchBookmark() : undefined
  const connection = element('connection')
  const connectionText = element('connection-text')
  const position = element('position')
  const totalTime = element('duration')
  const mediaTitle = element('media-title')
  const sound = element<HTMLButtonElement>('sound')
  const playerMessage = element('player-message')
  const playerMessageText = element('player-message-text')
  const playerAction = element<HTMLButtonElement>('player-action')
  const media = bindRoomMedia(element('media-toolbar'), roomId, role, post, messageOf)
  const chat = bindChat(element('chat-panel'), roomId, role,
    (text, replyTo, retryId) => player.sendChat(text, replyTo, retryId), (typing) => player.sendTyping(typing),
    (sequence, reaction) => player.sendReaction(sequence, reaction))
  const connectionLabels = {
    connecting: 'Подключаемся', connected: 'Подключено', resuming: 'Сверяем позицию', reconnecting: 'Переподключение',
    replaced: 'Комната в другой вкладке', closed: 'Комната закрыта', removed: 'Доступ завершён',
  }
  let view: PlayerView
  let dragging = false
  let seekDraft: number | null = null
  let presence: Presence | undefined
  let presenceAt = 0
  let actionForMessage: (() => void) | undefined

  function renderViewingActions() {
    const connected = view.connection === 'connected'
    const ownsControls = view.controller === role
    const peer = presence?.[peerRole]
    const peerTime = view.peerPosition === null ? '' : formatTime(view.peerPosition)
    if (peerPosition.textContent !== peerTime) peerPosition.textContent = peerTime
    peerPosition.hidden = !peerTime
    controlStatus.hidden = !connected || !presence?.guestJoined
    const owner = ownsControls ? 'Управляешь ты' : host ? 'Управляет гость' : 'Управляет ведущий'
    if (controlStatus.textContent !== owner) controlStatus.textContent = owner

    wait.hidden = !connected || !view.playing || view.preparing || Boolean(view.waitingFor)
      || !presence?.[role].ready || !peer?.online || !shouldWaitForIssue(peer.issue, (peer.issueFor ?? 0) + performance.now() - presenceAt)
    waitingStatus.hidden = !connected || !view.waitingFor
    const waitLabel = view.canContinue ? 'Можно продолжать' : 'Общий просмотр на паузе'
    if (waitingStatus.textContent !== waitLabel) waitingStatus.textContent = waitLabel

    if (transfer) {
      transfer.hidden = !presence?.guest.online && view.controller !== 'guest'
      transfer.disabled = !connected
      const label = view.controller === 'guest' ? 'Вернуть управление' : 'Передать управление'
      if (transfer.title !== label) {
        transfer.title = label
        transfer.setAttribute('aria-label', label)
        transfer.querySelector('.room-menu-label')!.textContent = label
      }
    }
  }

  function renderView(next: PlayerView) {
    view = next
    const label = connectionLabels[view.connection]
    if (connectionText.textContent !== label) connectionText.textContent = label
    connection.dataset.state = view.connection
    connection.hidden = view.connection === 'connected' || view.connection === 'closed' || view.connection === 'removed' || view.connection === 'replaced' || view.connection === 'reconnecting'
    chat.setConnection(view.connection)
    stage.setAttribute('aria-busy', String(view.preparing || view.buffering))
    rememberPosition?.(view)
    renderViewingActions()

    const ownsControls = view.controller === role
    transport.hidden = seek.hidden = !ownsControls
    progress.hidden = passive.hidden = ownsControls
    if (!ownsControls) {
      dragging = false
      seekDraft = null
    }
    if (!dragging && seekDraft === null) {
      position.textContent = formatTime(view.position)
      seek.max = String(view.duration ?? 1)
      seek.value = String(view.position)
      updateSeekFill(seek)
    }
    totalTime.textContent = view.duration === null ? '' : ` / ${formatTime(view.duration)}`
    progress.max = view.duration ?? Math.max(1, view.position)
    progress.value = view.position
    const enabled = ownsControls && view.connection === 'connected' && (view.ready || (view.playing && !view.error))
    transport.disabled = !enabled || (!view.playing && !view.canContinue)
    seek.disabled = !enabled || view.duration === null
    const playLabel = view.playing ? 'Пауза' : view.waitingFor ? 'Продолжить' : 'Воспроизвести'
    transport.setAttribute('aria-label', playLabel)
    transport.title = playLabel
    transport.classList.toggle('playing', view.playing)
    element('guest-transport-state').textContent = view.actualPlaying ? 'Идёт просмотр' : 'На паузе'
    element('guest-transport-icon').classList.toggle('paused-icon', !view.actualPlaying)
    if (mediaTitle.textContent !== view.media.title) mediaTitle.textContent = view.media.title
    const demo = view.media.provider === 'demo'
    const terminal = view.connection === 'closed' || view.connection === 'removed'
    const tapToPlay = view.needsActivation && (demo || view.media.provider === 'file') && !view.error
    if (stage.hasAttribute('data-tap-to-play') !== tapToPlay) {
      stage.toggleAttribute('data-tap-to-play', tapToPlay)
      if (tapToPlay) {
        stage.tabIndex = 0
        stage.setAttribute('role', 'button')
        stage.setAttribute('aria-label', 'Запустить видео')
      } else {
        stage.removeAttribute('tabindex')
        stage.removeAttribute('role')
        stage.removeAttribute('aria-label')
      }
    }
    media.setMedia(view.media, terminal)
    sound.hidden = demo || !view.ready || terminal
    if (terminal) {
      element('chat-panel').dataset.peerOnline = 'false'
    }
    const soundLabel = view.muted ? 'Включить звук' : 'Выключить звук'
    sound.setAttribute('aria-label', soundLabel)
    sound.title = soundLabel
    sound.setAttribute('aria-pressed', String(!view.muted))
    element('youtube-consent').hidden = !view.consentNeeded

    let notice = ''
    let buttonLabel = ''
    actionForMessage = undefined
    if (view.connection === 'replaced') {
      notice = 'Просмотр открыт в другой вкладке.'
      buttonLabel = 'Смотреть здесь'
      actionForMessage = () => player.reconnect()
    } else if (view.connection === 'closed') {
      notice = 'Комната закрыта.'
      buttonLabel = 'На главную'
      actionForMessage = () => location.assign('/')
    } else if (view.connection === 'removed') {
      notice = 'Ведущий передал место другому гостю.'
      buttonLabel = 'На главную'
      actionForMessage = () => location.assign('/')
    } else if (view.connection === 'reconnecting') {
      notice = 'Восстанавливаем соединение с комнатой.'
      buttonLabel = 'Подключиться снова'
      actionForMessage = () => player.reconnect()
    } else if (view.error) {
      notice = view.error
      buttonLabel = 'Повторить загрузку'
      actionForMessage = () => player.retryMedia()
    } else if (view.needsActivation) {
      notice = tapToPlay ? 'Нажмите на видео для запуска.' : 'Нажмите Play в плеере.'
    } else if (view.advertising) {
      notice = 'Идёт реклама. После неё плеер вернётся к общей позиции.'
    } else if (view.preparing) {
      notice = 'Готовим синхронный запуск…'
    } else if (view.startError) {
      notice = view.startError
    } else if (!view.consentNeeded && (view.buffering || (view.connection === 'connected' && !view.ready))) {
      notice = 'Загружаем видео…'
    }
    if (playerMessageText.textContent !== notice) playerMessageText.textContent = notice
    playerMessage.hidden = !notice
    if (playerAction.textContent !== buttonLabel) playerAction.textContent = buttonLabel
    playerAction.hidden = !actionForMessage
  }

  const player = new RoomPlayer(stage, roomId, role, renderView, (members) => {
    presence = members
    presenceAt = performance.now()
    renderPresence(members, role)
    chat.setPeerName(!host || members.guestJoined ? members.guestEpoch : null)
    chat.setPeerTyping(members[peerRole].typingFor ?? 0, members.guestEpoch)
  }, media.setSuggestion, media.setQueue, chat.receive)
  const screen = element('room-screen')
  bindMediaVisibility(screen, media.closeQueue)
  fitMobileRoom(screen)
  const chatInput = element<HTMLTextAreaElement>('chat-input')
  const roomMenu = element('room-menu')
  const dismissRoomMenu = bindRoomMenu(roomMenu)
  watchAppUpdates(() => !view.playing && !view.actualPlaying && !view.buffering && !view.advertising
    && roomMenu.dataset.open !== 'true' && !media.hasDraft() && !chatInput.value && !screen.querySelector(
      '#chat-reply:not([hidden]), #chat-actions:not([hidden]), #chat-emoji-picker:not([hidden]), #invite-dialog:not([hidden]), #invite-room:disabled, #replace-guest:disabled',
    ))
  screen.addEventListener('click', (event) => {
    if (event.isTrusted && view.needsActivation && stage.hasAttribute('data-tap-to-play')) player.resumeFromGesture()
  }, { capture: true })
  stage.addEventListener('keydown', (event) => {
    if (!event.isTrusted || !stage.hasAttribute('data-tap-to-play') || (event.key !== 'Enter' && event.key !== ' ')) return
    event.preventDefault()
    player.resumeFromGesture()
  })
  playerAction.addEventListener('click', () => actionForMessage?.())
  element('allow-youtube').addEventListener('click', () => player.allowYouTube())
  sound.addEventListener('click', () => player.toggleSound())
  wait.addEventListener('click', () => player.waitForPeer())
  transfer?.addEventListener('click', () => {
    if (presence && player.transferControl(otherRole(view.controller), presence.guestEpoch)) dismissRoomMenu()
  })
  transport.addEventListener('click', () => player.control(view.playing ? 'pause' : 'play'))
  seek.addEventListener('pointerdown', () => { dragging = true })
  seek.addEventListener('pointerup', () => { dragging = false })
  for (const event of ['pointercancel', 'blur']) {
    seek.addEventListener(event, () => {
      dragging = false
      seekDraft = null
    })
  }
  seek.addEventListener('input', () => {
    seekDraft = seek.valueAsNumber
    position.textContent = formatTime(seekDraft)
    updateSeekFill(seek)
  })
  seek.addEventListener('change', () => {
    const selected = seekDraft ?? seek.valueAsNumber
    seekDraft = null
    dragging = false
    player.control('seek', selected)
  })
  if (host) bindInvite(roomId, dismissRoomMenu)
}

function bindRoomMenu(menu: HTMLElement) {
  const toggle = element<HTMLButtonElement>('room-menu-toggle')
  const panel = element('room-menu-panel')
  const themeToggle = element<HTMLButtonElement>('theme-toggle')
  const themePicker = element('theme-picker')

  function setThemePickerOpen(open: boolean) {
    if (!open && themePicker.contains(document.activeElement)) themeToggle.focus({ preventScroll: true })
    themePicker.hidden = !open
    themeToggle.setAttribute('aria-expanded', String(open))
    if (open) themePicker.querySelector<HTMLInputElement>('input:checked')?.focus({ preventScroll: true })
  }

  function setOpen(open: boolean) {
    if (!open) {
      if (panel.contains(document.activeElement) || themePicker.contains(document.activeElement)) toggle.focus({ preventScroll: true })
      setThemePickerOpen(false)
    }
    panel.inert = !open
    menu.dataset.open = String(open)
    toggle.setAttribute('aria-expanded', String(open))
  }

  toggle.addEventListener('click', () => setOpen(menu.dataset.open !== 'true'))
  themeToggle.addEventListener('click', () => setThemePickerOpen(Boolean(themePicker.hidden)))
  themePicker.addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement)) return
    const theme = applyTheme(target.value)
    try { localStorage.setItem(themeStorageKey, theme) } catch { /* The selection still applies to this page. */ }
  })
  document.addEventListener('click', (event) => {
    if (menu.dataset.open === 'true' && event.target instanceof Node && !menu.contains(event.target)) setOpen(false)
  })
  menu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || menu.dataset.open !== 'true') return
    event.preventDefault()
    if (!themePicker.hidden) {
      themeToggle.focus({ preventScroll: true })
      setThemePickerOpen(false)
      return
    }
    setOpen(false)
  })
  panel.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('a')) setOpen(false)
  })

  return () => setOpen(false)
}

function bindMediaVisibility(screen: HTMLElement, closeQueue: () => void) {
  const toggle = element<HTMLButtonElement>('media-visibility')
  const key = 'nrave-media-collapsed'

  function setCollapsed(collapsed: boolean) {
    screen.dataset.mediaCollapsed = String(collapsed)
    toggle.setAttribute('aria-expanded', String(!collapsed))
    const label = collapsed ? 'Показать панель видео' : 'Свернуть панель видео'
    toggle.setAttribute('aria-label', label)
    toggle.title = label
  }

  try { setCollapsed(localStorage.getItem(key) === '1') } catch { setCollapsed(false) }
  toggle.addEventListener('click', () => {
    const collapsed = screen.dataset.mediaCollapsed !== 'true'
    if (collapsed) closeQueue()
    setCollapsed(collapsed)
    try { localStorage.setItem(key, collapsed ? '1' : '0') } catch { /* The current room still works. */ }
  })
}

function fitMobileRoom(screen: HTMLElement) {
  const viewport = window.visualViewport
  if (!viewport) return
  const phoneLayout = window.matchMedia('(max-width: 760px), (max-height: 520px) and (pointer: coarse)')
  const chatInput = screen.querySelector('#chat-input')
  let frame = 0
  let viewportWidth = 0
  let fullHeight = 0
  let keyboard: 'chat' | 'form' | null = null
  function resize() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const { width, height, offsetTop, scale } = viewport!
      if (!phoneLayout.matches || scale > 1.05) {
        screen.style.removeProperty('--visible-height')
        screen.style.removeProperty('--visible-top')
        delete screen.dataset.keyboard
        viewportWidth = 0
        fullHeight = 0
        keyboard = null
        return
      }
      const active = document.activeElement
      const editing = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement && !active.readOnly
      const available = Math.max(height, window.innerHeight)
      if (Math.abs(width - viewportWidth) > 24 || (!editing && keyboard === null)) fullHeight = available
      else fullHeight = Math.max(fullHeight, available)
      viewportWidth = width
      screen.style.setProperty('--visible-height', `${Math.floor(height)}px`)
      screen.style.setProperty('--visible-top', `${Math.round(offsetTop)}px`)

      // Some web views shrink both heights. Keep the full height until the keyboard has closed.
      let nextKeyboard = keyboard
      if (height + 120 >= fullHeight) nextKeyboard = null
      else if (editing) nextKeyboard = active === chatInput ? 'chat' : 'form'
      if (nextKeyboard === keyboard) return
      keyboard = nextKeyboard
      if (keyboard) screen.dataset.keyboard = keyboard
      else delete screen.dataset.keyboard
      if (keyboard === 'form') active?.closest('form')?.scrollIntoView({ block: 'nearest' })
    })
  }
  viewport.addEventListener('resize', resize)
  viewport.addEventListener('scroll', resize)
  window.addEventListener('resize', resize)
  screen.addEventListener('focusin', resize)
  screen.addEventListener('focusout', resize)
  resize()
}

async function copyInviteWhenReady(link: Promise<string>) {
  const clipboard = navigator.clipboard
  if (typeof ClipboardItem === 'function' && typeof clipboard?.write === 'function') {
    // Start the clipboard write during the click while the link is still being issued.
    const data = link.then((value) => new Blob([value], { type: 'text/plain' }))
    void data.catch(() => {})
    try {
      await clipboard.write([new ClipboardItem({ 'text/plain': data })])
      return
    } catch { /* Try the text API if this browser does not support deferred clipboard items. */ }
  }
  await clipboard.writeText(await link)
}

function bindInvite(roomId: string, dismissRoomMenu: () => void) {
  const invite = element<HTMLButtonElement>('invite-room')
  const dialog = element('invite-dialog')
  const url = element<HTMLInputElement>('invite-url')
  const feedback = element('copy-feedback')
  const status = element('invite-status')
  const error = element('invite-error')
  const replace = element<HTMLButtonElement>('replace-guest')
  let statusTimer = 0
  async function showInvite(operation: 'invite' | 'replace-guest') {
    const button = operation === 'invite' ? invite : replace
    button.disabled = true
    error.hidden = true
    status.hidden = true
    window.clearTimeout(statusTimer)
    const link = post<{ token: string }>(`/api/rooms/${roomId}/${operation}`, operation === 'replace-guest' ? { epoch: Number(replace.dataset.epoch) } : undefined)
      .then(({ token }) => `${location.origin}/r/${roomId}#invite=${token}`)
    const copying = operation === 'invite' && copyInviteWhenReady(link).then(() => true, () => false)
    try {
      url.value = await link
      dismissRoomMenu()
      if (await copying) {
        dialog.hidden = true
        status.textContent = 'Ссылка скопирована'
        status.hidden = false
        statusTimer = window.setTimeout(() => { status.hidden = true }, 2500)
        return
      }
      feedback.textContent = operation === 'invite' ? 'Скопируйте выделенную ссылку.' : 'Ссылка действует 30 минут.'
      dialog.hidden = false
      url.focus()
      url.select()
    } catch (failure) {
      error.textContent = messageOf(failure)
      error.hidden = false
    } finally {
      button.disabled = false
    }
  }
  invite.addEventListener('click', () => void showInvite('invite'))
  replace.addEventListener('click', () => {
    if (window.confirm('Сменить гостя? Текущий гость потеряет доступ, а чат очистится.')) void showInvite('replace-guest')
  })
  element('dismiss-invite').addEventListener('click', () => { dialog.hidden = true })
  element('copy-invite').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url.value)
      feedback.textContent = 'Ссылка скопирована'
    } catch {
      url.focus()
      url.select()
      feedback.textContent = 'Скопируйте выделенную ссылку'
    }
  })
  element('close-room').addEventListener('click', async () => {
    if (!window.confirm('Закрыть комнату для обоих участников?')) return
    error.hidden = true
    try {
      await post(`/api/rooms/${roomId}/close`)
      location.assign('/')
    } catch (failure) {
      error.textContent = messageOf(failure)
      error.hidden = false
    }
  })
}

async function enterRoom(roomId: string) {
  app.innerHTML = `${header()}<main class="shell message-page"><p role="status">Открываем комнату…</p></main>`
  try {
    await post('/api/session')
    const invite = new URLSearchParams(location.hash.slice(1)).get('invite')
    const { role } = await post<{ role: Role }>(`/api/rooms/${roomId}/join`, { invite })
    if (location.hash) history.replaceState(null, '', location.pathname)
    renderRoom(roomId, role)
  } catch (failure) {
    showRoomError(messageOf(failure))
  }
}

let savedTheme: string | null = null
try { savedTheme = localStorage.getItem(themeStorageKey) } catch { /* Use the default when storage is unavailable. */ }
applyTheme(savedTheme)

const route = location.pathname.match(/^\/r\/([A-Za-z0-9_-]{16})\/?$/)
if (route) {
  window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).has('invite')) location.reload()
  })
  void enterRoom(route[1])
} else if (location.pathname === '/privacy') showPrivacy()
else showHome()
