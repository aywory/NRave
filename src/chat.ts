import { CHAT_HISTORY, type ChatEntry } from '../shared/chat.js'
import type { ChatUpdate, Connection, Role } from './sync.js'

const adjectives = ['Лунный', 'Северный', 'Рыжий', 'Тихий', 'Синий', 'Зимний', 'Солнечный', 'Янтарный', 'Лесной', 'Мятный', 'Серебряный', 'Пушистый']
const animals = ['Енот', 'Лис', 'Филин', 'Кит', 'Кот', 'Барс', 'Сокол', 'Волк', 'Дельфин', 'Тигр', 'Ёж', 'Кролик']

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

export function bindChat(panel: HTMLElement, roomId: string, role: Role, sendMessage: (text: string, retryId?: string) => string | null) {
  const log = panel.querySelector<HTMLDivElement>('#chat-log')!
  const list = panel.querySelector<HTMLUListElement>('#chat-messages')!
  const form = panel.querySelector<HTMLFormElement>('#chat-form')!
  const input = panel.querySelector<HTMLTextAreaElement>('#chat-input')!
  const send = panel.querySelector<HTMLButtonElement>('#chat-send')!
  const feedback = panel.querySelector<HTMLParagraphElement>('#chat-feedback')!
  const newest = panel.querySelector<HTMLButtonElement>('#chat-new')!
  let connection: Connection = 'connecting'
  let epoch: number | null = null
  let names = roomNicknames(roomId, 0)
  let lastSequence = 0
  let followTail = true
  let pending: { id: string; text: string; retries: number; waiting: boolean } | null = null
  let retryTimer = 0

  function isAtBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40
  }

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight
    followTail = true
    newest.hidden = true
  }

  function showFeedback(text: string) {
    if (feedback.textContent !== text) feedback.textContent = text
    feedback.hidden = !text
  }

  function updateComposer() {
    send.disabled = connection !== 'connected' || epoch === null || epoch < 0 || Boolean(pending?.waiting) || !input.value.trim()
    input.disabled = connection === 'removed' || connection === 'closed'
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 106)}px`
  }

  function bubble(entry: ChatEntry) {
    const row = document.createElement('li')
    const own = entry.role === role
    row.className = own ? 'message-own' : 'message-peer'
    const speaker = document.createElement('span')
    speaker.className = 'message-author'
    speaker.textContent = own ? `${names[entry.role]} · ты` : names[entry.role]
    const text = document.createElement('span')
    text.className = 'message-text'
    text.textContent = entry.text
    row.append(speaker, text)
    return row
  }

  function submit() {
    if (send.disabled) return
    const text = input.value
    const id = sendMessage(text, pending?.text === text ? pending.id : undefined)
    if (!id) return
    pending = { id, text, retries: 0, waiting: true }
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
      sendMessage(pending.text, pending.id)
      scheduleRetry()
    }, 1600)
  }

  function clearPending() {
    pending = null
    window.clearTimeout(retryTimer)
  }

  function confirmDelivery(entry: ChatEntry) {
    if (entry.role !== role || pending?.id !== entry.id) return
    if (input.value === pending.text) input.value = ''
    clearPending()
    showFeedback('')
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    submit()
  })
  input.addEventListener('input', updateComposer)
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  })
  send.addEventListener('pointerdown', (event) => {
    if (document.activeElement === input) event.preventDefault()
  })
  log.addEventListener('scroll', () => {
    followTail = isAtBottom()
    if (followTail) newest.hidden = true
  })
  new ResizeObserver(() => { if (followTail) scrollToBottom() }).observe(log)
  newest.addEventListener('click', scrollToBottom)

  return {
    setConnection(state: Connection) {
      if (connection === state) return
      connection = state
      scheduleRetry()
      updateComposer()
    },
    receive(update: ChatUpdate) {
      if (update.type === 'chat-error') {
        if (pending?.id === update.id) {
          clearPending()
          showFeedback(update.error)
        }
      } else if (update.type === 'chat-snapshot') {
        const previousEpoch = epoch
        const reset = epoch !== update.chat.epoch
        const atBottom = reset || followTail || isAtBottom()
        const scrollTop = log.scrollTop
        epoch = update.chat.epoch
        if (reset) names = roomNicknames(roomId, epoch)
        const sequence = update.chat.messages.at(-1)?.sequence ?? 0
        const hasNewMessages = sequence > lastSequence
        lastSequence = sequence
        log.setAttribute('aria-busy', 'true')
        list.replaceChildren(...update.chat.messages.map(bubble))
        log.removeAttribute('aria-busy')
        if (reset && previousEpoch !== null) {
          clearPending()
          input.value = ''
          showFeedback('')
        } else if (pending) {
          const delivered = update.chat.messages.find((entry) => entry.id === pending?.id && entry.role === role)
          if (delivered) confirmDelivery(delivered)
        }
        if (atBottom) scrollToBottom()
        else {
          log.scrollTop = scrollTop
          if (hasNewMessages) newest.hidden = false
        }
      } else if (update.epoch === epoch) {
        const { entry } = update
        confirmDelivery(entry)
        if (entry.sequence > lastSequence) {
          const atBottom = followTail || isAtBottom() || entry.role === role
          lastSequence = entry.sequence
          list.append(bubble(entry))
          if (list.childElementCount > CHAT_HISTORY) list.firstElementChild?.remove()
          if (atBottom) scrollToBottom()
          else newest.hidden = false
        }
      }
      updateComposer()
    },
  }
}
