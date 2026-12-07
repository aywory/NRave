import { CHAT_HISTORY, CHAT_REACTIONS, CHAT_TYPING_LIFETIME, chatExcerpt, type ChatEntry, type ChatReaction } from '../shared/chat.js'
import type { ChatUpdate, Connection, Presence, Role } from './room-protocol.js'

const adjectives = ['Лунный', 'Северный', 'Рыжий', 'Тихий', 'Синий', 'Зимний', 'Солнечный', 'Янтарный', 'Лесной', 'Мятный', 'Серебряный', 'Пушистый']
const animals = ['Енот', 'Лис', 'Филин', 'Кит', 'Кот', 'Барс', 'Сокол', 'Волк', 'Дельфин', 'Тигр', 'Ёж', 'Кролик']
const messageClock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const replySwipeDistance = 52
const composerEmojis = [
  { emoji: '😀', label: 'Улыбка' },
  ...CHAT_REACTIONS,
  { emoji: '😍', label: 'В восторге' },
  { emoji: '🤔', label: 'Задумался' },
  { emoji: '😢', label: 'Грусть' },
  { emoji: '🙌', label: 'Ура' },
  { emoji: '🎉', label: 'Праздник' },
]

type MessageView = { entry: ChatEntry; chips: HTMLElement; trigger: HTMLButtonElement; author?: HTMLElement }

function roomNicknames(roomId: string, epoch: number) {
  // The random room ID keeps both names consistent across browsers and reconnects.
  let hash = 2166136261
  for (const character of roomId) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
  const count = adjectives.length * animals.length
  const host = (hash >>> 0) % count
  const guest = ((hash >>> 16) + Math.max(0, epoch)) % (count - 1)
  const name = (index: number) => `${adjectives[Math.floor(index / animals.length)]} ${animals[index % animals.length]}`
  return { host: name(host), guest: name(guest < host ? guest : guest + 1) }
}

function bindScrollbar(log: HTMLElement, track: HTMLElement, takeScrollControl: () => void) {
  const thumb = track.querySelector<HTMLElement>('.chat-scroll-thumb')!
  let dragOffset = 0

  function moveThumb(clientY: number) {
    const trackBox = track.getBoundingClientRect()
    const travel = trackBox.height - thumb.offsetHeight
    if (travel > 0) log.scrollTop = (clientY - trackBox.top - dragOffset) / travel * (log.scrollHeight - log.clientHeight)
  }

  track.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    takeScrollControl()
    const thumbBox = thumb.getBoundingClientRect()
    dragOffset = event.target === thumb ? event.clientY - thumbBox.top : thumbBox.height / 2
    track.setPointerCapture(event.pointerId)
    moveThumb(event.clientY)
  })
  track.addEventListener('pointermove', (event) => {
    if (track.hasPointerCapture(event.pointerId)) moveThumb(event.clientY)
  })

  return function updateScrollbar() {
    const visibleHeight = log.clientHeight
    const overflow = log.scrollHeight - visibleHeight
    track.hidden = !visibleHeight || overflow <= 1
    if (track.hidden) return
    const height = track.clientHeight
    const thumbHeight = Math.min(height, Math.max(18, height * visibleHeight / log.scrollHeight))
    const progress = Math.max(0, Math.min(1, log.scrollTop / overflow))
    thumb.style.height = `${thumbHeight}px`
    thumb.style.transform = `translateY(${(height - thumbHeight) * progress}px)`
  }
}

export function bindChat(
  panel: HTMLElement, roomId: string, role: Role,
  sendMessage: (text: string, replyTo?: number, retryId?: string) => string | null,
  sendTyping: (typing: boolean) => boolean,
  sendReaction: (sequence: number, reaction: ChatReaction | null) => boolean,
) {
  const heading = panel.querySelector<HTMLHeadingElement>('#chat-title')!
  const log = panel.querySelector<HTMLDivElement>('#chat-log')!
  const list = panel.querySelector<HTMLUListElement>('#chat-messages')!
  const form = panel.querySelector<HTMLFormElement>('#chat-form')!
  const input = panel.querySelector<HTMLTextAreaElement>('#chat-input')!
  const send = panel.querySelector<HTMLButtonElement>('#chat-send')!
  const emojiToggle = panel.querySelector<HTMLButtonElement>('#chat-emoji-toggle')!
  const emojiPicker = panel.querySelector<HTMLElement>('#chat-emoji-picker')!
  const feedback = panel.querySelector<HTMLParagraphElement>('#chat-feedback')!
  const newest = panel.querySelector<HTMLButtonElement>('#chat-new')!
  const typing = panel.querySelector<HTMLElement>('#chat-typing')!
  const actions = panel.querySelector<HTMLElement>('#chat-actions')!
  const replyAction = panel.querySelector<HTMLButtonElement>('#chat-reply-action')!
  const reactionOptions = panel.querySelector<HTMLElement>('#chat-reaction-options')!
  const reply = panel.querySelector<HTMLElement>('#chat-reply')!
  const replyAuthor = panel.querySelector<HTMLElement>('#chat-reply-author')!
  const replyText = panel.querySelector<HTMLElement>('#chat-reply-text')!
  const cancelReply = panel.querySelector<HTMLButtonElement>('#cancel-reply')!
  const updateScrollbar = bindScrollbar(log, panel.querySelector<HTMLElement>('#chat-scrollbar')!, stopScrollAnimation)
  const desktopPointer = window.matchMedia('(hover: hover) and (pointer: fine)')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const peerRole = role === 'host' ? 'guest' : 'host'
  const messages = new Map<number, MessageView>()
  let connection: Connection = 'connecting'
  let epoch: number | null = null
  let names = roomNicknames(roomId, 0)
  let members: Presence | null = null
  let swipe: { pointer: number; x: number; y: number; row: HTMLElement; trigger: HTMLButtonElement; entry: ChatEntry; dragging: boolean } | null = null
  let skipTap: HTMLButtonElement | null = null
  let lastSequence = 0
  let followTail = true
  let scrollFrame = 0
  let wheelTarget: number | null = null
  let replying: ChatEntry | null = null
  let openActions: { entry: ChatEntry; trigger: HTMLButtonElement } | null = null
  let pending: { id: string; text: string; replyTo?: number; retries: number; waiting: boolean } | null = null
  let retryTimer = 0
  let typingSentAt: number | null = null
  let peerTypingEpoch: number | null = null
  let peerTypingTimer = 0

  function scrollBottom() {
    return log.scrollHeight - log.clientHeight
  }

  function isAtBottom() {
    return scrollBottom() - log.scrollTop < 40
  }

  function shouldFollowTail() {
    return wheelTarget === null && (followTail || isAtBottom())
  }

  function stopScrollAnimation() {
    if (!scrollFrame) return
    cancelAnimationFrame(scrollFrame)
    scrollFrame = 0
    wheelTarget = null
    followTail = isAtBottom()
  }

  function animateScroll(target: () => number, duration: number) {
    cancelAnimationFrame(scrollFrame)
    const from = log.scrollTop
    const start = performance.now()
    function step(now: number) {
      const progress = Math.min(1, Math.max(0, (now - start) / duration))
      log.scrollTop = from + (target() - from) * (1 - (1 - progress) ** 3)
      if (progress < 1) scrollFrame = requestAnimationFrame(step)
      else {
        scrollFrame = 0
        wheelTarget = null
        followTail = isAtBottom()
        if (followTail) newest.hidden = true
      }
    }
    scrollFrame = requestAnimationFrame(step)
  }

  function scrollToBottom(smooth = false) {
    stopScrollAnimation()
    followTail = true
    newest.hidden = true
    const bottom = scrollBottom()
    if (smooth && !reducedMotion.matches && bottom - log.scrollTop > 1) animateScroll(scrollBottom, 190)
    else log.scrollTop = bottom
    updateScrollbar()
  }

  function scrollWithWheel(event: WheelEvent) {
    const { deltaMode, deltaY, deltaX } = event
    // Keep small touchpad steps native unless a wheel animation is already in progress.
    const smallStep = deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(deltaY) < 32 && wheelTarget === null
    if (!desktopPointer.matches || !event.cancelable || event.defaultPrevented || event.ctrlKey || event.shiftKey
      || Math.abs(deltaY) <= Math.abs(deltaX) || smallStep) {
      stopScrollAnimation()
      return
    }
    const unit = deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : deltaMode === WheelEvent.DOM_DELTA_PAGE ? log.clientHeight : 1
    const distance = deltaY * unit
    const position = log.scrollTop
    const remaining = (wheelTarget ?? position) - position
    const sameDirection = Math.sign(remaining) === Math.sign(distance)
    const destination = Math.min(scrollBottom(), Math.max(0, position + distance + (sameDirection ? remaining : 0)))
    if (destination === position) {
      stopScrollAnimation()
      return
    }
    event.preventDefault()
    if (destination === wheelTarget) return
    wheelTarget = destination
    followTail = false
    animateScroll(() => destination, reducedMotion.matches ? 85 : 155)
  }

  function showFeedback(text: string) {
    if (feedback.textContent !== text) feedback.textContent = text
    feedback.hidden = !text
  }

  function updateComposer() {
    send.disabled = connection !== 'connected' || epoch === null || epoch < 0 || Boolean(pending?.waiting) || !input.value.trim()
    input.disabled = connection === 'removed' || connection === 'closed'
    emojiToggle.disabled = input.disabled
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 106)}px`
  }

  function renderTyping() {
    const active = connection === 'connected' && epoch !== null && peerTypingEpoch === epoch
    typing.hidden = !active
  }

  function stopTyping() {
    if (typingSentAt === null) return
    sendTyping(false)
    typingSentAt = null
  }

  function setReply(entry: ChatEntry | null) {
    replying = entry
    reply.hidden = !entry
    replyAuthor.textContent = entry ? 'Ответ' : ''
    replyText.textContent = entry ? chatExcerpt(entry.text) : ''
  }

  function beginReply(entry: ChatEntry) {
    if (connection !== 'connected' || entry.role === role || !messages.has(entry.sequence)) return
    setReply(entry)
    closeActions()
    input.focus({ preventScroll: true })
  }

  function resetSwipe() {
    if (!swipe) return
    swipe.row.style.removeProperty('--reply-slide')
    delete swipe.row.dataset.replySwipe
    delete swipe.row.dataset.replySwipeLeft
    swipe = null
  }

  function refreshNames() {
    const currentEpoch = Math.max(epoch ?? 0, members?.guestEpoch ?? 0)
    const fallback = roomNicknames(roomId, currentEpoch)
    const guestJoined = members?.guestEpoch === currentEpoch && members.guestJoined
    const next = {
      host: members?.host.nickname || fallback.host,
      guest: guestJoined && members?.guest.nickname || fallback.guest,
    }
    const label = members && (role === 'guest' || guestJoined) ? next[peerRole] : 'Чат'
    if (heading.textContent !== label) heading.textContent = label
    if (names.host === next.host && names.guest === next.guest) return
    names = next
    for (const { entry, trigger, author } of messages.values()) {
      const name = names[entry.role]
      trigger.setAttribute('aria-label', `${name}: ${entry.text}`)
      if (author) author.textContent = name
    }
  }

  function closeActions() {
    if (!openActions) return
    openActions.trigger.setAttribute('aria-expanded', 'false')
    actions.hidden = true
    openActions = null
  }

  function placeActions() {
    if (!openActions) return
    const anchor = openActions.trigger.parentElement?.getBoundingClientRect()
    const history = log.getBoundingClientRect()
    if (!anchor || !openActions.trigger.isConnected || anchor.bottom <= history.top || anchor.top >= history.bottom) {
      closeActions()
      return
    }
    const bounds = panel.getBoundingClientRect()
    const width = actions.offsetWidth
    const height = actions.offsetHeight
    const left = (openActions.entry.role === role ? anchor.right - width : anchor.left) - bounds.left
    const above = anchor.top - bounds.top - height - 7
    const top = above >= 7 ? above : anchor.bottom - bounds.top + 7
    actions.style.left = `${Math.max(7, Math.min(left, panel.clientWidth - width - 7))}px`
    actions.style.top = `${Math.max(7, Math.min(top, panel.clientHeight - height - 7))}px`
  }

  function react(entry: ChatEntry, id: ChatReaction) {
    sendReaction(entry.sequence, entry.reactions?.[role] === id ? null : id)
  }

  const reactionButtons = CHAT_REACTIONS.map(({ id, emoji, label }) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = emoji
    button.title = label
    button.setAttribute('aria-label', label)
    button.addEventListener('click', () => {
      if (!openActions) return
      const { entry, trigger } = openActions
      react(entry, id)
      closeActions()
      trigger.focus({ preventScroll: true })
    })
    reactionOptions.append(button)
    return { id, button }
  })

  function updateActionReactions() {
    const selected = openActions?.entry.reactions?.[role]
    for (const { id, button } of reactionButtons) button.setAttribute('aria-pressed', String(id === selected))
  }

  function showActions(trigger: HTMLButtonElement, entry: ChatEntry, focusMenu: boolean) {
    closeActions()
    if (connection !== 'connected') return
    openActions = { entry, trigger }
    trigger.setAttribute('aria-expanded', 'true')
    replyAction.hidden = entry.role === role
    actions.hidden = false
    updateActionReactions()
    placeActions()
    if (focusMenu && openActions) reactionButtons[0].button.focus({ preventScroll: true })
  }

  function renderReactions(message: MessageView) {
    const { entry, chips, trigger } = message
    const focused = chips.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.reaction : undefined
    chips.replaceChildren()
    for (const { id, emoji, label } of CHAT_REACTIONS) {
      const count = Number(entry.reactions?.host === id) + Number(entry.reactions?.guest === id)
      if (!count) continue
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.dataset.reaction = id
      chip.textContent = count === 1 ? emoji : `${emoji} ${count}`
      chip.setAttribute('aria-label', `${label} · ${count}`)
      chip.setAttribute('aria-pressed', String(entry.reactions?.[role] === id))
      chip.addEventListener('click', () => react(entry, id))
      chips.append(chip)
    }
    chips.hidden = !chips.childElementCount
    if (focused) (chips.querySelector<HTMLElement>(`[data-reaction='${focused}']`) ?? trigger).focus({ preventScroll: true })
  }

  function applyReactions(sequence: number, reactions: ChatEntry['reactions']) {
    const message = messages.get(sequence)
    if (!message || (message.entry.reactions?.host === reactions?.host && message.entry.reactions?.guest === reactions?.guest)) return
    message.entry.reactions = reactions
    renderReactions(message)
    if (openActions?.entry === message.entry) updateActionReactions()
  }

  function bubble(entry: ChatEntry) {
    const row = document.createElement('li')
    const own = entry.role === role
    row.className = own ? 'message-own' : 'message-peer'
    row.dataset.sequence = String(entry.sequence)
    const frame = document.createElement('div')
    frame.className = 'message-bubble'
    const body = document.createElement('button')
    body.type = 'button'
    body.className = 'message-content'
    body.setAttribute('aria-controls', actions.id)
    body.setAttribute('aria-expanded', 'false')
    body.addEventListener('click', (event) => {
      if (openActions?.trigger === body) closeActions()
      else showActions(body, entry, event.detail === 0)
    })
    body.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      showActions(body, entry, false)
    })
    body.setAttribute('aria-label', `${names[entry.role]}: ${entry.text}`)
    let author: HTMLSpanElement | undefined
    if (!own) {
      author = document.createElement('span')
      author.className = 'message-author'
      author.textContent = names[entry.role]
      body.append(author)
    }
    if (entry.reply) {
      const quote = document.createElement('span')
      quote.className = 'message-quote'
      const excerpt = document.createElement('span')
      excerpt.textContent = entry.reply.text
      quote.append(excerpt)
      body.append(quote)
    }
    const text = document.createElement('span')
    text.className = 'message-text'
    text.textContent = entry.text
    body.append(text)
    const footer = document.createElement('div')
    footer.className = 'message-footer'
    const chips = document.createElement('div')
    chips.className = 'message-reactions'
    footer.append(chips)
    if (entry.sentAt !== undefined) {
      const date = new Date(entry.sentAt)
      if (Number.isFinite(date.getTime())) {
        const stamp = document.createElement('time')
        stamp.className = 'message-time'
        stamp.dateTime = date.toISOString()
        stamp.textContent = messageClock.format(date)
        footer.append(stamp)
      }
    }
    frame.append(body, footer)
    if (own) row.append(frame)
    else {
      const wrap = document.createElement('div')
      wrap.className = 'message-bubble-wrap'
      const swipeIcon = document.createElement('span')
      swipeIcon.className = 'message-swipe-icon'
      swipeIcon.textContent = '↩'
      swipeIcon.setAttribute('aria-hidden', 'true')
      wrap.append(swipeIcon, frame)
      row.append(wrap)
    }
    const message = { entry, chips, trigger: body, author }
    messages.set(entry.sequence, message)
    renderReactions(message)
    return row
  }

  function submit() {
    if (send.disabled) return
    const text = input.value
    const replyTo = replying?.sequence
    const retryId = pending?.text === text && pending.replyTo === replyTo ? pending.id : undefined
    const id = sendMessage(text, replyTo, retryId)
    if (!id) return
    stopTyping()
    pending = { id, text, replyTo, retries: 0, waiting: true }
    showFeedback('Отправляем…')
    scheduleRetry()
    updateComposer()
  }

  function scheduleRetry() {
    window.clearTimeout(retryTimer)
    if (connection !== 'connected' || !pending?.waiting) return
    retryTimer = window.setTimeout(() => {
      if (!pending?.waiting || connection !== 'connected') return
      if (pending.retries >= 2) {
        pending.waiting = false
        showFeedback('Сообщение осталось в поле ввода. Можно отправить его снова.')
        updateComposer()
        return
      }
      pending.retries += 1
      sendMessage(pending.text, pending.replyTo, pending.id)
      scheduleRetry()
    }, 1600)
  }

  function clearPending() {
    pending = null
    window.clearTimeout(retryTimer)
  }

  function confirmDelivery(entry: ChatEntry) {
    if (entry.role !== role || pending?.id !== entry.id) return
    if (input.value === pending.text && pending.replyTo === replying?.sequence) {
      input.value = ''
      stopTyping()
      setReply(null)
    }
    clearPending()
    showFeedback('')
  }

  function editDraft() {
    updateComposer()
    if (!input.value) stopTyping()
    else {
      const now = performance.now()
      if ((typingSentAt === null || now - typingSentAt >= 1000) && sendTyping(true)) typingSentAt = now
    }
  }

  function placeEmojiPicker() {
    if (emojiPicker.hidden) return
    const composerTop = form.getBoundingClientRect().top - panel.getBoundingClientRect().top
    const space = Math.min(100, Math.max(48, composerTop - 12), panel.clientHeight - 12)
    emojiPicker.style.maxHeight = `${Math.max(0, space)}px`
    emojiPicker.style.top = `${Math.max(5, composerTop - emojiPicker.offsetHeight - 6)}px`
  }

  function setEmojiOpen(open: boolean) {
    emojiPicker.hidden = !open
    emojiToggle.setAttribute('aria-expanded', String(open))
    if (open) placeEmojiPicker()
  }

  function keepComposerFocus(event: PointerEvent) {
    if (document.activeElement === input) event.preventDefault()
  }

  for (const { emoji, label } of composerEmojis) {
    const option = document.createElement('button')
    option.type = 'button'
    option.textContent = emoji
    option.title = label
    option.setAttribute('aria-label', label)
    option.addEventListener('click', (event) => {
      const { value, selectionStart, selectionEnd, maxLength } = input
      if (value.length - (selectionEnd - selectionStart) + emoji.length > maxLength) return
      input.setRangeText(emoji, selectionStart, selectionEnd, 'end')
      editDraft()
      const returnFocus = emojiPicker.contains(document.activeElement)
      setEmojiOpen(false)
      if (event.detail === 0) input.focus({ preventScroll: true })
      else if (returnFocus) emojiToggle.focus({ preventScroll: true })
    })
    emojiPicker.append(option)
  }
  emojiToggle.addEventListener('pointerdown', keepComposerFocus)
  emojiPicker.addEventListener('pointerdown', keepComposerFocus)
  emojiToggle.addEventListener('click', (event) => {
    const open = Boolean(emojiPicker.hidden)
    setEmojiOpen(open)
    if (open && event.detail === 0) emojiPicker.querySelector('button')?.focus({ preventScroll: true })
  })

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    submit()
  })
  input.addEventListener('input', editDraft)
  input.addEventListener('blur', stopTyping)
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  })
  send.addEventListener('pointerdown', keepComposerFocus)
  cancelReply.addEventListener('click', () => {
    setReply(null)
    input.focus({ preventScroll: true })
  })
  replyAction.addEventListener('click', () => {
    if (openActions) beginReply(openActions.entry)
  })
  list.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary) return
    resetSwipe()
    skipTap = null
    if (event.pointerType !== 'touch' || connection !== 'connected' || !(event.target instanceof Element)) return
    if (event.target.closest('.message-reactions button')) return
    const row = event.target.closest<HTMLElement>('.message-peer')
    const message = messages.get(Number(row?.dataset.sequence))
    if (row && message) {
      const { trigger, entry } = message
      swipe = { pointer: event.pointerId, x: event.clientX, y: event.clientY, row, trigger, entry, dragging: false }
    }
  })
  list.addEventListener('pointermove', (event) => {
    if (!swipe || event.pointerId !== swipe.pointer) return
    const offset = event.clientX - swipe.x
    const horizontal = Math.abs(offset)
    const vertical = Math.abs(event.clientY - swipe.y)
    if (!swipe.dragging) {
      if (Math.max(horizontal, vertical) < 10) return
      if (horizontal < vertical * 1.35) return resetSwipe()
      swipe.dragging = true
      skipTap = swipe.trigger
      closeActions()
    }
    swipe.row.dataset.replySwipe = horizontal >= replySwipeDistance ? 'ready' : 'dragging'
    swipe.row.toggleAttribute('data-reply-swipe-left', offset < 0)
    swipe.row.style.setProperty('--reply-slide', `${Math.min(32, horizontal * 0.6) * Math.sign(offset)}px`)
  })
  list.addEventListener('pointerup', (event) => {
    if (!swipe || event.pointerId !== swipe.pointer) return
    const { x, y, dragging, entry } = swipe
    resetSwipe()
    const horizontal = Math.abs(event.clientX - x)
    if (dragging && horizontal >= replySwipeDistance && horizontal >= Math.abs(event.clientY - y) * 1.35) beginReply(entry)
  })
  list.addEventListener('pointercancel', (event) => {
    if (swipe?.pointer === event.pointerId) resetSwipe()
  })
  list.addEventListener('click', (event) => {
    if (!event.detail || !skipTap || !(event.target instanceof Node) || !skipTap.contains(event.target)) return
    skipTap = null
    event.preventDefault()
    event.stopPropagation()
  }, true)
  list.addEventListener('contextmenu', (event) => {
    if (!swipe?.dragging) return
    event.preventDefault()
    event.stopPropagation()
  }, true)
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Node)) return
    if (openActions && !openActions.trigger.contains(event.target)
      && !actions.contains(event.target)) closeActions()
    if (!emojiPicker.hidden && !emojiToggle.contains(event.target) && !emojiPicker.contains(event.target)) setEmojiOpen(false)
  })
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (!emojiPicker.hidden) {
      event.preventDefault()
      setEmojiOpen(false)
      if (document.activeElement !== input) emojiToggle.focus({ preventScroll: true })
    } else if (openActions) {
      const trigger = openActions.trigger
      closeActions()
      trigger.focus({ preventScroll: true })
    }
  })
  log.addEventListener('scroll', () => {
    if (!scrollFrame) followTail = isAtBottom()
    if (followTail) newest.hidden = true
    updateScrollbar()
    placeActions()
  })
  log.addEventListener('wheel', scrollWithWheel, { passive: false })
  log.addEventListener('touchmove', stopScrollAnimation, { passive: true })
  log.addEventListener('keydown', (event) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)
      || event.key === ' ' && event.target === log) stopScrollAnimation()
  })
  const observer = new ResizeObserver(() => {
    if (followTail && !scrollFrame) scrollToBottom()
    else updateScrollbar()
    placeActions()
    placeEmojiPicker()
  })
  observer.observe(log)
  observer.observe(list)
  observer.observe(form)
  newest.addEventListener('click', () => scrollToBottom(true))

  return {
    setParticipants(presence: Presence) {
      members = presence
      refreshNames()
    },
    setConnection(state: Connection) {
      if (connection === state) return
      connection = state
      if (state !== 'connected') {
        resetSwipe()
        closeActions()
        setEmojiOpen(false)
        typingSentAt = null
        peerTypingEpoch = null
        window.clearTimeout(peerTypingTimer)
      }
      renderTyping()
      scheduleRetry()
      updateComposer()
    },
    setPeerTyping(remaining: number, currentEpoch: number) {
      window.clearTimeout(peerTypingTimer)
      peerTypingEpoch = remaining > 0 ? currentEpoch : null
      if (peerTypingEpoch !== null) peerTypingTimer = window.setTimeout(() => {
        peerTypingEpoch = null
        renderTyping()
      }, Math.min(remaining, CHAT_TYPING_LIFETIME))
      renderTyping()
    },
    receive(update: ChatUpdate) {
      if (update.type === 'chat-reaction') {
        if (update.epoch === epoch) applyReactions(update.sequence, update.reactions)
        return
      }
      if (update.type === 'chat-error') {
        if (pending?.id === update.id) {
          clearPending()
          showFeedback(update.error)
        }
      } else if (update.type === 'chat-snapshot') {
        const previousEpoch = epoch
        const reset = epoch !== update.chat.epoch
        const atBottom = reset || shouldFollowTail()
        const scrollTop = log.scrollTop
        epoch = update.chat.epoch
        if (reset) refreshNames()
        renderTyping()
        const sequence = update.chat.messages.at(-1)?.sequence ?? 0
        const hasNewMessages = sequence > lastSequence
        const sameMessages = !reset && sequence === lastSequence && update.chat.messages.length === messages.size
        lastSequence = sequence
        if (sameMessages) {
          for (const entry of update.chat.messages) applyReactions(entry.sequence, entry.reactions)
        } else {
          log.setAttribute('aria-busy', 'true')
          resetSwipe()
          closeActions()
          messages.clear()
          list.replaceChildren(...update.chat.messages.map(bubble))
          log.removeAttribute('aria-busy')
        }
        if (reset && previousEpoch !== null) {
          clearPending()
          typingSentAt = null
          input.value = ''
          setReply(null)
          showFeedback('')
        } else if (pending) {
          const delivered = update.chat.messages.find((entry) => entry.id === pending?.id && entry.role === role)
          if (delivered) confirmDelivery(delivered)
        }
        if (atBottom) {
          if (!sameMessages || !scrollFrame) scrollToBottom()
        } else {
          log.scrollTop = scrollTop
          if (hasNewMessages) newest.hidden = false
        }
      } else if (update.epoch === epoch) {
        const { entry } = update
        confirmDelivery(entry)
        if (entry.sequence > lastSequence) {
          const atBottom = shouldFollowTail() || entry.role === role
          lastSequence = entry.sequence
          const row = bubble(entry)
          row.classList.add('message-arriving')
          list.append(row)
          const oldest = list.firstElementChild as HTMLElement | null
          if (list.childElementCount > CHAT_HISTORY && oldest) {
            messages.delete(Number(oldest.dataset.sequence))
            oldest.remove()
          }
          if (openActions && !list.contains(openActions.trigger)) closeActions()
          if (atBottom) scrollToBottom(true)
          else newest.hidden = false
        }
      }
      updateComposer()
    },
  }
}
