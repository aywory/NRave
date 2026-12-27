import { bindAttachments, createGallery } from './chat-media.js'
import { bindGifPicker } from './chat-gifs.js'
import { attachmentLabel } from '../shared/chat-media.js'
import type { ChatMediaDraft } from '../shared/chat.js'
import { CHAT_HISTORY, CHAT_REACTIONS, CHAT_TYPING_LIFETIME, chatExcerpt, type ChatEntry, type ChatReaction } from '../shared/chat.js'
import { DEFAULT_PROFILE_COLOR, type ProfileStyle } from '../shared/room-profile.js'
import { createReactionPreference } from './chat-reactions.js'
import { createRoomAvatar } from './room-avatar.js'
import { roomMemberName } from './room-members.js'
import type { ChatUpdate, Connection, Presence, Role } from './room-protocol.js'


const replySwipeDistance = 52
const doubleTapInterval = 320
const tapMovement = 10
const composerEmojis = [
  { emoji: '😀', label: 'Улыбка' },
  ...CHAT_REACTIONS,
  { emoji: '😍', label: 'В восторге' },
  { emoji: '🤔', label: 'Задумался' },
  { emoji: '😢', label: 'Грусть' },
  { emoji: '🙌', label: 'Ура' },
  { emoji: '🎉', label: 'Праздник' },
]

type MessageView = {
  entry: ChatEntry
  row: HTMLElement
  chips: HTMLElement
  trigger: HTMLButtonElement
  author?: HTMLElement
  avatar?: ReturnType<typeof createRoomAvatar>
}

export function bindChat(
  panel: HTMLElement, roomId: string, role: Role,
  sendMessage: (text: string, replyTo?: number, retryId?: string, media?: ChatMediaDraft) => string | null,
  sendTyping: (typing: boolean) => boolean,
  sendReaction: (sequence: number, reaction: ChatReaction | null) => boolean,
  onIncoming: (count: number) => void,
  afterSend: () => void,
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
  const desktopPointer = window.matchMedia('(hover: hover) and (pointer: fine)')
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
  const reactionPreference = createReactionPreference()
  const messages = new Map<number, MessageView>()
  let connection: Connection = 'connecting'
  let epoch: number | null = null
  let names = new Map<Role, string>()
  let profileStyles: Partial<Record<Role, ProfileStyle>> = {}
  let members: Presence | null = null
  let swipe: { pointer: number; x: number; y: number; row: HTMLElement; trigger: HTMLButtonElement; entry: ChatEntry; dragging: boolean; tap: boolean } | null = null
  let skipTap: HTMLElement | null = null
  let pendingTap: { trigger: HTMLButtonElement; x: number; y: number; time: number; timer: number } | null = null
  let lastSequence = 0
  let followTail = true
  let scrollFrame = 0
  let wheelTarget: number | null = null
  let replying: ChatEntry | null = null
  let openActions: { entry: ChatEntry; trigger: HTMLButtonElement } | null = null
  type Outgoing = { text: string; reply: ChatEntry | null; withFiles: boolean; media?: ChatMediaDraft; id?: string; retries: number }
  const outbox: Outgoing[] = []
  let retryTimer = 0
  let countdownTimer = 0
  let cooling = false
  let paused = false
  let typingSentAt: number | null = null
  let peerTypingEpoch: number | null = null
  let peerTypingTimer = 0

  const attachments = bindAttachments(panel, roomId, updateComposer, showFeedback)
  const gallery = createGallery(roomId, list)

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
    if (paused && feedback.childElementCount) return
    if (feedback.textContent !== text) feedback.textContent = text
    feedback.hidden = !text
  }

  function updateComposer() {
    send.disabled = connection !== 'connected' || epoch === null || epoch < 0 || paused || cooling || outbox.length >= 5
      || (!input.value.trim() && (!attachments.hasFiles || outbox.length > 0))
    input.disabled = connection === 'removed' || connection === 'closed'
    attachments.lock(outbox.length > 0 && !attachments.busy, input.disabled)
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
    replyText.textContent = entry ? chatExcerpt(entry.text || attachmentLabel(entry.attachments)) : ''
  }

  function beginReply(entry: ChatEntry) {
    if (connection !== 'connected' || !messages.has(entry.sequence)) return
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
    const connectedMembers = (members?.members ?? []).filter((member) => member.role === 'host' || members?.guestEpoch === currentEpoch)
    const next = new Map(connectedMembers.map(({ role, nickname }) => [role, roomMemberName(roomId, role, currentEpoch, nickname)]))
    for (const [member, name] of Object.entries(members?.formerNames ?? {})) next.set(member as Role, name)
    const others = connectedMembers.filter((member) => member.role !== role)
    const label = others.length === 1 ? next.get(others[0].role)! : 'Чат'
    if (heading.textContent !== label) heading.textContent = label
    if (names.size === next.size && [...next].every(([member, name]) => names.get(member) === name)) return
    names = next
    for (const message of messages.values()) updateMessageIdentity(message)
  }

  function nameOf(member: Role) {
    return names.get(member) ?? roomMemberName(roomId, member, Math.max(epoch ?? 0, members?.guestEpoch ?? 0))
  }

  function updateMessageIdentity({ entry, row, trigger, author, avatar }: MessageView) {
    const name = nameOf(entry.role)
    trigger.setAttribute('aria-label', `${name}: ${entry.text || attachmentLabel(entry.attachments)}`)
    if (!author || !avatar) return
    const style = profileStyles[entry.role]
    if (author.textContent !== name) author.textContent = name
    row.dataset.profileColor = style?.color ?? DEFAULT_PROFILE_COLOR
    avatar.update(name, style?.avatar ?? '')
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
    const next = entry.reactions?.[role] === id ? null : id
    if (sendReaction(entry.sequence, next) && next) reactionPreference.record(next)
  }

  function quickReact(entry: ChatEntry) {
    closeActions()
    const id = reactionPreference.favorite()
    if (entry.reactions?.[role] !== id) react(entry, id)
  }

  function cancelPendingTap() {
    if (pendingTap) window.clearTimeout(pendingTap.timer)
    pendingTap = null
  }

  function activateMessage(trigger: HTMLButtonElement, entry: ChatEntry, focusMenu = false) {
    if (openActions?.trigger === trigger) closeActions()
    else showActions(trigger, entry, focusMenu)
  }

  function tapMessage(trigger: HTMLButtonElement, entry: ChatEntry, x: number, y: number, image?: HTMLElement, openMenu = true) {
    const time = performance.now()
    const doubleTap = pendingTap?.trigger === trigger && time - pendingTap.time <= doubleTapInterval
      && Math.hypot(x - pendingTap.x, y - pendingTap.y) <= 24
    cancelPendingTap()
    if (doubleTap) quickReact(entry)
    else pendingTap = { trigger, x, y, time, timer: window.setTimeout(() => {
      pendingTap = null
      if (!trigger.isConnected) return
      if (image && entry.attachments) gallery.open(image, entry.attachments)
      else if (openMenu) activateMessage(trigger, entry)
    }, doubleTapInterval) }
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
    actions.hidden = false
    updateActionReactions()
    placeActions()
    if (focusMenu && openActions) reactionButtons[0].button.focus({ preventScroll: true })
  }

  function renderReactions(message: MessageView) {
    const { entry, chips, trigger } = message
    const focused = chips.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.reaction : undefined
    const reactions = Object.values(entry.reactions ?? {})
    chips.replaceChildren()
    for (const { id, emoji, label } of CHAT_REACTIONS) {
      const count = reactions.filter((reaction) => reaction === id).length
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
    if (!message) return
    const previous = Object.entries(message.entry.reactions ?? {})
    if (previous.length === Object.keys(reactions ?? {}).length
      && previous.every(([member, reaction]) => reactions?.[member as Role] === reaction)) return
    message.entry.reactions = reactions
    renderReactions(message)
    if (openActions?.entry === message.entry) updateActionReactions()
  }

  function bubble(entry: ChatEntry, continuesPrevious: boolean) {
    const row = document.createElement('li')
    const own = entry.role === role
    row.className = own ? 'message-own' : 'message-peer'
    if (!own && continuesPrevious) row.classList.add('message-continuation')
    row.dataset.sequence = String(entry.sequence)
    row.dataset.sender = entry.role
    const frame = document.createElement('div')
    frame.className = 'message-bubble'
    const body = document.createElement('button')
    body.type = 'button'
    body.className = 'message-content'
    body.setAttribute('aria-controls', actions.id)
    body.setAttribute('aria-expanded', 'false')
    row.addEventListener('click', event => {
      if (!(event.target instanceof Element) || event.target.closest('.message-reactions')) return
      if (!event.detail) {
        if (event.target === body) activateMessage(body, entry, true)
        return
      }
      const image = event.target instanceof HTMLImageElement ? event.target : undefined
      tapMessage(body, entry, event.clientX, event.clientY, image, false)
    })
    row.addEventListener('contextmenu', event => {
      event.preventDefault()
      if (swipe?.trigger === body) swipe.tap = false
      cancelPendingTap()
      showActions(body, entry, false)
    })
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
    if (entry.attachments) body.append(gallery.grid(entry.attachments))
    if (entry.text) body.append(text)
    const chips = document.createElement('div')
    chips.className = 'message-reactions'
    frame.append(body, chips)
    const wrap = document.createElement('div')
    wrap.className = 'message-bubble-wrap'
    let author: HTMLSpanElement | undefined
    let avatar: ReturnType<typeof createRoomAvatar> | undefined
    if (!own) {
      author = document.createElement('span')
      author.className = 'message-author'
      frame.prepend(author)
      avatar = createRoomAvatar()
      row.append(avatar.element)
    }
    const swipeIcon = document.createElement('span')
    swipeIcon.className = 'message-swipe-icon'
    swipeIcon.textContent = '↩'
    swipeIcon.setAttribute('aria-hidden', 'true')
    wrap.append(swipeIcon, frame)
    row.append(wrap)
    const message = { entry, row, chips, trigger: body, author, avatar }
    messages.set(entry.sequence, message)
    updateMessageIdentity(message)
    renderReactions(message)
    return row
  }

  function resetOutbox() {
    outbox.length = 0
    paused = false
    window.clearTimeout(retryTimer)
    window.clearTimeout(countdownTimer)
    cooling = false
    showFeedback('')
  }

  function countdown(ms: number, button?: HTMLButtonElement) {
    window.clearTimeout(countdownTimer)
    const until = performance.now() + ms
    function tick() {
      const left = until - performance.now()
      const seconds = Math.ceil(left / 1000)
      cooling = seconds > 0
      const label = cooling ? `Повторить через ${seconds} с` : 'Повторить'
      if (button) {
        button.textContent = label
        button.disabled = cooling
      } else showFeedback(cooling ? label : '')
      if (cooling) countdownTimer = window.setTimeout(tick, Math.ceil(left - (seconds - 1) * 1000))
      updateComposer()
    }
    tick()
  }

  // A rejected message can be edited again, but never replace a newer draft.
  function deliveryFailed(reason: string, retryAfterMs = 0) {
    window.clearTimeout(retryTimer)
    const item = outbox[0]
    if (outbox.length === 1 && !input.value && !replying && !item.id) {
      outbox.shift()
      input.value = item.text
      if (item.reply && messages.has(item.reply.sequence)) setReply(item.reply)
      if (retryAfterMs) countdown(retryAfterMs)
      else showFeedback(reason)
    } else {
      paused = true
      const resume = () => {
        window.clearTimeout(countdownTimer)
        cooling = paused = false
        showFeedback('')
        pump()
        updateComposer()
      }
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.className = 'text-button'
      retry.textContent = 'Повторить'
      retry.onclick = () => { item.retries = 0; resume() }
      const discard = document.createElement('button')
      discard.type = 'button'
      discard.className = 'text-button'
      discard.textContent = 'Пропустить'
      discard.onclick = () => {
        if (item.withFiles) attachments.clear()
        outbox.shift()
        resume()
      }
      showFeedback(reason + ' ' + chatExcerpt(item.text || 'Вложение') + ' ')
      feedback.append(retry, ' ', discard)
      if (retryAfterMs) countdown(retryAfterMs, retry)
    }
    updateComposer()
  }

  async function pump() {
    const item = outbox[0]
    if (!item || paused || connection !== 'connected' || attachments.busy) return
    if (item.withFiles && !item.media) {
      const revision = attachments.revision
      try { item.media = await attachments.upload() }
      catch (error) {
        if (outbox[0] !== item) return
        deliveryFailed(error instanceof DOMException && error.name === 'AbortError' ? 'Загрузка отменена.'
          : error instanceof Error && !(error instanceof TypeError) ? error.message : 'Не удалось загрузить. Повторите отправку.')
        return
      }
      if (outbox[0] !== item || revision !== attachments.revision) return
      if (connection !== 'connected') return
    }
    const id = sendMessage(item.text, item.reply?.sequence, item.id, item.media)
    if (!id) return deliveryFailed('Соединение прервалось.')
    item.id = id
    showFeedback(outbox.length > 1 ? `Отправляем… (${outbox.length})` : 'Отправляем…')
    scheduleRetry()
  }

  function submit() {
    if (send.disabled) return
    outbox.push({ text: input.value, reply: replying, withFiles: !outbox.length && attachments.hasFiles, retries: 0 })
    input.value = ''
    setReply(null)
    stopTyping()
    if (outbox.length === 1) void pump()
    updateComposer()
    afterSend()
  }

  function scheduleRetry() {
    window.clearTimeout(retryTimer)
    const item = outbox[0]
    if (!item || paused || connection !== 'connected') return
    if (!item.id) {
      void pump()
      return
    }
    retryTimer = window.setTimeout(() => {
      if (item.retries >= 2) return deliveryFailed('Нет подтверждения доставки.')
      item.retries++
      pump()
    }, 1600)
  }

  function confirmDelivery(entry: ChatEntry) {
    if (entry.role !== role || outbox[0]?.id !== entry.id) return
    window.clearTimeout(retryTimer)
    window.clearTimeout(countdownTimer)
    if (outbox.shift()?.withFiles) attachments.clear(true)
    cooling = paused = false
    showFeedback('')
    pump()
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
    if (panel.hasAttribute('data-down')) {
      emojiPicker.style.top = `${form.offsetHeight + 6}px`
      emojiPicker.style.maxHeight = `${Math.min(370, Math.max(0, panel.clientHeight - form.offsetHeight - 12))}px`
      return
    }
    const composerTop = form.getBoundingClientRect().top - panel.getBoundingClientRect().top
    const mobileSearch = panel.closest('[data-mobile-layout]') && emojiPicker.querySelector('.gif-search:not([hidden])')
    const top = mobileSearch ? Math.min(0, (window.visualViewport?.offsetTop ?? 0) - panel.getBoundingClientRect().top) : 0
    const space = Math.min(370, Math.max(48, composerTop - top - 12), panel.clientHeight - top - 12)
    emojiPicker.style.maxHeight = `${Math.max(0, space)}px`
    emojiPicker.style.top = `${Math.max(top + 5, composerTop - emojiPicker.offsetHeight - 6)}px`
  }

  function setEmojiOpen(open: boolean) {
    emojiPicker.hidden = !open
    emojiToggle.setAttribute('aria-expanded', String(open))
    if (open) placeEmojiPicker()
    else resetPicker()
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
  const resetPicker = bindGifPicker(emojiPicker, placeEmojiPicker, (gif, url) => {
    setEmojiOpen(false)
    if (attachments.select(gif, url) && !input.value.trim()) void submit()
  })
  emojiToggle.addEventListener('pointerdown', keepComposerFocus)
  emojiPicker.addEventListener('pointerdown', event => { if (!(event.target instanceof HTMLInputElement)) keepComposerFocus(event) })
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
    const row = event.target.closest<HTMLElement>('.message-peer, .message-own')
    const message = messages.get(Number(row?.dataset.sequence))
    if (pendingTap && pendingTap.trigger !== message?.trigger) cancelPendingTap()
    if (row && message) {
      const { trigger, entry } = message
      swipe = { pointer: event.pointerId, x: event.clientX, y: event.clientY, row, trigger, entry, dragging: false, tap: true }
    }
  })
  list.addEventListener('pointermove', (event) => {
    if (!swipe || event.pointerId !== swipe.pointer) return
    const offset = event.clientX - swipe.x
    const horizontal = Math.abs(offset)
    const vertical = Math.abs(event.clientY - swipe.y)
    if (!swipe.dragging) {
      if (Math.max(horizontal, vertical) < tapMovement) return
      cancelPendingTap()
      if (horizontal < vertical * 1.35) return resetSwipe()
      swipe.dragging = true
      skipTap = swipe.row
      closeActions()
    }
    swipe.row.dataset.replySwipe = horizontal >= replySwipeDistance ? 'ready' : 'dragging'
    swipe.row.toggleAttribute('data-reply-swipe-left', offset < 0)
    swipe.row.style.setProperty('--reply-slide', `${Math.min(32, horizontal * 0.6) * Math.sign(offset)}px`)
  })
  list.addEventListener('pointerup', (event) => {
    if (!swipe || event.pointerId !== swipe.pointer) return
    const { x, y, dragging, entry, trigger, tap, row } = swipe
    resetSwipe()
    const horizontal = Math.abs(event.clientX - x)
    const vertical = Math.abs(event.clientY - y)
    if (dragging && horizontal >= replySwipeDistance && horizontal >= vertical * 1.35) beginReply(entry)
    else if (!dragging && tap && Math.max(horizontal, vertical) < tapMovement) {
      skipTap = row
      tapMessage(trigger, entry, event.clientX, event.clientY, event.target instanceof HTMLImageElement ? event.target : undefined)
    }
  })
  list.addEventListener('pointercancel', (event) => {
    if (swipe?.pointer === event.pointerId) {
      resetSwipe()
      cancelPendingTap()
    }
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
    if (pendingTap && !pendingTap.trigger.closest('li')?.contains(event.target)) cancelPendingTap()
    if (openActions && !actions.contains(event.target) && (event.detail || !openActions.trigger.contains(event.target))) closeActions()
    if (!emojiPicker.hidden && !emojiToggle.contains(event.target) && !emojiPicker.contains(event.target)) setEmojiOpen(false)
  })
  panel.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    cancelPendingTap()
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
    placeActions()
    placeEmojiPicker()
  })
  window.visualViewport?.addEventListener('resize', placeEmojiPicker)
  observer.observe(log)
  observer.observe(list)
  observer.observe(form)
  newest.addEventListener('click', () => scrollToBottom(true))

  return {
    get sending() { return outbox.length > 0 || attachments.busy },
    closePopovers() {
      cancelPendingTap()
      closeActions()
      if (!emojiPicker.hidden) setEmojiOpen(false)
    },
    setParticipants(presence: Presence) {
      members = presence
      list.toggleAttribute('data-group', presence.members.filter((member) => member.online).length >= 3)
      refreshNames()
      const remaining = Math.max(0, ...presence.members.filter((member) => member.role !== role).map((member) => member.typingFor ?? 0))
      window.clearTimeout(peerTypingTimer)
      peerTypingEpoch = remaining > 0 ? presence.guestEpoch : null
      if (peerTypingEpoch !== null) peerTypingTimer = window.setTimeout(() => {
        peerTypingEpoch = null
        renderTyping()
      }, Math.min(remaining, CHAT_TYPING_LIFETIME))
      renderTyping()
    },
    setConnection(state: Connection) {
      if (connection === state) return
      connection = state
      if (state === 'closed' || state === 'removed') {
        resetOutbox()
        attachments.clear()
        gallery.close()
        list.replaceChildren()
        messages.clear()
      }
      if (state !== 'connected') {
        resetSwipe()
        cancelPendingTap()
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
    receive(update: ChatUpdate) {
      if (update.type === 'chat-profiles') {
        const previous = profileStyles
        profileStyles = update.styles
        for (const message of messages.values()) {
          const sender = message.entry.role
          if (message.author && (previous[sender]?.avatar !== profileStyles[sender]?.avatar
            || previous[sender]?.color !== profileStyles[sender]?.color)) updateMessageIdentity(message)
        }
        return
      }
      if (update.type === 'chat-reaction') {
        if (update.epoch === epoch) applyReactions(update.sequence, update.reactions)
        return
      }
      if (update.type === 'chat-error') {
        const item = outbox[0]
        if (item?.id === update.id) {
          item.id = undefined
          if (update.expired) {
            attachments.expire()
            item.media = undefined
          }
          deliveryFailed(update.retryAfterMs ? 'Слишком частая отправка.' : update.error, update.retryAfterMs)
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
          && update.chat.messages.every((entry) => {
            const old = messages.get(entry.sequence)?.entry
            return old?.id === entry.id && old.role === entry.role && old.text === entry.text
          })
        if (reset || sequence < lastSequence) onIncoming(0)
        else if (hasNewMessages) {
          const incoming = update.chat.messages.filter(entry => entry.sequence > lastSequence && entry.role !== role)
          if (incoming.length) onIncoming(incoming.length)
        }
        lastSequence = sequence
        if (sameMessages) {
          for (const entry of update.chat.messages) applyReactions(entry.sequence, entry.reactions)
        } else {
          log.setAttribute('aria-busy', 'true')
          resetSwipe()
          cancelPendingTap()
          closeActions()
          messages.clear()
          list.replaceChildren(...update.chat.messages.map((entry, index, entries) => bubble(entry, entry.role === entries[index - 1]?.role)))
          log.removeAttribute('aria-busy')
        }
        if (reset && previousEpoch !== null) {
          resetOutbox()
          attachments.clear()
          typingSentAt = null
          input.value = ''
          setReply(null)
          showFeedback('')
        } else {
          const delivered = outbox.length && update.chat.messages.find((entry) => entry.id === outbox[0].id && entry.role === role)
          if (delivered) confirmDelivery(delivered)
          if (replying && messages.get(replying.sequence)?.entry.id !== replying.id) {
            setReply(null)
            showFeedback('Исходное сообщение больше недоступно. Текст ответа сохранён.')
          }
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
          if (entry.role !== role) onIncoming(1)
          lastSequence = entry.sequence
          const row = bubble(entry, entry.role === list.lastElementChild?.getAttribute('data-sender'))
          row.classList.add('message-arriving')
          list.append(row)
          const oldest = list.firstElementChild as HTMLElement | null
          if (list.childElementCount > CHAT_HISTORY && oldest) {
            messages.delete(Number(oldest.dataset.sequence))
            oldest.remove()
            list.firstElementChild?.classList.remove('message-continuation')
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
