import { otherRole, shouldWaitForIssue } from '../../shared/playback.js'
import { CHAT_LIMIT, NICKNAME_LIMIT, normalizeNickname } from '../../shared/chat.js'
import type { SavedQueuedVideo } from '../../shared/video-queue.js'
import { messageOf, post } from '../api.js'
import { watchAppUpdates } from '../app-updates.js'
import { bindChat } from '../chat.js'
import { chatKeyboardMarkup } from '../chat-keyboard.js'
import { mediaToolbarMarkup } from '../media-toolbar.js'
import { bindRoomMedia } from '../room-media.js'
import { nicknameStorageKey, readNickname, saveNickname, saveQueue } from '../room-preferences.js'
import { brand, element, formatTime, googlePrivacy, header, youtubeTerms } from '../site-shell.js'
import type { Presence, Role } from '../room-protocol.js'
import { RoomPlayer, type PlayerView } from '../sync.js'
import { applyTheme, themePickerMarkup, themeStorageKey } from '../theme.js'
import { trackWatchBookmark } from '../watch-bookmark.js'

function showRoomError(app: HTMLElement, detail: string) {
  app.innerHTML = `${header()}<main class="shell message-page"><h1>Вход в комнату</h1><p id="room-error" role="alert"></p><a class="button secondary" href="/">На главную</a></main>`
  element('room-error').textContent = detail
  watchAppUpdates(() => true)
}

function memberStatus(member: Presence[Role] | undefined, offlineLabel: string) {
  if (!member?.online) return { state: 'waiting', label: offlineLabel }
  if (member.issue === 'error') return { state: 'error', label: 'Ошибка воспроизведения у собеседника' }
  if (member.ready) return { state: 'ready', label: 'Готов к просмотру' }
  if (member.issue === 'ad') return { state: 'waiting', label: 'Смотрит рекламу' }
  if (member.issue === 'loading') return { state: 'waiting', label: 'Загружает видео' }
  return { state: 'waiting', label: 'Ожидаем готовности собеседника' }
}

function renderPresence(presence: Presence, role: Role) {
  const count = element('member-count')
  const label = `${Number(presence.host.online) + Number(presence.guest.online)} / 2`
  if (count.textContent !== label) count.textContent = label
  if (role === 'host') {
    element('invite-room').hidden = presence.guestJoined
    const replace = element('replace-guest')
    replace.hidden = !presence.guestJoined
    replace.dataset.epoch = String(presence.guestEpoch)
  }
}

function renderRoom(app: HTMLElement, roomId: string, role: Role) {
  const host = role === 'host'
  document.title = 'Комната просмотра — NRAVE'
  document.body.classList.add('room-page')
  app.innerHTML = `<div class="room-screen" id="room-screen">
    <header class="site-header room-header">
      <div class="shell header-inner">${brand}
        <div class="room-tools">
          ${mediaToolbarMarkup(host)}
          ${host ? '<button class="room-action-button" id="invite-room" type="button" aria-label="Скопировать приглашение" title="Скопировать ссылку и пригласить друга"><span class="copy-icon" aria-hidden="true"></span></button>' : ''}
          <div id="room-menu" class="room-menu" data-open="false">
            <button id="room-menu-toggle" class="room-menu-toggle" type="button" aria-label="Действия комнаты" title="Действия комнаты" aria-expanded="false" aria-controls="room-menu-panel"><span aria-hidden="true"></span></button>
            <div id="room-menu-panel" class="room-menu-panel" inert>
              <div class="room-menu-clip">
                <div class="room-menu-list" role="group" aria-label="Действия комнаты">
                  ${host ? `<button id="replace-guest" type="button" aria-label="Сменить гостя" title="Сменить гостя" hidden><span class="room-menu-icon" aria-hidden="true">⇄</span><span class="room-menu-label">Сменить гостя</span></button>
                  <button id="transfer-control" type="button" aria-label="Передать управление" title="Передать управление" hidden><span class="room-menu-icon" aria-hidden="true">⏯︎</span><span class="room-menu-label">Передать управление</span></button>
                  <button id="close-room" type="button" aria-label="Закрыть комнату" title="Закрыть комнату" aria-haspopup="dialog" aria-controls="close-room-dialog"><span class="room-menu-icon" aria-hidden="true">×</span><span class="room-menu-label">Закрыть комнату</span></button>` : '<a href="/" aria-label="Выйти из комнаты" title="Выйти из комнаты"><span class="room-menu-icon" aria-hidden="true">↪</span><span class="room-menu-label">Выйти из комнаты</span></a>'}
                  <a href="/privacy" target="_blank" rel="noopener" aria-label="Конфиденциальность" title="Конфиденциальность"><span class="room-menu-icon" aria-hidden="true">ⓘ</span><span class="room-menu-label">Конфиденциальность</span></a>
                  <button id="theme-toggle" type="button" aria-label="Сменить тему" title="Сменить тему" aria-expanded="false" aria-controls="theme-picker"><span class="theme-icon" aria-hidden="true"></span></button>
                  <button id="profile-toggle" type="button" aria-label="Профиль" title="Профиль" aria-expanded="false" aria-controls="room-profile"><span class="profile-icon" aria-hidden="true"></span></button>
                </div>
              </div>
            </div>
            ${themePickerMarkup()}
            <form id="room-profile" class="room-profile" aria-labelledby="nickname-label" hidden>
              <label for="room-nickname" id="nickname-label">Никнейм</label>
              <input id="room-nickname" type="text" maxlength="${NICKNAME_LIMIT}" placeholder="Случайный ник" autocomplete="off" enterkeyhint="done" />
              <div class="profile-footer"><small>Сохраняется в этом браузере</small><button type="submit" class="button primary">Сохранить</button></div>
            </form>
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
            <div class="chat-name">
              <span id="peer-status" class="status-dot chat-presence" data-state="waiting" role="status" title="Подключаемся"><span id="peer-status-label" class="sr-only">Подключаемся</span></span>
              <h2 id="chat-title">Чат</h2>
              <span id="peer-position" class="chat-peer-time" title="Позиция собеседника" hidden></span>
            </div>
            <div class="chat-watch">
              <button class="wait-button" id="wait-for-peer" type="button" hidden>Подождать</button>
              <span id="watch-wait-state" class="chat-watch-state" role="status" hidden></span>
            </div>
            <span id="member-count" class="sr-only">0 / 2</span>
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
            <button id="chat-keyboard-toggle" class="chat-keyboard-toggle" type="button" aria-label="Компактная клавиатура" title="Компактная клавиатура" aria-controls="chat-keyboard" aria-expanded="false" hidden><span class="keyboard-icon" aria-hidden="true"></span></button>
            <button id="chat-emoji-toggle" class="chat-emoji-toggle" type="button" aria-label="Эмодзи" title="Добавить эмодзи" aria-controls="chat-emoji-picker" aria-expanded="false"><span class="emoji-icon" aria-hidden="true"></span></button>
            <button id="chat-send" class="button primary chat-send" type="submit" aria-label="Отправить" title="Отправить" disabled><span class="chat-send-icon" aria-hidden="true"></span></button>
            ${chatKeyboardMarkup}
          </form>
          <div id="chat-emoji-picker" class="chat-emoji-picker" role="group" aria-label="Эмодзи для сообщения" hidden></div>
          <div id="chat-actions" class="chat-actions" role="group" aria-label="Действия с сообщением" hidden>
            <div id="chat-reaction-options" class="chat-reaction-options" role="group" aria-label="Реакции"></div>
            <button id="chat-reply-action" class="chat-reply-action" type="button"><span aria-hidden="true">↩</span> Ответить</button>
          </div>
        </section>
    </main>
    ${host ? `<dialog id="close-room-dialog" class="close-room-dialog" aria-labelledby="close-room-title" aria-describedby="close-room-description">
      <div class="close-room-heading">
        <span class="close-room-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M4 21h16M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16m-5-9h.01"/></svg></span>
        <h2 id="close-room-title">Закрыть комнату?</h2>
        <p id="close-room-description">Просмотр и чат завершатся у обоих.</p>
      </div>
      <p id="close-room-error" class="error-text" role="alert" hidden></p>
      <div class="close-room-actions">
        <button id="cancel-close-room" class="button secondary" type="button" autofocus>Отмена</button>
        <button id="confirm-close-room" class="button primary" type="button">Закрыть комнату</button>
      </div>
    </dialog>` : ''}
    </div>`

  const stage = element('player-stage')
  const wait = element<HTMLButtonElement>('wait-for-peer')
  const waitingStatus = element('watch-wait-state')
  const peerStatus = element('peer-status')
  const peerStatusLabel = element('peer-status-label')
  const peerPosition = element('peer-position')
  const transfer = host ? element<HTMLButtonElement>('transfer-control') : null
  const peerRole = otherRole(role)
  const rememberPosition = host ? trackWatchBookmark() : undefined
  const connection = element('connection')
  const connectionText = element('connection-text')
  const mediaTitle = element('media-title')
  const playerMessage = element('player-message')
  const playerMessageText = element('player-message-text')
  const playerAction = element<HTMLButtonElement>('player-action')
  const media = bindRoomMedia(element('media-toolbar'), roomId, role, post, messageOf)
  const chat = bindChat(element('chat-panel'), roomId, role,
    (text, replyTo, retryId) => player.connection.sendChat(text, replyTo, retryId), (typing) => player.connection.sendTyping(typing),
    (sequence, reaction) => player.connection.sendReaction(sequence, reaction))
  const connectionLabels = {
    connecting: 'Подключаемся', connected: 'Подключено', resuming: 'Сверяем позицию', reconnecting: 'Переподключение',
    replaced: 'Комната в другой вкладке', closed: 'Комната закрыта', removed: 'Доступ завершён',
  }
  let view: PlayerView
  let presence: Presence | undefined
  let presenceAt = 0
  let actionForMessage: (() => void) | undefined

  function renderViewingActions() {
    const connected = view.connection === 'connected'
    const peer = presence?.[peerRole]
    const terminal = view.connection === 'closed' || view.connection === 'removed' || view.connection === 'replaced'
    const status = connected
      ? memberStatus(peer, host && !presence?.guestJoined ? 'Ожидаем вход' : 'Переподключается')
      : { state: terminal ? 'error' : 'waiting', label: connectionLabels[view.connection] }
    if (peerStatus.dataset.state !== status.state) peerStatus.dataset.state = status.state
    if (peerStatusLabel.textContent !== status.label) {
      peerStatusLabel.textContent = status.label
      peerStatus.title = status.label
    }
    const peerTime = view.peerPosition === null ? '' : formatTime(view.peerPosition)
    if (peerPosition.textContent !== peerTime) peerPosition.textContent = peerTime
    peerPosition.hidden = !peerTime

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
    stage.inert = view.waitingForRutube
    rememberPosition?.(view)
    renderViewingActions()

    if (mediaTitle.textContent !== view.media.title) mediaTitle.textContent = view.media.title
    const terminal = view.connection === 'closed' || view.connection === 'removed'
    media.setMedia(view.media, terminal)
    element('youtube-consent').hidden = !view.consentNeeded

    let notice = ''
    let buttonLabel = ''
    actionForMessage = undefined
    if (view.connection === 'replaced') {
      notice = 'Просмотр открыт в другой вкладке.'
      buttonLabel = 'Смотреть здесь'
      actionForMessage = () => player.connection.reconnect()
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
      actionForMessage = () => player.connection.reconnect()
    } else if (view.error) {
      notice = view.error
      buttonLabel = 'Повторить загрузку'
      actionForMessage = () => player.retryMedia()
    } else if (view.needsActivation) {
      notice = view.media.provider === 'rutube' && view.preparing
        ? 'RUTUBE не запустился автоматически. Проверьте фильтры браузера или нажмите Play в плеере.'
        : 'Нажмите Play в плеере.'
    } else if (view.advertising) {
      notice = 'Идёт реклама. После неё плеер вернётся к общей позиции.'
    } else if (view.waitingForRutube) {
      notice = 'Готовим RUTUBE у собеседника…'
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
    chat.setParticipants(members)
    chat.setPeerTyping(members[peerRole].typingFor ?? 0, members.guestEpoch)
  }, media.setSuggestion, media.setQueue, chat.receive)
  const screen = element('room-screen')
  arrangeRoomControls(screen)
  fitMobileRoom(screen)
  const chatInput = element<HTMLTextAreaElement>('chat-input')
  const roomMenu = element('room-menu')
  const dismissRoomMenu = bindRoomMenu(roomMenu, (nickname) => player.connection.setNickname(nickname))
  watchAppUpdates(() => !view.playing && !view.actualPlaying && !view.buffering && !view.advertising
    && !roomMenu.hasAttribute('data-layout-open') && !media.hasDraft() && !chatInput.value && !screen.querySelector(
      '#chat-reply:not([hidden]), #chat-actions:not([hidden]), #chat-emoji-picker:not([hidden]), #chat-keyboard:not([hidden]), #invite-dialog:not([hidden]), #invite-room:disabled, #replace-guest:disabled, #close-room-dialog[open]',
    ))
  playerAction.addEventListener('click', () => actionForMessage?.())
  element('allow-youtube').addEventListener('click', () => player.allowYouTube())
  wait.addEventListener('click', () => player.waitForPeer())
  transfer?.addEventListener('click', () => {
    if (presence && player.transferControl(otherRole(view.controller), presence.guestEpoch)) dismissRoomMenu()
  })
  if (host) {
    bindInvite(roomId, dismissRoomMenu)
    bindCloseRoom(roomId, dismissRoomMenu)
  }
}

function bindRoomMenu(menu: HTMLElement, setNickname: (nickname: string) => void) {
  const toggle = element<HTMLButtonElement>('room-menu-toggle')
  const panel = element('room-menu-panel')
  const themeToggle = element<HTMLButtonElement>('theme-toggle')
  const themePicker = element('theme-picker')
  const profileToggle = element<HTMLButtonElement>('profile-toggle')
  const profile = element<HTMLFormElement>('room-profile')
  const nickname = element<HTMLInputElement>('room-nickname')
  let preferredName = readNickname()
  let menuVersion = 0
  setNickname(preferredName)

  function setThemePickerOpen(open: boolean) {
    if (!open && themePicker.contains(document.activeElement)) themeToggle.focus({ preventScroll: true })
    themePicker.hidden = !open
    themeToggle.setAttribute('aria-expanded', String(open))
    if (open) themePicker.querySelector<HTMLInputElement>('input:checked')?.focus({ preventScroll: true })
  }

  function setProfileOpen(open: boolean) {
    if (open) {
      setThemePickerOpen(false)
      nickname.value = preferredName
    } else if (profile.contains(document.activeElement)) profileToggle.focus({ preventScroll: true })
    profile.hidden = !open
    profileToggle.setAttribute('aria-expanded', String(open))
    if (open) nickname.focus({ preventScroll: true })
  }

  function setOpen(open: boolean) {
    if (open === (menu.dataset.open === 'true')) return
    const version = ++menuVersion
    if (open) {
      menu.dataset.layoutOpen = ''
    } else {
      if (panel.contains(document.activeElement) || themePicker.contains(document.activeElement) || profile.contains(document.activeElement)) {
        toggle.focus({ preventScroll: true })
      }
      setThemePickerOpen(false)
      setProfileOpen(false)
    }
    panel.inert = !open
    menu.dataset.open = String(open)
    toggle.setAttribute('aria-expanded', String(open))
    if (!open) {
      // Keep space for the panel in the narrow header until it finishes closing.
      void Promise.allSettled(panel.getAnimations().map((animation) => animation.finished)).then(() => {
        if (version === menuVersion) delete menu.dataset.layoutOpen
      })
    }
  }

  toggle.addEventListener('click', () => setOpen(menu.dataset.open !== 'true'))
  themeToggle.addEventListener('click', () => {
    setProfileOpen(false)
    setThemePickerOpen(Boolean(themePicker.hidden))
  })
  profileToggle.addEventListener('click', () => setProfileOpen(Boolean(profile.hidden)))
  profile.addEventListener('submit', (event) => {
    event.preventDefault()
    preferredName = normalizeNickname(nickname.value)
    saveNickname(preferredName)
    setNickname(preferredName)
    setProfileOpen(false)
  })
  window.addEventListener('storage', (event) => {
    if (event.key !== nicknameStorageKey && event.key !== null) return
    preferredName = readNickname()
    setNickname(preferredName)
  })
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
    if (!profile.hidden) {
      setProfileOpen(false)
      return
    }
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

function arrangeRoomControls(screen: HTMLElement) {
  const narrow = window.matchMedia('(max-width: 760px)')
  const header = screen.querySelector('.room-header')!
  const headerInner = header.querySelector('.header-inner')!
  const tools = header.querySelector('.room-tools')!
  const playerPanel = screen.querySelector('.player-panel')!
  const menu = tools.querySelector('.room-menu')!
  const menuList = menu.querySelector('.room-menu-list')!
  const invite = tools.querySelector('#invite-room')
  const invitePanels = header.querySelectorAll('#invite-status, #invite-dialog, #invite-error')

  function arrange() {
    const mobile = narrow.matches
    if (mobile === screen.hasAttribute('data-mobile-layout')) return
    const active = document.activeElement
    screen.toggleAttribute('data-mobile-layout', mobile)
    if (mobile) playerPanel.prepend(tools, ...invitePanels)
    else {
      headerInner.append(tools)
      header.append(...invitePanels)
    }
    if (invite) {
      invite.classList.toggle('room-action-button', !mobile)
      if (mobile) menuList.prepend(invite)
      else menu.before(invite)
    }
    if (active instanceof HTMLElement && active !== document.activeElement) {
      const focusTarget = active.closest('[inert]') ? element('room-menu-toggle') : active
      focusTarget.focus({ preventScroll: true })
    }
  }

  narrow.addEventListener('change', arrange)
  arrange()
}

function fitMobileRoom(screen: HTMLElement) {
  const viewport = window.visualViewport
  if (!viewport) return
  const phoneLayout = window.matchMedia('(max-width: 760px), (max-height: 520px) and (pointer: coarse)')
  const chatInput = screen.querySelector('#chat-input')
  const chatForm = screen.querySelector<HTMLFormElement>('#chat-form')!
  const layout = screen.querySelector<HTMLElement>('.room-layout')!
  let frame = 0
  let viewportWidth = 0
  let fullHeight = 0
  let videoViewportHeight = 0
  let keyboard: 'chat' | 'form' | null = null
  function resize() {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const { width, height, offsetTop, scale } = viewport!
      if (!phoneLayout.matches || scale > 1.05) {
        screen.style.removeProperty('--visible-height')
        screen.style.removeProperty('--visible-top')
        screen.style.removeProperty('--room-video-viewport-height')
        delete screen.dataset.keyboard
        viewportWidth = 0
        fullHeight = 0
        videoViewportHeight = 0
        keyboard = null
        return
      }
      const active = document.activeElement
      const editing = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement && !active.readOnly
      const available = Math.max(height, window.innerHeight)
      if (Math.abs(width - viewportWidth) > 24 || (!editing && keyboard === null)) {
        fullHeight = available
        videoViewportHeight = height
      } else fullHeight = Math.max(fullHeight, available)
      viewportWidth = width
      screen.style.setProperty('--visible-height', `${Math.floor(height)}px`)
      screen.style.setProperty('--visible-top', `${Math.round(offsetTop)}px`)

      // Some web views shrink both heights. Keep the full height until the keyboard has closed.
      let nextKeyboard = keyboard
      if (height + 120 >= fullHeight) nextKeyboard = null
      else if (editing) nextKeyboard = active === chatInput ? 'chat' : 'form'

      if (active === chatInput || nextKeyboard === 'chat') {
        // The layout follows the keyboard while the player uses its original height limit.
        screen.style.setProperty('--room-video-viewport-height', `${Math.floor(videoViewportHeight)}px`)
      } else screen.style.removeProperty('--room-video-viewport-height')

      if (nextKeyboard !== keyboard) {
        keyboard = nextKeyboard
        if (keyboard) screen.dataset.keyboard = keyboard
        else delete screen.dataset.keyboard
        if (keyboard === 'form') active?.closest('form')?.scrollIntoView({ block: 'nearest' })
      }
      if (keyboard === 'chat') {
        const hiddenHeight = chatForm.getBoundingClientRect().bottom - layout.getBoundingClientRect().bottom
        if (hiddenHeight > 0) layout.scrollTop += hiddenHeight
      }
    })
  }
  viewport.addEventListener('resize', resize)
  viewport.addEventListener('scroll', resize)
  window.addEventListener('resize', resize)
  screen.addEventListener('focusin', resize)
  screen.addEventListener('focusout', resize)
  new ResizeObserver(resize).observe(chatForm)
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
}

function bindCloseRoom(roomId: string, dismissRoomMenu: () => void) {
  const dialog = element<HTMLDialogElement>('close-room-dialog')
  const cancel = element<HTMLButtonElement>('cancel-close-room')
  const confirm = element<HTMLButtonElement>('confirm-close-room')
  const error = element('close-room-error')
  const menuToggle = element('room-menu-toggle')

  element('close-room').addEventListener('click', () => {
    if (dialog.open) return
    dismissRoomMenu()
    menuToggle.focus({ preventScroll: true })
    error.hidden = true
    dialog.showModal()
  })
  cancel.addEventListener('click', () => dialog.close())
  dialog.addEventListener('cancel', (event) => {
    if (confirm.disabled) event.preventDefault()
  })
  confirm.addEventListener('click', async () => {
    if (!dialog.open || confirm.disabled) return
    confirm.disabled = true
    cancel.disabled = true
    error.hidden = true
    try {
      const { queue } = await post<{ queue?: SavedQueuedVideo[] }>(`/api/rooms/${roomId}/close`)
      if (Array.isArray(queue)) saveQueue(queue)
      location.assign('/')
    } catch (failure) {
      error.textContent = messageOf(failure)
      error.hidden = false
      confirm.disabled = false
      cancel.disabled = false
      confirm.focus({ preventScroll: true })
    }
  })
}

export async function enterRoom(app: HTMLElement, roomId: string) {
  app.innerHTML = `${header()}<main class="shell message-page"><p role="status">Открываем комнату…</p></main>`
  try {
    await post('/api/session')
    const invite = new URLSearchParams(location.hash.slice(1)).get('invite')
    const { role } = await post<{ role: Role }>(`/api/rooms/${roomId}/join`, { invite })
    if (location.hash) history.replaceState(null, '', location.pathname)
    renderRoom(app, roomId, role)
  } catch (failure) {
    showRoomError(app, messageOf(failure))
  }
}
