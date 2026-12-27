import { bindGlassRoom } from '../glass-room.js'
import { shouldWaitForIssue } from '../../shared/playback.js'
import { CHAT_LIMIT } from '../../shared/chat.js'
import type { SavedQueuedVideo } from '../../shared/video-queue.js'
import { ApiError, messageOf, post } from '../api.js'
import { watchAppUpdates } from '../app-updates.js'
import { bindChatWallpaper, chatWallpaperPickerMarkup } from '../chat-wallpapers.js'
import { bindChat } from '../chat.js'
import { mediaToolbarMarkup } from '../media-toolbar.js'
import { roomMemberName } from '../room-members.js'
import { bindParticipants, participantsMarkup } from '../room-participants.js'
import { bindRoomMedia } from '../room-media.js'
import { saveQueue } from '../room-preferences.js'
import { bindRoomSettings, roomSettingsMarkup } from '../room-settings.js'
import { cinemaBrand, element, googlePrivacy, header, youtubeTerms } from '../site-shell.js'
import type { Member, Presence, Role } from '../room-protocol.js'
import { RoomPlayer, type PlayerView } from '../sync.js'
import { trackWatchBookmark } from '../watch-bookmark.js'

function showRoomError(app: HTMLElement, detail: string) {
  app.innerHTML = `${header()}<main class="shell message-page"><h1>Вход в комнату</h1><p id="room-error" role="alert"></p><a class="button secondary" href="/">На главную</a></main>`
  element('room-error').textContent = detail
  watchAppUpdates(() => true)
}

function memberStatus(member: Member | undefined, offlineLabel: string) {
  if (!member?.online) return { state: 'waiting', label: offlineLabel }
  if (member.hidden) return { state: 'waiting', label: 'Вкладка собеседника в фоне' }
  if (member.issue === 'error') return { state: 'error', label: 'Ошибка воспроизведения у собеседника' }
  if (member.ready) return { state: 'ready', label: 'Готов к просмотру' }
  if (member.issue === 'ad') return { state: 'waiting', label: 'Смотрит рекламу' }
  if (member.issue === 'loading') return { state: 'waiting', label: 'Загружает видео' }
  return { state: 'waiting', label: 'Ожидаем готовности собеседника' }
}

function renderPresence(presence: Presence, role: Role) {
  const count = element('member-count')
  const online = presence.members.filter((member) => member.online).length
  const participants = element('chat-participants')
  const caption = `${online} ${online === 1 ? 'участник' : online >= 2 && online <= 4 ? 'участника' : 'участников'}`
  if (participants.textContent !== caption) participants.textContent = caption
  const label = `${online} / ${Math.max(2, presence.members.length)}`
  if (count.textContent !== label) count.textContent = label
  if (role === 'host') element('invite-room').hidden = !presence.canInvite
}

function createRoomLoading(app: HTMLElement) {
  const overlay = document.createElement('div')
  overlay.className = 'room-loading'
  overlay.id = 'connection'
  overlay.setAttribute('role', 'status')
  overlay.innerHTML = `<svg width="46" height="38" viewBox="0 0 46 38" aria-hidden="true">
    <path fill="currentColor" d="M3 35V3h8l16 21V3h7v32h-8L10 14v21Z M38 12l7 7-7 7Z"/>
  </svg><i aria-hidden="true"></i><span></span>`
  const text = overlay.querySelector('span')!
  let timer: number | undefined
  function show(label: string, compact = false) {
    if (!label) {
      window.clearTimeout(timer)
      timer = undefined
      overlay.classList.remove('visible')
      return
    }
    overlay.classList.toggle('compact', compact)
    if (text.textContent !== label) {
      text.textContent = label
      if (overlay.classList.contains('visible') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        text.animate([{ opacity: 0 }, { opacity: 1 }], 220)
      }
    }
    if (timer === undefined) timer = window.setTimeout(() => overlay.classList.add('visible'), 500)
  }
  app.replaceChildren(overlay)
  show('Подключаемся к комнате')
  return { overlay, show }
}

function renderRoom(app: HTMLElement, roomId: string, role: Role, loading: ReturnType<typeof createRoomLoading>) {
  const host = role === 'host'
  document.title = 'Комната просмотра — NRAVE'
  document.body.classList.add('room-page')
  app.innerHTML = `<div class="room-screen" id="room-screen">
    <header class="site-header room-header">
      <div class="shell header-inner">${cinemaBrand}
        <div class="room-tools">
          ${mediaToolbarMarkup(host)}
          ${host ? `<button id="invite-room" type="button" title="Скопировать приглашение" hidden>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="7" r="5"/><path d="M1 22a8 8 0 0 1 16 0m2-15v8m-4-4h8"/></svg>
            <span id="invite-caption">Позвать</span>
          </button>` : ''}
          <div id="room-menu" class="room-menu" data-open="false">
            <button id="room-menu-toggle" class="room-menu-toggle" type="button" aria-label="Действия комнаты" title="Действия комнаты" aria-expanded="false" aria-controls="room-menu-panel"><span aria-hidden="true"></span></button>
            <div id="room-menu-panel" class="room-menu-panel" inert>
              <div class="room-menu-clip">
                <div class="room-menu-list" role="group" aria-label="Действия комнаты">
                  ${host ? `<button id="close-room" type="button" aria-label="Закрыть комнату" title="Закрыть комнату" aria-haspopup="dialog" aria-controls="close-room-dialog"><span class="room-menu-icon" aria-hidden="true">×</span><span class="room-menu-label">Закрыть комнату</span></button>` : '<a href="/" aria-label="Выйти из комнаты" title="Выйти из комнаты"><span class="room-menu-icon" aria-hidden="true">↪</span><span class="room-menu-label">Выйти из комнаты</span></a>'}
                  <button id="show-participants" type="button" aria-label="Участники" title="Участники" aria-haspopup="dialog"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2 20v-1a7 6 0 0 1 14 0v1M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 4 5v1"/></svg></button>
                  <button id="room-settings-toggle" type="button" aria-label="Настройки" title="Настройки" aria-expanded="false" aria-controls="room-settings"><span class="room-settings-gear" aria-hidden="true">⚙︎</span></button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      ${host ? `<section id="invite-dialog" class="shell invite-panel" aria-labelledby="invite-title" hidden>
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
          <div class="player-stage" id="player-stage"></div>
          <button type="button" id="enable-sound" hidden>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4 5 9H2v6h3l6 5zM15 9q3 3 0 6M18 5q7 7 0 14"/></svg>
            Включить звук
          </button>
          <div class="player-message" id="player-message" hidden>
            <span id="player-message-text" role="status"></span>
            <button class="button secondary" id="player-action" type="button" hidden></button>
            <a id="player-source" target="_blank" rel="noopener noreferrer" hidden></a>
          </div>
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
            </div>
            <div class="chat-watch">
              <button class="wait-button" id="wait-for-peer" type="button" hidden>Подождать</button>
              <span id="watch-wait-state" class="chat-watch-state" role="status" hidden></span>
            </div>
            <button id="chat-participants" type="button" aria-label="Показать участников" aria-haspopup="dialog">Участники</button>
          </div>
          <span id="member-count" class="sr-only">0 / 2</span>
          <div class="chat-history">
            <div class="chat-thread">
              <div id="chat-log" class="chat-log" role="log" tabindex="0" aria-label="Сообщения комнаты" aria-live="polite" aria-relevant="additions"><ul id="chat-messages"></ul></div>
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
            <div id="chat-previews" hidden></div>
            <input id="chat-files" type="file" multiple accept="image/jpeg,image/png,image/webp,image/gif" hidden />
            <button id="chat-attach" type="button" aria-label="Прикрепить фото или GIF" title="Прикрепить фото или GIF">
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M20 11 11 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l8-8"/></svg>
            </button>
            <label for="chat-input" class="sr-only">Сообщение</label><textarea id="chat-input" rows="1" maxlength="${CHAT_LIMIT}" enterkeyhint="send" placeholder="Сообщение"></textarea>
            <button id="chat-emoji-toggle" class="chat-emoji-toggle" type="button" aria-label="Эмодзи" title="Добавить эмодзи" aria-controls="chat-emoji-picker" aria-expanded="false"><span class="emoji-icon" aria-hidden="true"></span></button>
            <button id="chat-send" class="button primary chat-send" type="submit" aria-label="Отправить" title="Отправить" disabled><svg class="chat-send-icon" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="m2 11 20-9-9 20-3-8zM10 14 22 2"/></svg></button>
          </form>
          <div id="chat-emoji-picker" class="chat-emoji-picker" role="group" aria-label="Эмодзи для сообщения" hidden></div>
          <div id="chat-actions" class="chat-actions" role="group" aria-label="Действия с сообщением" hidden>
            <div id="chat-reaction-options" class="chat-reaction-options" role="group" aria-label="Реакции"></div>
            <button id="chat-reply-action" class="chat-reply-action" type="button"><span aria-hidden="true">↩</span> Ответить</button>
          </div>
          ${roomSettingsMarkup()}
          ${chatWallpaperPickerMarkup()}
        </section>
    </main>
    ${participantsMarkup}
    ${host ? `<dialog id="close-room-dialog" class="close-room-dialog" aria-labelledby="close-room-title" aria-describedby="close-room-description">
      <div class="close-room-heading">
        <span class="close-room-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" focusable="false"><path d="M4 21h16M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16m-5-9h.01"/></svg></span>
        <h2 id="close-room-title">Закрыть комнату?</h2>
        <p id="close-room-description">Просмотр и чат завершатся у всех участников.</p>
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

  const rememberPosition = host ? trackWatchBookmark() : undefined
  stage.after(loading.overlay)
  const mediaTitle = element('media-title')
  const renderParticipants = bindParticipants(roomId, role, () => forgetInvite(roomId))
  const enableSound = element('enable-sound')
  enableSound.addEventListener('click', () => player.enableSound())
  const playerMessage = element('player-message')
  const playerMessageText = element('player-message-text')
  const playerAction = element<HTMLButtonElement>('player-action')
  const sourceLink = element<HTMLAnchorElement>('player-source')
  const media = bindRoomMedia(element('media-toolbar'), roomId, role, post, messageOf)
  const chatPanel = element('chat-panel')
  bindChatWallpaper(chatPanel)
  const chat = bindChat(chatPanel, roomId, role,
    (text, replyTo, retryId, media) => player.connection.sendChat(text, replyTo, retryId, media), (typing) => player.connection.sendTyping(typing),
    (sequence, reaction) => player.connection.sendReaction(sequence, reaction), count => glass.onIncoming(count), () => glass.afterSend())
  const connectionLabels = {
    connecting: 'Подключаемся', connected: 'Подключено', resuming: 'Сверяем позицию', reconnecting: 'Переподключение',
    replaced: 'Комната в другой вкладке', closed: 'Комната закрыта', removed: 'Доступ завершён',
  }
  let view: PlayerView
  let readyPlayer: Element | null = null
  let presence: Presence | undefined
  let presenceAt = 0
  let actionForMessage: (() => void) | undefined

  function renderViewingActions() {
    const connected = view.connection === 'connected'
    const peers = presence?.members.filter((member) => member.role !== role) ?? []
    const online = peers.filter((member) => member.online)
    const terminal = view.connection === 'closed' || view.connection === 'removed' || view.connection === 'replaced'
    if (terminal) media.cancelUpload()
    let status = { state: terminal ? 'error' : 'waiting', label: connectionLabels[view.connection] }
    if (connected) {
      status = peers.length > 1
        ? { state: online.length === peers.length && online.every((peer) => peer.ready) ? 'ready' : 'waiting', label: `В сети ${online.length + 1} из ${peers.length + 1}` }
        : memberStatus(peers[0], host && !peers.length ? 'Ожидаем вход' : 'Переподключается')
    }
    if (peerStatus.dataset.state !== status.state) peerStatus.dataset.state = status.state
    if (peerStatusLabel.textContent !== status.label) {
      peerStatusLabel.textContent = status.label
      peerStatus.title = status.label
    }
    wait.hidden = !connected || !view.playing || view.preparing || Boolean(view.waitingFor)
      || !presence?.members.find((member) => member.role === role)?.ready
      || !online.some((peer) => shouldWaitForIssue(peer.issue, (peer.issueFor ?? 0) + performance.now() - presenceAt))
    waitingStatus.hidden = !connected || !view.waitingFor
    const waitLabel = view.canContinue ? 'Можно продолжать' : 'Общий просмотр на паузе'
    if (waitingStatus.textContent !== waitLabel) waitingStatus.textContent = waitLabel
  }

  function renderView(next: PlayerView) {
    if (host && next.connection === 'closed' && view?.connection !== 'closed') forgetInvite(roomId)
    view = next
    loading.overlay.dataset.state = view.connection
    chat.setConnection(view.connection)
    stage.setAttribute('aria-busy', String(view.preparing || view.buffering))
    stage.inert = view.waitingForRutube
    rememberPosition?.(view)
    renderViewingActions()
    renderParticipants(view, presence)
    element<HTMLButtonElement>('show-participants').disabled = view.connection !== 'connected'
    element<HTMLButtonElement>('chat-participants').disabled = view.connection !== 'connected'

    if (mediaTitle.textContent !== view.media.title) mediaTitle.textContent = view.media.title
    const inactive = view.connection !== 'connected' && view.connection !== 'resuming'
    media.setMedia(view.media, inactive)
    element('media-toolbar').inert = inactive
    if (host) {
      element<HTMLButtonElement>('close-room').disabled = inactive
      element('invite-room').inert = inactive
      if (inactive) {
        element<HTMLDialogElement>('close-room-dialog').close()
        element('invite-dialog').hidden = true
      }
    }
    const consent = view.consentNeeded && view.connection === 'connected'
    element('youtube-consent').hidden = !consent

    let notice = ''
    let buttonLabel = ''
    let external = false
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
      notice = 'Доступ к комнате завершён.'
      buttonLabel = 'На главную'
      actionForMessage = () => location.assign('/')
    } else if (view.connection === 'reconnecting') {
      notice = 'Восстанавливаем связь'
      buttonLabel = 'Подключиться снова'
      actionForMessage = () => player.connection.reconnect()
    } else if (view.error) {
      notice = view.error
      if (view.embedBlocked && (view.media.provider === 'youtube' || view.media.provider === 'rutube')) {
        external = true
        notice += ' В новой вкладке просмотр не синхронизируется.'
        if (sourceLink.href !== view.media.url) sourceLink.href = view.media.url
        const label = view.media.provider === 'youtube' ? 'Открыть на YouTube' : 'Открыть на RUTUBE'
        if (sourceLink.textContent !== label) sourceLink.textContent = label
      } else {
        buttonLabel = 'Повторить загрузку'
        actionForMessage = () => player.retryMedia()
      }
    } else if (view.needsActivation) {
      notice = view.media.provider === 'rutube' && view.preparing
        ? 'RUTUBE не запустился автоматически. Проверьте фильтры браузера или нажмите Play в плеере.'
        : 'Нажмите Play в плеере.'
    } else if (view.advertising) {
      notice = 'Идёт реклама. После неё плеер вернётся к общей позиции.'
    } else if (view.waitingForRutube) {
      notice = 'Готовим RUTUBE у собеседника…'
      buttonLabel = 'Не ждать'
      actionForMessage = () => player.skipWait()
    } else if (view.preparing) {
      notice = 'Готовим синхронный запуск…'
    } else if (view.startError) {
      notice = view.startError
    }
    if (view.connection === 'connected' && view.controller === role && !buttonLabel && !external && !consent) {
      if (view.waitingToStart?.some((member) => member !== role)) {
        buttonLabel = 'Начать без ожидающих'
        actionForMessage = () => player.skipWait()
      } else if (view.waitingFor && !view.canContinue) {
        notice ||= 'Ждём готовности участника'
        buttonLabel = 'Отменить ожидание'
        actionForMessage = () => player.skipWait()
      }
    }
    const reconnecting = view.connection === 'reconnecting'
    sourceLink.hidden = !external
    playerMessage.classList.toggle('playback-error', Boolean(view.error || view.startError) && !reconnecting)
    playerMessage.classList.toggle('reconnecting', reconnecting)
    if (reconnecting) playerAction.setAttribute('aria-label', buttonLabel)
    else playerAction.removeAttribute('aria-label')
    if (!notice && buttonLabel) notice = 'Ждём готовности участника'
    const pending = !notice && !view.consentNeeded
    if (view.ready) readyPlayer = stage.firstElementChild
    if (pending && view.connection === 'connecting') loading.show('Подключаемся к комнате')
    else if (pending && view.connection === 'resuming') loading.show(connectionLabels.resuming, true)
    else if (pending && (!view.ready || view.buffering)) loading.show('Загружаем видео', !!readyPlayer && readyPlayer === stage.firstElementChild)
    else loading.show('')
    if (playerMessageText.textContent !== notice) playerMessageText.textContent = notice
    playerMessage.hidden = !notice || consent
    enableSound.hidden = !view.offerSound || Boolean(notice)
    if (playerAction.textContent !== buttonLabel) playerAction.textContent = buttonLabel
    playerAction.hidden = !actionForMessage
  }

  const glass = bindGlassRoom(host, chat.closePopovers, () => {
    media.setAccess(glass.enabled && Boolean(presence?.members.find(member => member.role === role)?.videoAccess))
  })
  const player = new RoomPlayer(stage, roomId, role, renderView, (members) => {
    presence = members
    presenceAt = performance.now()
    renderPresence(members, role)
    chat.setParticipants(members)
    media.setAccess(glass.enabled && Boolean(members.members.find(member => member.role === role)?.videoAccess))
  }, media.setSuggestion, media.setQueue, chat.receive)
  const screen = element('room-screen')
  arrangeRoomControls(screen)
  fitMobileRoom(screen)
  const chatInput = element<HTMLTextAreaElement>('chat-input')
  const roomMenu = element('room-menu')
  const dismissRoomMenu = bindRoomSettings(roomMenu, () => roomMemberName(roomId, role, presence?.guestEpoch ?? 0),
    (profile) => player.connection.setProfile(profile))
  glass.bindMenu(dismissRoomMenu)
  watchAppUpdates(() => view.connection === 'connected' && !view.playing && !view.actualPlaying && !view.buffering && !view.advertising
    && !roomMenu.hasAttribute('data-layout-open') && !media.hasDraft() && !chatInput.value && !chat.sending && !screen.querySelector(
      '#chat-previews:not([hidden]), #chat-reply:not([hidden]), #chat-actions:not([hidden]), #chat-emoji-picker:not([hidden]), #room-settings:not([hidden]), #chat-wallpaper-picker:not([hidden]), #invite-dialog:not([hidden]), #invite-room:disabled, dialog[open]',
    ))
  playerAction.addEventListener('click', () => actionForMessage?.())
  for (const id of ['show-participants', 'chat-participants']) {
    element(id).addEventListener('click', () => {
      dismissRoomMenu()
      element<HTMLDialogElement>('participants').showModal()
      renderParticipants(view, presence)
    })
  }
  element('allow-youtube').addEventListener('click', () => player.allowYouTube())
  wait.addEventListener('click', () => player.waitForPeer())
  if (host) {
    bindInvite(roomId, dismissRoomMenu)
    bindCloseRoom(roomId, dismissRoomMenu)
  }
}

function arrangeRoomControls(screen: HTMLElement) {
  const narrow = window.matchMedia('(max-width: 760px)')
  const compactChatLayout = window.matchMedia('(max-width: 760px), (max-height: 520px) and (orientation: landscape) and (any-pointer: coarse)')
  const header = screen.querySelector('.room-header')!
  const headerInner = header.querySelector('.header-inner')!
  const tools = header.querySelector('.room-tools')!
  const playerPanel = screen.querySelector('.player-panel')!
  const invitePanels = header.querySelectorAll('#invite-dialog, #invite-error')
  const chatHeading = screen.querySelector('.chat-heading')!
  const chatWatch = chatHeading.querySelector('.chat-watch')!

  function arrange() {
    const mobile = narrow.matches
    const compactChat = compactChatLayout.matches
    const moveTools = mobile !== screen.hasAttribute('data-mobile-layout')
    const moveWatch = compactChat !== screen.hasAttribute('data-compact-chat')
    if (!moveTools && !moveWatch) return
    const active = document.activeElement
    if (moveTools) {
      screen.toggleAttribute('data-mobile-layout', mobile)
      if (mobile) playerPanel.prepend(tools, ...invitePanels)
      else {
        headerInner.append(tools)
        header.append(...invitePanels)
      }
    }
    if (moveWatch) {
      screen.toggleAttribute('data-compact-chat', compactChat)
      const destination = compactChat ? playerPanel : chatHeading
      destination.append(chatWatch)
    }
    if (active instanceof HTMLElement && active !== document.activeElement) {
      const focusTarget = active.closest('[inert]') ? element('room-menu-toggle') : active
      focusTarget.focus({ preventScroll: true })
    }
  }

  narrow.addEventListener('change', arrange)
  compactChatLayout.addEventListener('change', arrange)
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
      else if (editing) nextKeyboard = active === chatInput || active?.closest('.gif-search') ? 'chat' : 'form'

      if (active === chatInput || nextKeyboard === 'chat') {
        // The layout follows the keyboard while the player uses its original height limit.
        screen.style.setProperty('--room-video-viewport-height', `${Math.floor(videoViewportHeight)}px`)
      } else screen.style.removeProperty('--room-video-viewport-height')

      if (nextKeyboard !== keyboard) {
        keyboard = nextKeyboard
        if (keyboard) screen.dataset.keyboard = keyboard
        else delete screen.dataset.keyboard
        if (keyboard === 'form') active?.closest('#room-nickname, form')?.scrollIntoView({ block: 'nearest' })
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

const invitationCache = new Map<string, string>()

function forgetInvite(roomId: string) {
  invitationCache.delete(roomId)
  element<HTMLInputElement>('invite-url').value = ''
  element('invite-dialog').hidden = true
  try { localStorage.removeItem('nrave-invite:' + roomId) } catch { /* No browser storage. */ }
}

function bindInvite(roomId: string, dismissRoomMenu: () => void) {
  const invite = element<HTMLButtonElement>('invite-room')
  const dialog = element('invite-dialog')
  const url = element<HTMLInputElement>('invite-url')
  const feedback = element('copy-feedback')
  const error = element('invite-error')
  async function showInvite() {
    invite.disabled = true
    error.hidden = true
    const key = 'nrave-invite:' + roomId
    let previous = invitationCache.get(roomId)
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (saved?.expiresAt > Date.now()) previous = saved.token
    } catch { /* Reuse the in-memory copy when possible. */ }
    const link = post<{ token: string; expiresAt: number }>(`/api/rooms/${roomId}/invite`, { previous })
      .then(({ token, expiresAt }) => {
        invitationCache.set(roomId, token)
        try { localStorage.setItem(key, JSON.stringify({ token, expiresAt })) } catch { /* Use memory only. */ }
        return `${location.origin}/r/${roomId}#invite=${token}`
      })
    const copying = copyInviteWhenReady(link).then(() => true, () => false)
    try {
      url.value = await link
      dismissRoomMenu()
      if (await copying) {
        dialog.hidden = true
        return
      }
      feedback.textContent = 'Скопируйте выделенную ссылку.'
      dialog.hidden = false
      url.focus()
      url.select()
    } catch (failure) {
      error.textContent = messageOf(failure)
      error.hidden = false
    } finally {
      invite.disabled = false
    }
  }
  invite.addEventListener('click', () => void showInvite())
  element('dismiss-invite').addEventListener('click', () => { dialog.hidden = true })
  element('copy-invite').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url.value)
      dialog.hidden = true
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
      if (Array.isArray(queue)) saveQueue(roomId, queue)
      forgetInvite(roomId)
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
  const loading = createRoomLoading(app)
  try {
    await post('/api/session')
    const invite = new URLSearchParams(location.hash.slice(1)).get('invite')
    const { role } = await post<{ role: Role }>(`/api/rooms/${roomId}/join`, { invite })
    if (location.hash) history.replaceState(null, '', location.pathname)
    renderRoom(app, roomId, role, loading)
  } catch (failure) {
    loading.show('')
    if (failure instanceof ApiError && failure.status === 404 && failure.path === `/api/rooms/${roomId}/join`) {
      if (location.hash) history.replaceState(null, '', location.pathname)
      const home = await import('./home.js').catch(() => null)
      if (home) return home.showClosedRoom(app)
    }
    showRoomError(app, messageOf(failure))
  }
}
