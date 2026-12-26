import { CHAT_LIMIT, type ChatMediaDraft, type ChatCursor, type ChatReaction } from '../shared/chat.js'
import { normalizeRoomProfile, type RoomProfile } from '../shared/room-profile.js'
import { setRoomConnection } from './api.js'
import type { Connection, ResumedMessage, Role, RoomUpdate, ServerMessage } from './room-protocol.js'

type ClockSample = { rtt: number; offset: number; receivedAt: number }

type RoomConnectionCallbacks = {
  onConnecting: () => void
  onSuspend: () => void
  onDisconnect: (state: Connection) => void
  onResume: (message: ResumedMessage, restoring: boolean) => void
  onMessage: (message: RoomUpdate) => void
  onClock: () => void
}

export class RoomConnection {
  private socket: WebSocket | null = null
  private status: Connection = 'connecting'
  private clockSamples: ClockSample[] = []
  private clockResetAt = 0
  private reconnectTimer = 0
  private handshakeTimer = 0
  private resumeTimer = 0
  private pollTimer = 0
  private resumeSequence = 0
  private pendingResume: number | null = null
  private lastResumeAt = -Infinity
  private checkingMembership = false
  private previousConnection?: string
  private previousTab?: string
  private chatCursor: ChatCursor | null = null
  private profile = normalizeRoomProfile()
  private retries = 0
  private lastMessage = 0

  constructor(private roomId: string, private role: Role, private callbacks: RoomConnectionCallbacks) {}

  get state() { return this.status }

  start() {
    const visibilityChanged = () => {
      this.send({ type: 'visibility', hidden: document.hidden })
      if (document.hidden) this.callbacks.onSuspend()
      else this.requestSync(true)
    }
    document.addEventListener('visibilitychange', visibilityChanged)
    window.addEventListener('pageshow', (event) => { if (event.persisted) visibilityChanged() })
    window.addEventListener('focus', () => {
      if (!document.hidden && performance.now() - this.lastResumeAt > 700) this.requestSync()
    })
    window.addEventListener('online', () => this.requestSync())
    window.addEventListener('offline', () => {
      if (this.socket) this.disconnect()
    })

    window.setInterval(() => {
      if (this.socket?.readyState !== WebSocket.OPEN) return
      if (document.hidden) return
      if (performance.now() - this.lastMessage > 12_000) this.requestSync()
      else this.probeClock()
    }, 5000)
    this.connect()
  }

  reconnect() {
    if (this.status === 'replaced') {
      this.previousConnection = undefined
      this.previousTab = undefined
      this.status = 'reconnecting'
    }
    this.requestSync()
  }

  sendChat(text: string, replyTo?: number, retryId?: string, media?: ChatMediaDraft) {
    const content = text.trim()
    if (this.status !== 'connected' || !this.chatCursor || (!content && !media) || content.length > CHAT_LIMIT) return null
    const id = retryId ?? Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return this.send({ type: 'chat-send', epoch: this.chatCursor.epoch, text: content, replyTo, id, ...media }) ? id : null
  }

  sendTyping(typing: boolean) {
    if (this.status !== 'connected' || !this.chatCursor) return false
    return this.send({ type: 'chat-typing', epoch: this.chatCursor.epoch, typing })
  }

  setProfile(profile: RoomProfile) {
    const previous = this.profile
    if (profile.nickname === previous.nickname && profile.color === previous.color && profile.avatar === previous.avatar) return
    this.profile = profile
    this.send({ type: 'profile', ...profile })
  }

  sendReaction(sequence: number, reaction: ChatReaction | null) {
    if (this.status !== 'connected' || !this.chatCursor) return false
    return this.send({ type: 'chat-react', epoch: this.chatCursor.epoch, sequence, reaction })
  }

  private connect() {
    if (this.socket || this.status === 'closed' || this.status === 'removed' || this.status === 'replaced') return
    window.clearTimeout(this.reconnectTimer)
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${protocol}//${location.host}/api/rooms/${this.roomId}/socket`
    const socket = this.previousTab ? new WebSocket(url, 'nrave.resume.' + this.previousTab) : new WebSocket(url)
    this.socket = socket
    this.chatCursor = null
    this.callbacks.onConnecting()
    this.handshakeTimer = window.setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) this.disconnect()
    }, 6500)

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return
      window.clearTimeout(this.handshakeTimer)
      this.lastMessage = performance.now()
      if (document.hidden) this.send({ type: 'visibility', hidden: true })
      this.send({ type: 'profile', ...this.profile })
      this.requestSync()
    })
    socket.addEventListener('message', (event: MessageEvent<string>) => {
      if (this.socket !== socket) return
      const message = JSON.parse(event.data) as ServerMessage
      this.lastMessage = performance.now()
      switch (message.type) {
        case 'replaced':
          this.disconnect(4001)
          break
        case 'resumed': {
          if (message.id !== this.pendingResume) break
          window.clearTimeout(this.resumeTimer)
          this.pendingResume = null
          this.updateClock(message.clientTime, message.serverTime)
          const restoring = this.status !== 'connected'
          this.previousConnection = message.connectionId
          this.previousTab = message.tabId
          setRoomConnection(message.connectionId)
          this.status = 'connected'
          if (restoring) {
            this.retries = 0
            this.startPolling(message.pollInterval)
          }
          this.callbacks.onResume(message, restoring)
          if (restoring) {
            for (const delay of [30, 95, 180]) {
              window.setTimeout(() => {
                if (this.socket === socket && this.status === 'connected') this.probeClock()
              }, delay)
            }
          }
          break
        }
        case 'pong':
          this.updateClock(message.clientTime, message.serverTime)
          this.callbacks.onClock()
          break
        case 'presence':
        case 'suggestion':
        case 'chat-profiles':
          this.callbacks.onMessage(message)
          break
        case 'video-queue':
        case 'timeline':
          if (this.status === 'connected') this.callbacks.onMessage(message)
          break
        case 'chat-snapshot': {
          if (this.status !== 'connected') break
          const { epoch, messages, reactionRevision = 0 } = message.chat
          const sequence = messages.at(-1)?.sequence ?? 0
          const current = this.chatCursor
          if (current && (epoch < current.epoch || (epoch === current.epoch
            && (sequence < current.sequence || reactionRevision < current.reactionRevision)))) break
          this.callbacks.onMessage(message)
          this.chatCursor = { epoch, sequence, reactionRevision }
          break
        }
        case 'chat-entry': {
          const cursor = this.chatCursor
          if (this.status === 'connected' && cursor?.epoch === message.epoch && message.entry.sequence <= cursor.sequence + 1) {
            this.callbacks.onMessage(message)
            cursor.sequence = Math.max(cursor.sequence, message.entry.sequence)
          }
          break
        }
        case 'chat-reaction': {
          const cursor = this.chatCursor
          if (this.status === 'connected' && cursor?.epoch === message.epoch && message.sequence <= cursor.sequence
            && message.reactionRevision === cursor.reactionRevision + 1) {
            this.callbacks.onMessage(message)
            cursor.reactionRevision = message.reactionRevision
          }
          break
        }
        case 'chat-error':
          this.callbacks.onMessage(message)
          break
      }
    })
    socket.addEventListener('close', (event) => {
      if (this.socket === socket) this.disconnect(event.code)
    })
  }

  private disconnect(code?: number) {
    setRoomConnection()
    const oldSocket = this.socket
    this.socket = null
    this.chatCursor = null
    this.pendingResume = null
    window.clearTimeout(this.handshakeTimer)
    window.clearTimeout(this.resumeTimer)
    window.clearTimeout(this.pollTimer)
    if (oldSocket && oldSocket.readyState < WebSocket.CLOSING) oldSocket.close()
    this.status = code === 4001 ? 'replaced' : code === 4004 ? 'closed' : code === 4003 ? 'removed' : 'reconnecting'
    this.callbacks.onDisconnect(this.status)
    this.scheduleReconnect()
  }

  private scheduleReconnect() {
    window.clearTimeout(this.reconnectTimer)
    if (this.status !== 'reconnecting' || !navigator.onLine || document.hidden) return
    const backoff = Math.min(3800, 240 * 2 ** Math.min(this.retries++, 4))
    this.reconnectTimer = window.setTimeout(() => void this.confirmAndReconnect(), backoff + Math.random() * 120)
  }

  private async confirmAndReconnect() {
    if (this.checkingMembership || this.socket || this.status !== 'reconnecting') return
    window.clearTimeout(this.reconnectTimer)
    this.checkingMembership = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 4000)
    try {
      // An automatic retry must not take over a newer tab if the close frame was lost.
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (this.previousConnection) headers.set('X-Nrave-Connection', this.previousConnection)
      const response = await fetch(`/api/rooms/${this.roomId}/join`, {
        method: 'POST', headers, body: '{}', signal: controller.signal,
      })
      if (response.status === 404) this.disconnect(4004)
      else if (response.status === 409) this.disconnect(4001)
      else if (response.status === 401 || response.status === 403) this.disconnect(this.role === 'host' ? 4004 : 4003)
      else if (response.ok) {
        const { role } = await response.json() as { role: Role }
        if (role === this.role) this.connect()
        else location.reload()
      }
      else this.scheduleReconnect()
    } catch {
      this.scheduleReconnect()
    } finally {
      window.clearTimeout(timeout)
      this.checkingMembership = false
    }
  }

  private requestSync(restore = false) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      if (restore && this.status === 'connected') {
        this.status = 'resuming'
        this.callbacks.onSuspend()
      }
      if (this.pendingResume !== null) {
        if (!restore) return
        // A reply queued before the browser suspended can describe an older room state.
        window.clearTimeout(this.resumeTimer)
      }
      const socket = this.socket
      const id = ++this.resumeSequence
      const now = performance.now()
      if (this.status !== 'connected') {
        this.clockSamples = []
        this.clockResetAt = now
      }
      this.pendingResume = id
      this.lastResumeAt = now
      this.send({ type: 'resume', id, clientTime: now })
      if (this.status !== 'connected') this.probeClock()
      this.resumeTimer = window.setTimeout(() => {
        if (this.socket === socket && this.pendingResume === id) this.disconnect()
      }, 2400)
    } else if (this.status === 'reconnecting' && navigator.onLine && !document.hidden) {
      void this.confirmAndReconnect()
    }
  }

  send(data: object) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(data))
    return true
  }

  private probeClock() {
    this.send({ type: 'ping', clientTime: performance.now() })
  }

  private startPolling(interval?: number) {
    window.clearTimeout(this.pollTimer)
    const delay = () => document.hidden ? 1000 : Math.max(200, interval ?? 1000)
    const poll = () => {
      if (this.status === 'connected') {
        if (interval) this.send({ type: 'pull', rtt: this.roundTripTime(), chat: this.chatCursor })
        else this.send({ type: 'chat-sync', chat: this.chatCursor })
      }
      this.pollTimer = window.setTimeout(poll, delay())
    }
    this.pollTimer = window.setTimeout(poll, delay())
  }

  roundTripTime() {
    const rtt = Math.min(...this.clockSamples.map((sample) => sample.rtt))
    return Number.isFinite(rtt) ? rtt : undefined
  }

  private updateClock(clientTime: number, serverTime: number) {
    if (clientTime < this.clockResetAt) return
    const receivedAt = performance.now()
    this.clockSamples = this.clockSamples.filter((sample) => receivedAt - sample.receivedAt < 30_000)
    this.clockSamples.push({ rtt: receivedAt - clientTime, offset: serverTime - (clientTime + receivedAt) / 2, receivedAt })
  }

  serverTime() {
    let best: ClockSample | undefined
    for (const sample of this.clockSamples) {
      if (!best || sample.rtt < best.rtt) best = sample
    }
    return performance.now() + (best?.offset ?? 0)
  }

}
