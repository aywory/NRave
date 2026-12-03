import { DEMO_MEDIA, MAX_DURATION, PLAYBACK_END_WINDOW_SECONDS, otherRole, positionAt, type MediaSource, type PlaybackIssue, type PlaybackStart, type PlaybackState, type PlaybackTimeline, type RoomRole } from '../shared/playback.js'
import { CHAT_LIMIT, type ChatCursor, type ChatEntry, type ChatReaction, type ChatReactions, type ChatSnapshot } from '../shared/chat.js'
import type { VideoQueue } from '../shared/video-queue.js'
import { mountPlayer, type Player, type PlayerEvent, type Reading } from './players.js'

export type Role = RoomRole
export type Connection = 'connecting' | 'connected' | 'resuming' | 'reconnecting' | 'replaced' | 'closed' | 'removed'

type Member = { online: boolean; ready: boolean; nickname?: string; typingFor?: number; issue?: PlaybackIssue | null; issueFor?: number; position?: number | null; rutubePrimed?: boolean }
export type Presence = { type: 'presence'; host: Member; guest: Member; guestJoined: boolean; guestEpoch: number; mediaVersion?: number }
export type Suggestion = { url: string; title: string }
export type ChatUpdate = { type: 'chat-snapshot'; chat: ChatSnapshot }
  | { type: 'chat-entry'; epoch: number; entry: ChatEntry }
  | { type: 'chat-reaction'; epoch: number; sequence: number; reactions: ChatReactions; reactionRevision: number }
  | { type: 'chat-error'; id: string; error: string }
type ServerMessage = (PlaybackTimeline & { type: 'timeline' }) | Presence | ChatUpdate
  | { type: 'resumed'; id: number; clientTime: number; serverTime: number; timeline: PlaybackTimeline; presence: Presence; suggestion: Suggestion | null; queue?: VideoQueue; pollInterval?: number }
  | { type: 'pong'; clientTime: number; serverTime: number }
  | { type: 'suggestion'; suggestion: Suggestion | null }
  | { type: 'video-queue'; queue: VideoQueue }

export type PlayerView = {
  connection: Connection
  media: MediaSource
  position: number
  peerPosition: number | null
  playing: boolean
  actualPlaying: boolean
  ended: boolean
  controller: Role
  waitingFor: Role | null
  canContinue: boolean
  ready: boolean
  buffering: boolean
  preparing: boolean
  waitingForRutube: boolean
  startError: string | null
  advertising: boolean
  needsActivation: boolean
  consentNeeded: boolean
  error: string | null
}

type ClockSample = { rtt: number; offset: number; receivedAt: number }
type Preparation = { id: number; phase: 'starting' | 'pausing' | 'ready'; attemptedAt: number }
type RutubeCorrection = { revision: number; startedAt: number; attempts: number; alignedAt: number | null }
type RutubeSample = { position: number; revision: number; controlVersion: number; moving: boolean }

const RATE_ADJUST_DRIFT = 0.20
const RATE_SETTLED_DRIFT = 0.08
const CATCH_UP_DRIFT = 0.84
const CATCH_UP_DELAY_MS = 400
const SEEK_COOLDOWN_MS = 2800
const SEEK_BUFFER_MARGIN = 0.25
const RUTUBE_RECOVERY_DRIFT = 4
const RUTUBE_CORRECTION_INTERVAL_MS = 6200
const RUTUBE_LOADING_DELAY_MS = 500
const RUTUBE_WARMUP_LOAD_MS = 9000
const RESUME_BUFFER_WAIT_MS = 2400
const PEER_POSITION_INTERVAL_MS = 800

export class RoomPlayer {
  private socket: WebSocket | null = null
  private connection: Connection = 'connecting'
  private timeline: PlaybackTimeline | null = null
  private members: Presence | null = null
  private media: MediaSource = DEMO_MEDIA
  private mediaVersion = -1
  private player: Player | null = null
  private playerEpoch = 0
  private confirmedDuration: number | null = null
  private reportedDuration = false
  private youtubeConsent = false
  private muted = true
  private nativeRequest: { revision: number; until: number } | null = null
  private preparation: Preparation | null = null
  private resumeSeekRevision: number | null = null
  private ignorePlayerEventsUntil = 0
  private lastPlayAttempt = -Infinity
  private clockSamples: ClockSample[] = []
  private clockResetAt = 0
  private appliedRevision = -1
  private commandId = 0
  private scheduleTimer = 0
  private reconnectTimer = 0
  private handshakeTimer = 0
  private resumeTimer = 0
  private pollTimer = 0
  private resumeSequence = 0
  private pendingResume: number | null = null
  private lastResumeAt = -Infinity
  private checkingMembership = false
  private chatCursor: ChatCursor | null = null
  private nickname = ''
  private retries = 0
  private driftStartedAt: number | null = null
  private lastSeekAt = -Infinity
  private rutubeSeekRetryRevision = -1
  private rutubeRestartRevision = -1
  private rutubeStartup: { revision: number; position: number; startedAt: number } | null = null
  private rutubeWarmup: { openedAt: number; attemptedAt: number; primed: boolean } | null = null
  private rutubeWarmupRetryVersion = -1
  private rutubeCorrection: RutubeCorrection | null = null
  private lastRutubeCorrectionAt = -Infinity
  private rutubeLoadingSince: number | null = null
  private lastRutubeSample: RutubeSample | null = null
  private lastMessage = 0
  private lastReadySent: string | null = null
  private lastPositionSent: number | null = null
  private lastPositionSentAt = -Infinity
  private endedRevision = -1
  constructor(
    private stage: HTMLElement,
    private roomId: string,
    private role: Role,
    private onView: (view: PlayerView) => void,
    private onPresence: (presence: Presence) => void,
    private onSuggestion: (suggestion: Suggestion | null) => void,
    private onQueue: (queue: VideoQueue) => void,
    private onChat: (update: ChatUpdate) => void,
  ) {
    try { this.youtubeConsent = localStorage.getItem('nrave-youtube-consent') === '1' } catch { /* Playable for this visit. */ }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.holdLocalPlayback()
      else this.requestSync(true)
    })
    window.addEventListener('pageshow', (event) => { if (event.persisted) this.requestSync(true) })
    window.addEventListener('focus', () => {
      if (!document.hidden && performance.now() - this.lastResumeAt > 700) this.requestSync()
    })
    window.addEventListener('online', () => this.requestSync())
    window.addEventListener('offline', () => {
      if (this.socket) this.disconnect()
    })

    window.setInterval(() => this.reconcile(), 200)
    window.setInterval(() => {
      if (this.socket?.readyState !== WebSocket.OPEN) return
      if (document.hidden) return
      if (performance.now() - this.lastMessage > 12_000) this.requestSync()
      else this.probeClock()
    }, 5000)
    this.connect()
  }

  private get controller() {
    return this.timeline?.control?.role ?? 'host'
  }

  private get controlVersion() {
    return this.timeline?.control?.version ?? 0
  }

  private canContinue() {
    return !this.timeline?.waitingFor || Boolean(this.members?.host.ready && this.members.guest.ready)
  }

  private control(action: 'play' | 'pause' | 'seek', position: number | undefined, observedRevision: number) {
    if (this.role !== this.controller || this.connection !== 'connected' || !this.timeline
      || (action === 'play' && !this.canContinue())) return false
    return this.send({ type: 'control', action, position, observedRevision, id: ++this.commandId,
      mediaVersion: this.mediaVersion, controlVersion: this.controlVersion })
  }

  transferControl(role: Role, guestEpoch: number) {
    if (this.role !== 'host' || this.connection !== 'connected' || !this.timeline) return false
    return this.send({ type: 'transfer-control', role, guestEpoch, controlVersion: this.controlVersion })
  }

  waitForPeer() {
    if (this.connection !== 'connected' || !this.timeline) return
    this.send({ type: 'wait-for-peer', mediaVersion: this.mediaVersion })
  }

  allowYouTube() {
    this.youtubeConsent = true
    try { localStorage.setItem('nrave-youtube-consent', '1') } catch { /* This visit is still allowed. */ }
    this.openPlayer()
    this.reconcile()
  }

  retryMedia() {
    this.openPlayer()
    this.reconcile()
  }

  reconnect() {
    if (this.connection === 'replaced') this.connection = 'reconnecting'
    this.requestSync()
  }

  sendChat(text: string, replyTo?: number, retryId?: string) {
    const content = text.trim()
    if (this.connection !== 'connected' || !this.chatCursor || !content || content.length > CHAT_LIMIT) return null
    const id = retryId ?? Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return this.send({ type: 'chat-send', epoch: this.chatCursor.epoch, text: content, replyTo, id }) ? id : null
  }

  sendTyping(typing: boolean) {
    if (this.connection !== 'connected' || !this.chatCursor) return false
    return this.send({ type: 'chat-typing', epoch: this.chatCursor.epoch, typing })
  }

  setNickname(nickname: string) {
    if (nickname === this.nickname) return
    this.nickname = nickname
    this.send({ type: 'nickname', nickname })
  }

  sendReaction(sequence: number, reaction: ChatReaction | null) {
    if (this.connection !== 'connected' || !this.chatCursor) return false
    return this.send({ type: 'chat-react', epoch: this.chatCursor.epoch, sequence, reaction })
  }

  private connect() {
    if (this.socket || this.connection === 'closed' || this.connection === 'removed' || this.connection === 'replaced') return
    window.clearTimeout(this.reconnectTimer)
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${protocol}//${location.host}/api/rooms/${this.roomId}/socket`)
    this.socket = socket
    this.chatCursor = null
    this.lastReadySent = null
    this.appliedRevision = -1
    this.commandId = 0
    this.emitView()
    this.handshakeTimer = window.setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) this.disconnect()
    }, 6500)

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return
      window.clearTimeout(this.handshakeTimer)
      this.lastMessage = performance.now()
      this.send({ type: 'nickname', nickname: this.nickname })
      this.requestSync()
    })
    socket.addEventListener('message', (event: MessageEvent<string>) => {
      if (this.socket !== socket) return
      const message = JSON.parse(event.data) as ServerMessage
      this.lastMessage = performance.now()
      switch (message.type) {
        case 'resumed': {
          if (message.id !== this.pendingResume) break
          window.clearTimeout(this.resumeTimer)
          this.pendingResume = null
          this.updateClock(message.clientTime, message.serverTime)
          const restoring = this.connection !== 'connected'
          this.connection = 'connected'
          if (restoring) {
            this.retries = 0
            this.nativeRequest = null
            this.appliedRevision = -1
            this.driftStartedAt = null
            this.lastSeekAt = -Infinity
            this.lastPlayAttempt = -Infinity
            this.endedRevision = -1
            this.startPolling(message.pollInterval)
          }
          this.members = message.presence
          this.onPresence(message.presence)
          this.onSuggestion(message.suggestion)
          if (message.queue) this.onQueue(message.queue)
          this.applyTimeline(message.timeline)
          if (restoring) {
            for (const delay of [30, 95, 180]) {
              window.setTimeout(() => {
                if (this.socket === socket && this.connection === 'connected') this.probeClock()
              }, delay)
            }
          }
          break
        }
        case 'pong':
          this.updateClock(message.clientTime, message.serverTime)
          this.reconcile()
          break
        case 'presence':
          this.members = message
          this.onPresence(message)
          if (this.connection === 'connected') this.emitView()
          break
        case 'suggestion':
          this.onSuggestion(message.suggestion)
          break
        case 'video-queue':
          if (this.connection === 'connected') this.onQueue(message.queue)
          break
        case 'chat-snapshot': {
          if (this.connection !== 'connected') break
          const { epoch, messages, reactionRevision = 0 } = message.chat
          const sequence = messages.at(-1)?.sequence ?? 0
          const current = this.chatCursor
          if (current && (epoch < current.epoch || (epoch === current.epoch
            && (sequence < current.sequence || reactionRevision < current.reactionRevision)))) break
          this.onChat(message)
          this.chatCursor = { epoch, sequence, reactionRevision }
          break
        }
        case 'chat-entry': {
          const cursor = this.chatCursor
          if (this.connection === 'connected' && cursor?.epoch === message.epoch && message.entry.sequence <= cursor.sequence + 1) {
            this.onChat(message)
            cursor.sequence = Math.max(cursor.sequence, message.entry.sequence)
          }
          break
        }
        case 'chat-reaction': {
          const cursor = this.chatCursor
          if (this.connection === 'connected' && cursor?.epoch === message.epoch && message.sequence <= cursor.sequence
            && message.reactionRevision === cursor.reactionRevision + 1) {
            this.onChat(message)
            cursor.reactionRevision = message.reactionRevision
          }
          break
        }
        case 'chat-error':
          this.onChat(message)
          break
        case 'timeline':
          if (this.connection === 'connected') this.applyTimeline(message)
          break
      }
    })
    socket.addEventListener('close', (event) => {
      if (this.socket === socket) this.disconnect(event.code)
    })
  }

  private applyTimeline(timeline: PlaybackTimeline) {
    const newest = timeline.pending.at(-1) ?? timeline.active
    const previous = this.timeline?.pending.at(-1) ?? this.timeline?.active
    const controlVersion = timeline.control?.version ?? 0
    if (timeline.mediaVersion < this.mediaVersion || newest.revision < this.appliedRevision || controlVersion < this.controlVersion) return
    if (controlVersion !== this.controlVersion) {
      this.nativeRequest = null
      this.endedRevision = -1
      this.reportedDuration = false
      this.rutubeCorrection = null
    }
    if (timeline.media.provider === 'rutube' && newest.advancing !== undefined && previous?.revision === newest.revision) {
      const now = this.serverTime()
      const change = positionAt(newest, now, timeline.media.duration) - positionAt(previous, now, timeline.media.duration)
      if (Math.abs(change) > RUTUBE_RECOVERY_DRIFT) this.rutubeCorrection = null
    }
    this.timeline = timeline
    this.confirmedDuration = timeline.media.duration
    if (timeline.mediaVersion !== this.mediaVersion) {
      const autoplay = this.mediaVersion >= 0 && timeline.media.provider === 'rutube' && newest.playing && newest.advancing === false
      this.media = timeline.media
      this.mediaVersion = timeline.mediaVersion
      this.reportedDuration = false
      this.lastReadySent = null
      this.openPlayer({ autoplay })
    }
    this.reconcile()
  }

  private disconnect(code?: number) {
    const oldSocket = this.socket
    this.socket = null
    this.timeline = null
    this.members = null
    this.chatCursor = null
    this.pendingResume = null
    window.clearTimeout(this.handshakeTimer)
    window.clearTimeout(this.resumeTimer)
    window.clearTimeout(this.pollTimer)
    if (oldSocket && oldSocket.readyState < WebSocket.CLOSING) oldSocket.close()
    this.connection = code === 4001 ? 'replaced' : code === 4004 ? 'closed' : code === 4003 ? 'removed' : 'reconnecting'
    this.holdLocalPlayback()
    if (this.connection === 'closed' || this.connection === 'removed') {
      this.playerEpoch += 1
      this.player?.destroy()
      this.player = null
      this.stage.replaceChildren()
      this.onChat({ type: 'chat-snapshot', chat: { epoch: -1, messages: [] } })
    }
    this.scheduleReconnect()
    this.emitView()
  }

  private holdLocalPlayback() {
    window.clearTimeout(this.scheduleTimer)
    this.driftStartedAt = null
    this.resumeSeekRevision = null
    this.expectPlayerEvents()
    this.player?.pause()
    this.player?.setRate?.(1)
    this.finishPreparation()
    this.emitView()
  }

  private scheduleReconnect() {
    window.clearTimeout(this.reconnectTimer)
    if (this.connection !== 'reconnecting' || !navigator.onLine || document.hidden) return
    const backoff = Math.min(3800, 240 * 2 ** Math.min(this.retries++, 4))
    this.reconnectTimer = window.setTimeout(() => void this.confirmAndReconnect(), backoff + Math.random() * 120)
  }

  private async confirmAndReconnect() {
    if (this.checkingMembership || this.socket || this.connection !== 'reconnecting') return
    window.clearTimeout(this.reconnectTimer)
    this.checkingMembership = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 4000)
    try {
      const response = await fetch(`/api/rooms/${this.roomId}/join`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal,
      })
      if (response.status === 404) this.disconnect(4004)
      else if (response.status === 401 || response.status === 403) this.disconnect(this.role === 'guest' ? 4003 : 4004)
      else if (response.ok) this.connect()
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
      if (restore && this.connection === 'connected') {
        this.connection = 'resuming'
        this.holdLocalPlayback()
      }
      if (this.pendingResume !== null) return
      const socket = this.socket
      const id = ++this.resumeSequence
      const now = performance.now()
      if (this.connection !== 'connected') {
        this.clockSamples = []
        this.clockResetAt = now
      }
      this.pendingResume = id
      this.lastResumeAt = now
      this.send({ type: 'resume', id, clientTime: now })
      if (this.connection !== 'connected') this.probeClock()
      this.resumeTimer = window.setTimeout(() => {
        if (this.socket === socket && this.pendingResume === id) this.disconnect()
      }, 2400)
    } else if (this.connection === 'reconnecting' && navigator.onLine && !document.hidden) {
      void this.confirmAndReconnect()
    }
  }

  private send(data: object) {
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
      if (this.connection === 'connected') {
        if (interval) this.send({ type: 'pull', rtt: this.roundTripTime(), chat: this.chatCursor })
        else this.send({ type: 'chat-sync', chat: this.chatCursor })
      }
      this.pollTimer = window.setTimeout(poll, delay())
    }
    this.pollTimer = window.setTimeout(poll, delay())
  }

  private roundTripTime() {
    const rtt = Math.min(...this.clockSamples.map((sample) => sample.rtt))
    return Number.isFinite(rtt) ? rtt : undefined
  }

  private updateClock(clientTime: number, serverTime: number) {
    if (clientTime < this.clockResetAt) return
    const receivedAt = performance.now()
    this.clockSamples = this.clockSamples.filter((sample) => receivedAt - sample.receivedAt < 30_000)
    this.clockSamples.push({ rtt: receivedAt - clientTime, offset: serverTime - (clientTime + receivedAt) / 2, receivedAt })
  }

  private serverTime() {
    let best: ClockSample | undefined
    for (const sample of this.clockSamples) {
      if (!best || sample.rtt < best.rtt) best = sample
    }
    return performance.now() + (best?.offset ?? 0)
  }

  private openPlayer({ recoveringPlayback = false, autoplay = false } = {}) {
    const epoch = ++this.playerEpoch
    const previousPlayer = this.player
    this.player = null
    this.appliedRevision = -1
    this.nativeRequest = null
    this.preparation = null
    this.resumeSeekRevision = null
    this.driftStartedAt = null
    this.lastSeekAt = -Infinity
    this.rutubeCorrection = null
    this.lastRutubeCorrectionAt = -Infinity
    this.rutubeLoadingSince = null
    this.rutubeStartup = null
    this.rutubeWarmup = null
    this.lastPlayAttempt = -Infinity
    this.ignorePlayerEventsUntil = performance.now() + 900
    this.stage.dataset.provider = this.media.provider
    const preparingRutube = this.media.provider === 'rutube' && Boolean(this.timeline?.start)
    const now = this.serverTime()
    const current = this.timeline?.pending.filter((state) => state.effectiveAt <= now).at(-1) ?? this.timeline?.active
    const startPosition = this.media.provider === 'rutube' && current ? positionAt(current, now, this.confirmedDuration) : undefined
    const report = (event?: PlayerEvent, nativeControl?: boolean) => {
      if (epoch === this.playerEpoch) this.handlePlayerEvent(event, nativeControl)
    }
    if (preparingRutube && startPosition === 0) {
      this.player = previousPlayer?.replaceVideo?.(this.media, report) ?? null
      if (this.player) return
    }
    previousPlayer?.destroy()
    const placeholder = document.createElement('span')
    placeholder.className = 'player-placeholder'
    placeholder.textContent = this.media.provider === 'youtube' && !this.youtubeConsent ? 'YouTube' : 'Загружаем видео…'
    this.stage.replaceChildren(placeholder)
    if (this.media.provider === 'youtube' && !this.youtubeConsent) return
    if (recoveringPlayback && current && startPosition !== undefined) {
      this.rutubeStartup = { revision: current.revision, position: Math.floor(startPosition), startedAt: performance.now() }
    }
    const muted = preparingRutube || this.media.provider === 'demo' || this.muted
    this.player = mountPlayer(this.stage, this.media, muted, report, startPosition, autoplay || preparingRutube)
  }

  private handlePlayerEvent(event?: PlayerEvent, nativeControl = false) {
    if (event === 'resync') {
      this.reconcile(true)
      return
    }
    const now = performance.now()
    const state = this.timeline?.pending.at(-1) ?? this.timeline?.active
    const afterAutoplayBlock = event === 'activated'
    if (this.connection === 'connected' && !document.hidden && state && !this.timeline?.start && this.player && event && event !== 'update'
      && (afterAutoplayBlock || nativeControl || now > this.ignorePlayerEventsUntil)) {
      const reading = this.player.read()
      const duration = this.confirmedDuration ?? reading.duration
      const position = positionAt(state, this.serverTime(), duration)
      const expectedPlaying = state.playing && (duration === null || position < duration)
      if (afterAutoplayBlock && expectedPlaying && reading.mode === 'playing') {
        this.reconcile(true)
        return
      }
      const actualPause = event === 'pause' && expectedPlaying && (nativeControl || reading.mode === 'paused')
      const actualPlay = (event === 'play' || afterAutoplayBlock) && !expectedPlaying && (nativeControl || reading.mode === 'playing')
      const seekTolerance = nativeControl && this.player.setRate ? 0.1 : 0.65
      const actualSeek = event === 'seek' && Math.abs(reading.position - position) > seekTolerance
      if (reading.mode !== 'ad' && !reading.error && (actualPause || actualPlay || actualSeek)) {
        const action = actualSeek ? 'seek' : actualPlay ? 'play' : 'pause'
        const observedPosition = actualPause && (reading.seekPending || reading.seekUnconfirmed) ? undefined : reading.position
        if (this.control(action, observedPosition, state.revision)) {
          this.nativeRequest = { revision: state.revision, until: now + 1200 }
        } else if (actualSeek) {
          this.reconcile(true)
          return
        }
      }
    }
    this.reconcile()
  }

  private expectPlayerEvents() {
    this.ignorePlayerEventsUntil = performance.now() + 1050
  }

  private prepareStart(start: PlaybackStart, player: Player, reading: Reading) {
    if (this.preparation?.id !== start.id) {
      this.preparation = { id: start.id, phase: 'starting', attemptedAt: -Infinity }
      this.nativeRequest = null
      if (!player.setRate) player.setMuted(true)
    }
    const preparation = this.preparation
    const now = performance.now()
    if (player.setRate) {
      if (preparation.phase === 'ready' || reading.error) return
      if (reading.mode === 'playing') {
        this.expectPlayerEvents()
        player.pause()
        return
      }
      const atStart = Math.abs(reading.position - start.position) <= 0.06
      if (!atStart && reading.seekable && reading.mode !== 'buffering' && now - preparation.attemptedAt > 500) {
        preparation.attemptedAt = now
        this.expectPlayerEvents()
        player.seek(start.position, false)
        return
      }
      const ahead = Math.min(0.75, Math.max(0, (reading.duration ?? Infinity) - start.position - 0.04))
      if (atStart && reading.ready && reading.mode === 'paused' && (reading.bufferedAhead ?? 0) >= ahead) {
        preparation.phase = 'ready'
        this.send({ type: 'prepared', mediaVersion: this.mediaVersion, startId: start.id })
      }
      return
    }
    if (!reading.ready || reading.error || reading.mode === 'ad' || reading.seekPending || preparation.phase === 'ready') return

    const rutube = this.media.provider === 'rutube'
    const tolerance = rutube ? 0.5 : 0.28
    if (preparation.phase === 'starting') {
      if (reading.mode === 'playing') {
        preparation.phase = 'pausing'
        preparation.attemptedAt = now
        this.expectPlayerEvents()
        player.pause()
      } else if (reading.mode !== 'buffering' && !reading.needsActivation
        && document.visibilityState === 'visible' && this.stageInView() && now - preparation.attemptedAt > 650) {
        if (preparation.attemptedAt === -Infinity && reading.seekable && (!rutube || reading.contentReady)
          && Math.abs(reading.position - start.position) > (rutube ? tolerance : 0.18)) {
          player.seek(start.position, false)
        }
        preparation.attemptedAt = now
        this.expectPlayerEvents()
        player.play()
      }
      return
    }

    if (reading.mode === 'paused' && Math.abs(reading.position - start.position) <= tolerance) {
      preparation.phase = 'ready'
      this.send({ type: 'prepared', mediaVersion: this.mediaVersion, startId: start.id })
    } else if (reading.mode !== 'buffering' && now - preparation.attemptedAt > 600) {
      preparation.attemptedAt = now
      this.expectPlayerEvents()
      if (reading.mode === 'playing') player.pause()
      else if (reading.seekable) player.seek(start.position, false)
    }
  }

  private warmRutube(player: Player, reading: Reading, position: number, now: number) {
    if (!this.rutubeWarmup) {
      this.rutubeWarmup = { openedAt: now, attemptedAt: -Infinity, primed: false }
      player.setMuted(true)
    }
    const warmup = this.rutubeWarmup
    warmup.primed = false
    if (!reading.ready || reading.error || reading.mode === 'ad') return
    if (!reading.contentReady) {
      // The iframe can respond before its decoder is ready to receive Play.
      if (now - warmup.openedAt >= RUTUBE_WARMUP_LOAD_MS && this.rutubeWarmupRetryVersion !== this.mediaVersion) {
        this.rutubeWarmupRetryVersion = this.mediaVersion
        this.openPlayer()
      }
      return
    }
    if (reading.mode === 'playing') {
      this.expectPlayerEvents()
      player.pause()
    } else if (reading.mode === 'paused' && !reading.seekPending && !reading.pauseFailed) {
      if (reading.contentStarted) {
        // The guest has passed the preroll and can resume from the prepared frame.
        warmup.primed = Math.abs(reading.position - position) <= 0.5 && !reading.playPending
        if (!warmup.primed && now - warmup.attemptedAt > 650) {
          warmup.attemptedAt = now
          this.seekPlayer(player, position, false, now)
        }
      } else if (!reading.needsActivation && this.stageInView() && now - warmup.attemptedAt > 650) {
        warmup.attemptedAt = now
        this.expectPlayerEvents()
        player.play()
      }
    }
  }

  private finishPreparation() {
    if (!this.preparation) return
    this.preparation = null
    this.appliedRevision = -1
    this.lastPlayAttempt = -Infinity
    this.player?.setMuted(this.muted)
  }

  private seekPlayer(player: Player, position: number, playing: boolean, now: number) {
    this.expectPlayerEvents()
    this.driftStartedAt = null
    this.lastSeekAt = now
    player.setRate?.(1)
    player.seek(position, playing)
  }

  private finishResumeSeek(player: Player, reading: Reading, position: number, now: number) {
    if (reading.mode === 'buffering') return false
    const drift = position - reading.position
    const canSeekWithinBuffer = (reading.bufferedAhead ?? 0) >= drift + SEEK_BUFFER_MARGIN
    const needsMoreData = !reading.ready || (drift >= CATCH_UP_DRIFT && !canSeekWithinBuffer)
    if (needsMoreData && now - this.lastSeekAt < RESUME_BUFFER_WAIT_MS) return false

    this.resumeSeekRevision = null
    // A cold seek can finish after the room has advanced. Align once in the loaded range before playing.
    if (reading.ready && drift > 0.3 && canSeekWithinBuffer) {
      this.seekPlayer(player, position, false, now)
      return false
    }
    return true
  }

  private correctDrift(player: Player, reading: Reading, position: number, now: number) {
    const drift = position - reading.position
    const needsSeek = drift >= CATCH_UP_DRIFT || (!player.setRate && drift < -1)
    this.driftStartedAt = needsSeek ? this.driftStartedAt ?? now : null
    const bufferedAhead = reading.bufferedAhead
    // Let the decoder keep playing until the destination has data to continue from.
    const canSeekWithinBuffer = bufferedAhead === undefined || bufferedAhead >= drift + SEEK_BUFFER_MARGIN
    if (this.driftStartedAt !== null && now - this.driftStartedAt >= CATCH_UP_DELAY_MS && canSeekWithinBuffer
      && reading.seekable && now - this.lastSeekAt >= SEEK_COOLDOWN_MS) {
      this.seekPlayer(player, position, true, now)
      return
    }
    if (!player.setRate) return
    const rate = reading.rate ?? 1
    const slowDown = drift < -(rate < 1 ? RATE_SETTLED_DRIFT : RATE_ADJUST_DRIFT)
    const speedUp = drift > (rate > 1 ? RATE_SETTLED_DRIFT : RATE_ADJUST_DRIFT) && (bufferedAhead ?? 0) >= 0.5
    player.setRate(slowDown ? 0.95 : speedUp ? 1.05 : 1)
  }

  private correctRutubeDrift(player: Player, reading: Reading, state: PlaybackState, position: number, playing: boolean, now: number) {
    const correction = this.rutubeCorrection
    if (this.role === this.controller || state.advancing === undefined || (playing && !state.advancing)
      || !reading.seekable || reading.seekPending || reading.mode === 'buffering') {
      if (correction) correction.alignedAt = null
      return
    }
    const gap = Math.abs(position - reading.position)
    if (gap <= (playing ? 0.85 : 0.55)) {
      if (correction && (!playing || reading.mode === 'playing')) {
        correction.alignedAt ??= now
        if (now - correction.alignedAt >= 1400) this.rutubeCorrection = null
      }
      return
    }
    const attempt = correction?.revision === state.revision
      ? correction : (this.rutubeCorrection = { revision: state.revision, startedAt: now, attempts: 0, alignedAt: null })
    attempt.alignedAt = null
    const largeGap = gap >= RUTUBE_RECOVERY_DRIFT
    if (attempt.attempts >= 2 || now - attempt.startedAt < 650
      || now - this.lastSeekAt < (attempt.attempts ? RUTUBE_CORRECTION_INTERVAL_MS : 1700)
      || (playing && reading.mode !== 'playing' && !largeGap)) return

    // The leader keeps playing while the guest's seek is applied, even after a rewind.
    const lead = playing ? Math.min(gap, 0.85) : 0
    const target = Math.min(position + lead, reading.duration ?? this.confirmedDuration ?? MAX_DURATION)
    const buffered = reading.bufferedRanges?.some(({ start, end }) => target >= start && target + SEEK_BUFFER_MARGIN <= end)
    if (buffered === false && !largeGap && now - attempt.startedAt < 4000) return

    // Large playback delays are recovered without continuously restarting the decoder.
    attempt.attempts += 1
    this.lastRutubeCorrectionAt = now
    this.seekPlayer(player, target, playing, now)
  }

  private reconcile(force = false) {
    window.clearTimeout(this.scheduleTimer)
    if (!this.timeline || this.connection !== 'connected' || document.hidden) {
      this.emitView()
      return
    }

    const now = this.serverTime()
    let state = this.timeline.active
    for (const pending of this.timeline.pending) {
      if (pending.effectiveAt > now && pending.revision > this.appliedRevision) {
        this.scheduleTimer = window.setTimeout(() => this.reconcile(), Math.ceil(pending.effectiveAt - now))
        break
      }
      state = pending
    }

    const player = this.player
    const reading = player?.read()
    if (this.timeline.start) {
      if (player && reading) this.prepareStart(this.timeline.start, player, reading)
      this.emitView()
      return
    }
    this.finishPreparation()
    if (reading?.duration && (this.role === 'host' || this.role === this.controller) && this.confirmedDuration === null
      && !this.reportedDuration && reading.duration <= MAX_DURATION) {
      this.reportedDuration = true
      this.send({ type: 'duration', mediaVersion: this.mediaVersion, duration: reading.duration, controlVersion: this.controlVersion })
    }
    const duration = this.confirmedDuration ?? reading?.duration
    if (player && reading && this.timeline.rutubeFirstPlay && this.role !== this.controller) {
      this.warmRutube(player, reading, positionAt(state, now, duration ?? null), performance.now())
      this.emitView()
      return
    }
    if (this.rutubeWarmup) {
      this.rutubeWarmup = null
      this.player?.setMuted(this.muted)
    }
    if (reading?.mode === 'ended' && !reading.error && duration != null) {
      const latest = this.timeline.pending.at(-1) ?? this.timeline.active
      const sameRevision = state.revision === latest.revision
      const remaining = duration - positionAt(state, now, duration)
      const rutube = this.media.provider === 'rutube'
      const pausedAtEnd = !latest.playing && latest.action === 'pause' && duration - latest.position <= PLAYBACK_END_WINDOW_SECONDS
      const waitAtRutubeEnd = rutube && (state.revision === this.appliedRevision || pausedAtEnd)
      const reachedEnd = !rutube && state.playing && state.effectiveAt <= now && sameRevision && remaining <= PLAYBACK_END_WINDOW_SECONDS
      if (waitAtRutubeEnd || reachedEnd) {
        const canReport = waitAtRutubeEnd ? (sameRevision || pausedAtEnd) : remaining <= 0.7
        if (canReport && this.role === this.controller && latest.revision !== this.endedRevision
          && this.send({ type: 'ended', mediaVersion: this.mediaVersion, observedRevision: latest.revision,
            controlVersion: this.controlVersion, position: rutube ? reading.reportedPosition ?? reading.position : undefined })) {
          this.endedRevision = latest.revision
        }
        // Let the room reach the end without restarting an already ended local player.
        this.emitView()
        return
      }
    }
    if (this.nativeRequest && (state.revision > this.nativeRequest.revision || performance.now() >= this.nativeRequest.until)) {
      this.nativeRequest = null
    }
    if (player && reading && (reading.ready || reading.seekable) && !reading.error && reading.mode !== 'ad' && !this.nativeRequest) {
      const observedAt = performance.now()
      const duration = reading.duration ?? this.confirmedDuration
      const position = positionAt(state, now, duration)
      const playing = state.playing && (duration === null || position < duration)
      const nativeVideo = Boolean(player.setRate)
      const rutube = reading.seekPending !== undefined
      const seekGap = Math.abs(position - reading.position)
      // Give the RUTUBE player time to emit its completion event if the room clock reached the end first.
      if (rutube && !playing && state.playing && reading.mode === 'playing' && seekGap <= 1) {
        this.emitView()
        return
      }
      if (!playing && reading.pauseFailed && !(this.timeline.pending.at(-1) ?? state).playing
        && this.rutubeRestartRevision !== state.revision) {
        this.rutubeRestartRevision = state.revision
        this.openPlayer({ recoveringPlayback: true })
        this.emitView()
        return
      }
      const startup = this.rutubeStartup
      if (startup) {
        // Wait for the embed to apply its start time before sending it another seek.
        const elapsed = observedAt - startup.startedAt
        const reported = reading.reportedPosition
        if (state.revision !== startup.revision || elapsed >= 4000) this.rutubeStartup = null
        else if (reported != null && reported >= startup.position - 0.75 && reported <= startup.position + elapsed / 1000 + 0.75) {
          this.appliedRevision = state.revision
          this.rutubeStartup = null
        }
      }
      if (this.resumeSeekRevision !== null) {
        if (!playing || this.resumeSeekRevision !== state.revision || force) this.resumeSeekRevision = null
        else if (!this.finishResumeSeek(player, reading, position, observedAt)) {
          this.emitView()
          return
        }
      }
      if (this.rutubeStartup) {
        this.driftStartedAt = null
      } else if (state.revision !== this.appliedRevision || (force && !rutube)) {
        this.driftStartedAt = null
        const starting = playing && (state.action === 'play' || this.appliedRevision < 0) && !force
        const seekTolerance = nativeVideo ? (starting ? 0.12 : 0.025)
          : rutube && state.action === 'play' ? 0.55
            : rutube && (this.role === this.controller || state.action !== 'seek') ? 0.45
            : state.action === 'seek' || force ? 0.05 : 0.18
        const needsSeek = seekGap > seekTolerance
        const newCommand = this.appliedRevision >= 0 && state.revision > this.appliedRevision
        // Apply the latest room position once the iframe has replied to the previous seek.
        const canSeek = reading.seekable && (newCommand || reading.mode !== 'buffering') && !reading.seekPending
        const resumeBeforePlaying = playing && nativeVideo && this.appliedRevision < 0 && reading.mode !== 'playing'
        if (!needsSeek || canSeek) this.appliedRevision = state.revision
        if (!playing && (reading.mode === 'playing' || reading.mode === 'buffering' || reading.playPending
          || (rutube && newCommand && state.action === 'pause'))) {
          this.expectPlayerEvents()
          player.pause()
        }
        if (needsSeek && canSeek) {
          if (resumeBeforePlaying) this.resumeSeekRevision = state.revision
          this.seekPlayer(player, position, playing && !resumeBeforePlaying, observedAt)
          if (resumeBeforePlaying) {
            this.emitView()
            return
          }
        } else player.setRate?.(1)
      } else if (rutube && reading.seekReverted && seekGap > RUTUBE_RECOVERY_DRIFT && this.rutubeRestartRevision !== state.revision) {
        this.rutubeRestartRevision = state.revision
        this.openPlayer({ recoveringPlayback: true })
        this.emitView()
        return
      } else if (rutube && reading.seekUnconfirmed && !reading.seekPending && reading.mode !== 'buffering'
        && this.lastSeekAt !== this.lastRutubeCorrectionAt && seekGap > 0.65 && observedAt - this.lastSeekAt >= SEEK_COOLDOWN_MS
        && (this.rutubeSeekRetryRevision !== state.revision
          || (seekGap > RUTUBE_RECOVERY_DRIFT && this.rutubeRestartRevision !== state.revision))) {
        if (this.rutubeSeekRetryRevision !== state.revision) {
          this.rutubeSeekRetryRevision = state.revision
          this.seekPlayer(player, position, playing, observedAt)
        } else {
          this.rutubeRestartRevision = state.revision
          this.openPlayer({ recoveringPlayback: true })
          this.emitView()
          return
        }
      } else if (rutube) {
        this.correctRutubeDrift(player, reading, state, position, playing, observedAt)
      } else if (playing && reading.mode === 'playing') {
        this.correctDrift(player, reading, position, observedAt)
      } else {
        this.driftStartedAt = null
        player.setRate?.(1)
      }
      const playAllowed = nativeVideo || (document.visibilityState === 'visible' && this.stageInView())
      const canStart = reading.mode !== 'buffering' && (!rutube || !player.read().seekPending)
      const retryMuted = reading.needsActivation && !this.muted
      if (playing && playAllowed && (!reading.needsActivation || retryMuted) && reading.mode !== 'playing'
        && canStart && observedAt - this.lastPlayAttempt > 650) {
        if (retryMuted) {
          this.muted = true
          player.setMuted(true)
        }
        this.expectPlayerEvents()
        this.lastPlayAttempt = observedAt
        player.play()
      } else if (!playing && reading.mode === 'playing') {
        this.expectPlayerEvents()
        player.pause()
      }
    }
    this.emitView()
  }

  private stageInView() {
    const box = this.stage.getBoundingClientRect()
    const area = box.width * box.height
    const width = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0))
    const height = Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0))
    return area > 0 && width * height > area / 2
  }

  private emitView() {
    const latest = this.timeline?.pending.at(-1) ?? this.timeline?.active
    const reading = this.player?.read()
    const duration = this.confirmedDuration ?? reading?.duration ?? this.media.duration
    const peer = this.members?.mediaVersion === this.mediaVersion ? this.members[otherRole(this.role)] : undefined
    const initialRutube = Boolean(this.timeline?.rutubeFirstPlay && !this.timeline.start)
    const waitingForRutube = initialRutube && this.role === this.controller && Boolean(peer?.online && !peer.rutubePrimed)
    const warmingRutube = initialRutube && this.role !== this.controller && !this.rutubeWarmup?.primed
    const preparing = Boolean(this.timeline?.start) || waitingForRutube || warmingRutube
    if (!preparing && !this.rutubeWarmup && this.media.provider !== 'demo' && reading?.muted !== undefined) this.muted = reading.muted
    const playing = Boolean(this.timeline?.start || (latest?.playing && (duration === null
      || positionAt(latest, Math.max(latest.effectiveAt, this.serverTime()), duration) < duration)))
    const ready = Boolean(reading?.ready && !reading.error)
    const now = performance.now()
    const stalledWarmup = warmingRutube && this.rutubeWarmup && ready && !reading?.contentReady && reading?.mode !== 'ad'
      && this.rutubeWarmupRetryVersion === this.mediaVersion && now - this.rutubeWarmup.openedAt >= RUTUBE_WARMUP_LOAD_MS
    const rutube = this.media.provider === 'rutube'
    const rutubeStarting = rutube && playing && reading?.mode === 'paused' && !reading.needsActivation
    const rawBuffering = this.resumeSeekRevision !== null || reading?.mode === 'buffering' || rutubeStarting
    this.rutubeLoadingSince = rutube && rawBuffering ? this.rutubeLoadingSince ?? now : null
    const buffering = rawBuffering && (!rutube || now - (this.rutubeLoadingSince ?? now) >= RUTUBE_LOADING_DELAY_MS)
    const advertising = reading?.mode === 'ad'
    const consentNeeded = this.media.provider === 'youtube' && !this.youtubeConsent
    const available = ready && !document.hidden && !reading?.needsActivation && !advertising && !buffering && !warmingRutube
    let issue: PlaybackIssue | null = null
    if (!document.hidden && !reading?.error && !reading?.needsActivation && !consentNeeded) {
      if (advertising) issue = 'ad'
      else if (buffering || !ready || warmingRutube) issue = 'loading'
    }
    const rutubePrimed = available && Boolean(this.rutubeWarmup?.primed)
    const readiness = rutubePrimed ? 'primed' : available ? 'ready' : issue ?? 'unavailable'
    const reported = reading?.reportedPosition === undefined ? reading?.position : reading.reportedPosition
    const position = ready && !document.hidden && !advertising && !preparing && typeof reported === 'number' && Number.isFinite(reported)
      ? Math.max(0, Math.min(MAX_DURATION, Math.floor(reported))) : null
    const newPosition = position !== this.lastPositionSent && (position === null || this.lastPositionSent === null
      || now - this.lastPositionSentAt >= PEER_POSITION_INTERVAL_MS)
    const playback = rutube && ready && reading && this.role === this.controller && !document.hidden
      && latest && latest.revision === this.appliedRevision && !reading.seekPending && !reading.seekUnconfirmed
      && !preparing && !this.nativeRequest && typeof reported === 'number'
      ? { position: reading.mode === 'playing' ? reading.position : reported, revision: latest.revision,
          controlVersion: this.controlVersion, moving: reading.mode === 'playing' } : null
    const sampleChanged = playback && (this.lastRutubeSample?.revision !== playback.revision
      || this.lastRutubeSample.controlVersion !== playback.controlVersion || this.lastRutubeSample.moving !== playback.moving)
    const sampleDue = playback && now - this.lastPositionSentAt >= PEER_POSITION_INTERVAL_MS
      && (playback.moving || latest?.advancing === undefined || Math.abs(playback.position - latest.position) > 0.25)
    if (this.connection === 'connected' && (this.lastReadySent !== readiness || newPosition || sampleChanged || sampleDue)
      && this.send({ type: 'ready', ready: available, issue, position, playback, rutubePrimed,
        mediaVersion: this.mediaVersion, rtt: this.roundTripTime() })) {
      this.lastReadySent = readiness
      this.lastPositionSent = position
      this.lastPositionSentAt = now
      this.lastRutubeSample = playback
    }
    this.onView({
      connection: this.connection,
      media: this.media,
      position: reading?.position ?? latest?.position ?? 0,
      peerPosition: this.connection === 'connected' && peer?.online ? peer.position ?? null : null,
      playing,
      actualPlaying: reading?.mode === 'playing',
      ended: reading?.mode === 'ended',
      controller: this.controller,
      waitingFor: this.timeline?.waitingFor ?? null,
      canContinue: this.canContinue(),
      ready,
      buffering,
      preparing,
      waitingForRutube,
      startError: this.timeline?.startError ?? null,
      advertising,
      needsActivation: this.connection === 'connected' && (playing || warmingRutube) && Boolean(reading?.needsActivation),
      consentNeeded,
      error: reading?.error ?? (stalledWarmup ? 'RUTUBE пока не загрузил видео. Попробуйте повторить загрузку.' : null),
    })
  }
}
