import { element } from './site-shell.js'
import { chatDelayKey, readChatDelay } from './room-preferences.js'
import { bindVideoFit } from './video-fit.js'
import { bindChatPosition } from './chat-position.js'
import './glass-room.css'

export function bindGlassRoom(host: boolean, closePopovers: () => void, updateAccess: () => void) {
  const desktop = matchMedia('(min-width: 761px) and (hover: hover) and (pointer: fine)')
  if (/Android/i.test(navigator.userAgent)) return { enabled: false, afterSend() {}, bindMenu() {}, onIncoming() {} }
  const enabled = () => desktop.matches
  const screen = element('room-screen')
  const chat = element('chat-panel')
  const input = element<HTMLTextAreaElement>('chat-input')
  const menu = element('room-menu')
  bindVideoFit(screen, menu)
  const positionChat = bindChatPosition(screen, chat)
  const list = menu.querySelector<HTMLElement>('.room-menu-list')!
  const video = element('choose-video')
  const participants = element<HTMLDialogElement>('participants')
  const people = element('show-participants')
  const actions = document.createElement('div')
  actions.className = 'glass-actions'
  participants.append(actions)
  if (host) {
    const heading = document.createElement('div')
    heading.className = 'access-heading'
    heading.innerHTML = '<span>Участники</span><span>Могут менять видео</span>'
    element('participant-list').before(heading)
  }

  const moved = [video, ...(host ? [element('invite-room'), element('close-room')] : [list.querySelector('a')!])]
  const slots = moved.map(node => {
    const slot = document.createComment('mobile')
    node.before(slot)
    return slot
  })
  const labels = [[people, 'Настройка комнаты'], [element('room-settings-toggle'), 'Настройки']] as const
  for (const [button, caption] of labels) {
    const text = document.createElement('span')
    text.className = 'glass-label'
    text.textContent = caption
    button.append(text)
  }
  const launcher = document.createElement('button')
  launcher.type = 'button'
  launcher.className = 'chat-launcher'
  launcher.setAttribute('aria-label', 'Открыть чат')
  launcher.setAttribute('aria-controls', 'chat-input')
  const badge = document.createElement('span')
  badge.className = 'chat-unread'
  badge.hidden = true
  launcher.append(badge)
  let unread = 0
  function setUnread(count: number) {
    if (unread === count) return
    unread = count
    badge.textContent = count > 99 ? '99+' : String(count)
    badge.hidden = !count
    launcher.setAttribute('aria-label', count ? `Открыть чат. Новых сообщений: ${count}` : 'Открыть чат')
  }
  element('chat-form').append(launcher)
  // Remember the entire approach area, but only intercept clicks on the plane itself.
  chat.addEventListener('pointerenter', () => {
    if (enabled() && chat.hasAttribute('data-compact')) launcher.setAttribute('data-opening', '')
  })
  chat.addEventListener('pointermove', event => {
    if (!launcher.hasAttribute('data-opening')) return
    const bounds = launcher.getBoundingClientRect()
    if (Math.hypot(event.clientX - bounds.x - 24, event.clientY - bounds.y - 24) > 36) {
      launcher.removeAttribute('data-opening')
    }
  })
  chat.addEventListener('pointerdown', event => {
    if (!launcher.contains(event.target as Node)) launcher.removeAttribute('data-opening')
  })
  launcher.addEventListener('click', () => {
    launcher.removeAttribute('data-opening')
    input.focus({ preventScroll: true })
  })

  let delay = readChatDelay()
  let timer = 0
  let typingUntil = 0
  let composing = false
  let typingOutside = false
  function fold() {
    if (!enabled() || !delay || screen.classList.contains('moving-chat') || chat.matches(':hover')) return
    if ((composing || typingOutside && input.value) && document.activeElement === input) return
    const remaining = typingUntil - performance.now()
    if (document.activeElement === input && input.value && remaining > 0) {
      timer = window.setTimeout(fold, Math.ceil(remaining))
      return
    }
    launcher.removeAttribute('data-opening')
    closePopovers()
    if (document.activeElement instanceof HTMLElement && chat.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    chat.setAttribute('data-idle', '')
    chat.setAttribute('data-compact', '')
  }
  function scheduleFold() {
    clearTimeout(timer)
    if (!enabled() || !delay || chat.matches(':hover')) return
    if (delay === 'instant') fold()
    else timer = window.setTimeout(fold, delay * 1000)
  }
  function reveal() {
    if (!enabled()) return
    setUnread(0)
    chat.removeAttribute('data-idle')
    chat.removeAttribute('data-compact')
    if (chat.matches(':hover')) clearTimeout(timer)
    else if (typeof delay === 'number' && delay > 0) scheduleFold()
  }
  function typing() {
    typingUntil = performance.now() + 2000
    if (enabled() && delay === 'instant' && !chat.matches(':hover')) {
      typingOutside = document.activeElement === input && Boolean(input.value)
      clearTimeout(timer)
      if (!typingOutside) timer = window.setTimeout(fold, 2000)
    }
  }
  input.addEventListener('compositionstart', () => { composing = true })
  input.addEventListener('compositionend', () => { composing = false; typing() })
  function applyDelay() {
    clearTimeout(timer)
    chat.toggleAttribute('data-instant', delay === 'instant')
    if (delay === 'instant' && !chat.matches(':hover')) fold()
    else if (!delay || !chat.hasAttribute('data-compact')) reveal()
  }
  window.addEventListener('storage', event => {
    if (event.key !== chatDelayKey && event.key !== null) return
    delay = readChatDelay()
    applyDelay()
  })
  chat.addEventListener('pointerenter', () => { typingOutside = false })
  chat.addEventListener('pointerleave', scheduleFold)
  input.addEventListener('blur', () => {
    if (!typingOutside) return
    typingOutside = false
    queueMicrotask(scheduleFold)
  })
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape' && typingOutside && !event.isComposing) input.blur()
  })
  for (const event of ['pointerenter', 'pointerup', 'focusin', 'input', 'keydown', 'pointerdown']) {
    chat.addEventListener(event, reveal, event === 'keydown')
  }
  chat.addEventListener('input', event => { if (event.target === input) typing() })
  // A folded chat announces arrivals only through the unread badge.
  new MutationObserver(() => {
    if (chat.hasAttribute('data-compact') && launcher.offsetWidth) return
    reveal()
  }).observe(element('chat-messages'), { childList: true })

  function layout() {
    const glass = enabled()
    screen.classList.toggle('glass-room', glass)
    positionChat()
    people.setAttribute('aria-label', people.title = glass ? 'Настройка комнаты' : 'Участники')
    element('participants-title').textContent = people.title
    input.placeholder = glass ? 'Написать сообщение' : 'Сообщение'
    if (host) element('invite-caption').textContent = glass ? 'Скопировать приглашение' : 'Позвать'
    if (glass) {
      list.prepend(video)
      if (host) video.after(element('invite-room'))
      actions.append(...moved.slice(host ? 2 : 1))
      applyDelay()
    } else {
      clearTimeout(timer)
      setUnread(0)
      launcher.removeAttribute('data-opening')
      chat.removeAttribute('data-compact')
      chat.removeAttribute('data-idle')
      moved.forEach((node, i) => slots[i].after(node))
    }
  }

  return {
    afterSend() {
      typingOutside = false
      typingUntil = 0
      scheduleFold()
    },
    get enabled() { return enabled() },
    onIncoming(count: number) {
      if (!count) setUnread(0)
      else if (enabled() && chat.hasAttribute('data-compact') && launcher.offsetWidth) setUnread(unread + count)
    },
    bindMenu(dismiss: () => void) {
      layout()
      desktop.addEventListener('change', () => {
        dismiss()
        participants.close()
        layout()
        updateAccess()
      })
      video.addEventListener('click', () => { if (enabled()) dismiss() }, true)
      actions.addEventListener('click', () => participants.close(), true)
      document.addEventListener('keydown', event => {
        if (enabled() && event.key === 'Escape' && menu.dataset.open === 'true' && !event.defaultPrevented) dismiss()
      })
    },
  }
}
