import { DEMO_MEDIA, MAX_DURATION, PLAYBACK_END_WINDOW_SECONDS, positionAt, type MediaSource, type PlaybackIssue, type PlaybackStart, type PlaybackState, type PlaybackTimeline } from '../shared/playback.js'
import type { VideoQueue } from '../shared/video-queue.js'
import { mountPlayer, type Player, type PlayerEvent, type Reading } from './players.js'
import { RoomConnection } from './room-connection.js'
import type { ChatUpdate, Connection, Presence, ResumedMessage, Role, RoomUpdate, Suggestion } from './room-protocol.js'

export type PlayerView = {
  connection: Connection
  media: MediaSource
  position: number
  playing: boolean
  actualPlaying: boolean
  ended: boolean
  controller: Role
  waitingFor: Role | null
  waitingToStart: Role[] | null
  canContinue: boolean
  ready: boolean
  buffering: boolean
  preparing: boolean
  waitingForRutube: boolean
  startError: string | null
  advertising: boolean
  needsActivation: boolean
  offerSound: boolean
  consentNeeded: boolean
  error: string | null
}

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
const PAUSE_VISIBILITY_GRACE_MS = 120

export class RoomPlayer {
  readonly connection: RoomConnection
  private serverRun?: string
  private timeline: PlaybackTimeline | null = null
  private members: Presence | null = null
  private media: MediaSource = DEMO_MEDIA
  private mediaVersion = -1
  private player: Player | null = null
  private playerEpoch = 0
  private confirmedDuration: number | null = null
  private reportedDuration = false
  private youtubeConsent = false
  // Only the viewer's choice carries over between videos, never a blocked autoplay.
  private muted = false
  private soundState: 'pending' | 'synced' | 'retrying' | 'blocked' = 'pending'
  private nativeRequest: { revision: number; until: number; pausePending?: boolean } | null = null
  private preparation: Preparation | null = null
  private resumeSeekRevision: number | null = null
  private resumeBufferWaitSince: number | null = null
  private ignorePlayerEventsUntil = 0
  private lastPlayAttempt = -Infinity
  private appliedRevision = -1
  private commandId = 0
  private scheduleTimer = 0
  private driftStartedAt: number | null = null
  private lastSeekAt = -Infinity
  private rutubeSeekRetryRevision = -1
  private rutubeRestartRevision = -1
  private rutubeStartup: { revision: number; position: number; startedAt: number } | null = null
  private rutubeWarmup: { openedAt: number; attemptedAt: number; primed: boolean } | null = null
  private rutubeWarmupRetryVersion = -1
  private skippedWarmupVersion = -1
  private rutubeCorrection: RutubeCorrection | null = null
  private lastRutubeCorrectionAt = -Infinity
  private rutubeLoadingSince: number | null = null
  private lastRutubeSample: RutubeSample | null = null
  private lastReadySent: string | null = null
  private lastPositionSent: number | null = null
  private lastPositionSentAt = -Infinity
  private endedRevision = -1
  constructor(
    private stage: HTMLElement,
    roomId: string,
    private role: Role,
    private onView: (view: PlayerView) => void,
    private onPresence: (presence: Presence) => void,
    private onSuggestion: (suggestion: Suggestion | null) => void,
    private onQueue: (queue: VideoQueue, reset?: boolean) => void,
    private onChat: (update: ChatUpdate) => void,
  ) {
    try { this.youtubeConsent = localStorage.getItem('nrave-youtube-consent') === '1' } catch { /* Playable for this visit. */ }
    this.connection = new RoomConnection(roomId, role, {
      onConnecting: () => {
        this.lastReadySent = null
        this.appliedRevision = -1
        this.commandId = 0
        this.emitView()
      },
      onSuspend: () => this.holdLocalPlayback(),
      onDisconnect: (state) => this.connectionLost(state),
      onResume: (message, restoring) => this.resume(message, restoring),
      onMessage: (message) => this.receive(message),
      onClock: () => this.reconcile(),
    })
    window.setInterval(() => this.reconcile(), 200)
    this.connection.start()
  }

  private get controller() {
    return this.timeline?.control?.role ?? 'host'
  }

  private get controlVersion() {
    return this.timeline?.control?.version ?? 0
  }

  private canContinue() {
    const waitingFor = this.timeline?.waitingFor
    return !waitingFor || Boolean(this.members?.members.find((member) => member.role === this.controller)?.ready
      && this.members.members.find((member) => member.role === waitingFor)?.ready)
  }

  private control(action: 'play' | 'pause' | 'seek', position: number | undefined, observedRevision: number) {
    if (this.role !== this.controller || this.connection.state !== 'connected' || !this.timeline
      || (action === 'play' && !this.canContinue())) return false
    return this.connection.send({ type: 'control', action, position, observedRevision, id: ++this.commandId,
      mediaVersion: this.mediaVersion, controlVersion: this.controlVersion })
  }

  transferControl(role: Role, guestEpoch: number) {
    if (this.role !== 'host' || this.connection.state !== 'connected' || !this.timeline) return false
    return this.connection.send({ type: 'transfer-control', role, guestEpoch, controlVersion: this.controlVersion })
  }

  waitForPeer() {
    if (this.connection.state !== 'connected' || !this.timeline) return
    this.connection.send({ type: 'wait-for-peer', mediaVersion: this.mediaVersion })
  }

  skipWait() {
    if (this.role !== this.controller || this.connection.state !== 'connected' || !this.timeline) return
    const { start, waitingFor, pending, active } = this.timeline
    if (!start && !waitingFor && this.timeline.rutubeFirstPlay) {
      this.skippedWarmupVersion = this.mediaVersion
      this.emitView()
      return
    }
    this.connection.send({ type: 'skip-wait', startId: start?.id, waitingFor, observedRevision: (pending.at(-1) ?? active).revision,
      mediaVersion: this.mediaVersion, controlVersion: this.controlVersion })
  }

  allowYouTube() {
    this.youtubeConsent = true
    try { localStorage.setItem('nrave-youtube-consent', '1') } catch { /* This visit is still allowed. */ }
    this.openPlayer()
    this.reconcile()
  }

  enableSound() {
    if (!this.player || this.media.provider === 'demo') return
    this.muted = false
    this.restoreSound()
    this.emitView()
  }

  retryMedia() {
    this.openPlayer()
    this.reconcile()
  }

  private resume(message: ResumedMessage, restoring: boolean) {
    const restarted = this.serverRun !== undefined && message.serverRun !== undefined && this.serverRun !== message.serverRun
    this.serverRun = message.serverRun
    if (restarted) {
      // A different source can have the same version after a rollback. Recreate the player as well.
      this.timeline = null
      this.mediaVersion = -1
      this.rutubeSeekRetryRevision = -1
      this.rutubeRestartRevision = -1
      this.rutubeWarmupRetryVersion = -1
      this.skippedWarmupVersion = -1
      this.lastRutubeSample = null
      this.resumeBufferWaitSince = null
    }
    if (restoring || restarted) {
      this.lastReadySent = null
      this.nativeRequest = null
      this.appliedRevision = -1
      this.driftStartedAt = null
      this.lastSeekAt = -Infinity
      this.lastPlayAttempt = -Infinity
      this.endedRevision = -1
    }
    this.members = message.presence
    this.onPresence(message.presence)
    this.onSuggestion(message.suggestion)
    if (message.queue) this.onQueue(message.queue, restarted)
    this.applyTimeline(message.timeline)
  }

  private receive(message: RoomUpdate) {
    switch (message.type) {
      case 'presence':
        this.members = message
        this.onPresence(message)
        if (this.connection.state === 'connected') this.emitView()
        break
      case 'suggestion':
        this.onSuggestion(message.suggestion)
        break
      case 'video-queue':
        this.onQueue(message.queue)
        break
      case 'timeline':
        this.applyTimeline(message)
        break
      default:
        this.onChat(message)
    }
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
      const now = this.connection.serverTime()
      const change = positionAt(newest, now, timeline.media.duration) - positionAt(previous, now, timeline.media.duration)
      if (Math.abs(change) > RUTUBE_RECOVERY_DRIFT) this.rutubeCorrection = null
    }
    this.timeline = timeline
    this.confirmedDuration = timeline.media.duration
    if (timeline.mediaVersion !== this.mediaVersion) {
      const autoplay = !document.hidden && this.mediaVersion >= 0 && timeline.media.provider === 'rutube' && newest.playing && newest.advancing === false
      this.media = timeline.media
      this.mediaVersion = timeline.mediaVersion
      this.reportedDuration = false
      this.lastReadySent = null
      this.openPlayer({ autoplay })
    } else if (timeline.media.title !== this.media.title) {
      this.media.title = timeline.media.title
      const frame = this.stage.querySelector('iframe')
      if (frame) frame.title = this.media.title
    }
    this.reconcile()
  }

  private connectionLost(state: Connection) {
    this.timeline = null
    this.members = null
    this.holdLocalPlayback()
    if (state === 'closed' || state === 'removed') {
      this.playerEpoch += 1
      this.player?.destroy()
      this.player = null
      this.stage.replaceChildren()
      this.onChat({ type: 'chat-snapshot', chat: { epoch: -1, messages: [] } })
    }
    this.emitView()
  }

  private holdLocalPlayback() {
    window.clearTimeout(this.scheduleTimer)
    this.nativeRequest = null
    this.driftStartedAt = null
    this.resumeSeekRevision = null
    this.expectPlayerEvents()
    this.player?.pause()
    this.player?.setRate?.(1)
    this.finishPreparation()
    this.emitView()
  }

  private openPlayer({ recoveringPlayback = false, autoplay = false } = {}) {
    this.soundState = 'pending'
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
    const preparingRutube = !document.hidden && this.media.provider === 'rutube' && Boolean(this.timeline?.start)
    const now = this.connection.serverTime()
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

  private deferPause(position: number | undefined, revision: number) {
    // Some players emit pause just before visibilitychange. Do not relay a local suspension to the room.
    const request = { revision, until: performance.now() + 1200, pausePending: true }
    this.nativeRequest = request
    window.setTimeout(() => {
      if (this.nativeRequest !== request) return
      request.pausePending = false
      const latest = this.timeline?.pending.at(-1) ?? this.timeline?.active
      // A seek immediately before the pause can be acknowledged while we wait for visibilitychange.
      if (latest?.action === 'seek') request.revision = latest.revision
      if (document.hidden || this.timeline?.start || !latest?.playing || latest.revision !== request.revision
        || this.player?.read().mode === 'playing' || !this.control('pause', position, request.revision)) {
        this.nativeRequest = null
        this.reconcile()
      }
    }, PAUSE_VISIBILITY_GRACE_MS)
  }

  private handlePlayerEvent(event?: PlayerEvent, nativeControl = false) {
    if (event === 'resync') {
      this.reconcile(true)
      return
    }
    const now = performance.now()
    const state = this.timeline?.pending.at(-1) ?? this.timeline?.active
    const afterAutoplayBlock = event === 'activated'
    if (this.connection.state === 'connected' && !document.hidden && state && !this.timeline?.start && this.player && event && event !== 'update'
      && (afterAutoplayBlock || nativeControl || now > this.ignorePlayerEventsUntil)) {
      const reading = this.player.read()
      const duration = this.confirmedDuration ?? reading.duration
      const position = positionAt(state, this.connection.serverTime(), duration)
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
        // A seek during the grace period changes the pause position without resuming the room.
        if (this.role === this.controller && (actualPause || (actualSeek && this.nativeRequest?.pausePending))) {
          this.deferPause(observedPosition, state.revision)
        } else if (this.control(action, observedPosition, state.revision)) {
          this.nativeRequest = { revision: state.revision, until: now + 1200 }
          // Keep the first frame in place while the server prepares a shared file start.
          if (actualPlay && nativeControl && this.media.fileSize
            && this.members?.members.some((peer) => peer.role !== this.role && peer.ready && !peer.hidden)) {
            this.player.pause()
          }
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
        this.connection.send({ type: 'prepared', mediaVersion: this.mediaVersion, startId: start.id })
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
      this.connection.send({ type: 'prepared', mediaVersion: this.mediaVersion, startId: start.id })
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

  private restoreSound() {
    this.soundState = 'pending'
    this.player?.setMuted(this.media.provider === 'demo' || this.muted)
  }

  private finishPreparation() {
    if (!this.preparation) return
    this.preparation = null
    this.appliedRevision = -1
    this.lastPlayAttempt = -Infinity
    this.restoreSound()
  }

  private seekPlayer(player: Player, position: number, playing: boolean, now: number) {
    this.expectPlayerEvents()
    this.driftStartedAt = null
    this.lastSeekAt = now
    player.setRate?.(1)
    player.seek(position, playing)
  }

  private finishResumeSeek(player: Player, reading: Reading, position: number, now: number) {
    // Fetching a distant keyframe may itself take longer than the buffer wait.
    if (reading.mode === 'buffering') return false
    this.resumeBufferWaitSince ??= now
    const drift = position - reading.position
    const canSeekWithinBuffer = (reading.bufferedAhead ?? 0) >= drift + SEEK_BUFFER_MARGIN
    const needsMoreData = !reading.ready || (drift >= CATCH_UP_DRIFT && !canSeekWithinBuffer)
    if (needsMoreData && now - this.resumeBufferWaitSince < RESUME_BUFFER_WAIT_MS) return false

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
    if (!this.timeline || this.connection.state !== 'connected' || document.hidden) {
      this.emitView()
      return
    }

    const now = this.connection.serverTime()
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
    const controllerHidden = this.members?.members.some((member) => member.role === this.controller && member.hidden)
    if (reading?.duration && (this.role === 'host' || this.role === this.controller || controllerHidden) && this.confirmedDuration === null
      && !this.reportedDuration && reading.duration <= MAX_DURATION) {
      this.reportedDuration = true
      this.connection.send({ type: 'duration', mediaVersion: this.mediaVersion, duration: reading.duration, controlVersion: this.controlVersion })
    }
    const duration = this.confirmedDuration ?? reading?.duration
    if (player && reading && this.timeline.rutubeFirstPlay && this.role !== this.controller) {
      this.warmRutube(player, reading, positionAt(state, now, duration ?? null), performance.now())
      this.emitView()
      return
    }
    if (this.rutubeWarmup) {
      this.rutubeWarmup = null
      this.restoreSound()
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
        // A visible participant can confirm a natural end while the controller's local player is suspended.
        const witness = controllerHidden && latest.playing && sameRevision && remaining <= 0.7
        if (canReport && (this.role === this.controller || witness) && latest.revision !== this.endedRevision
          && this.connection.send({ type: 'ended', mediaVersion: this.mediaVersion, observedRevision: latest.revision,
            controlVersion: this.controlVersion, position: rutube && this.role === this.controller ? reading.reportedPosition ?? reading.position : undefined })) {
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
    // The native player reports the user's target on seeked. A late pause must not replace it in the meantime.
    if (reading?.userSeeking && this.role === this.controller) {
      this.emitView()
      return
    }
    if (player && reading && (reading.ready || reading.seekable) && !reading.error && reading.mode !== 'ad' && !this.nativeRequest) {
      const observedAt = performance.now()
      const duration = reading.duration ?? this.confirmedDuration
      const position = positionAt(state, now, duration)
      const playing = state.playing && (duration === null || position < duration)
      const nativeVideo = Boolean(player.setRate)
      const rutube = reading.seekPending !== undefined
      const seekGap = Math.abs(position - reading.position)
      // Let the player emit its completion event if the room clock reached the end first.
      const finishingPlayback = reading.mode === 'playing' || (nativeVideo && reading.mode === 'buffering')
      if ((rutube || nativeVideo) && !playing && state.playing && finishingPlayback && seekGap <= 1) {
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
        // The YouTube controller has already sought locally. Repeating the same seek
        // on acknowledgement can discard the buffer just fetched for that position.
        const ownYoutubeSeek = this.media.provider === 'youtube' && this.role === this.controller
          && state.action === 'seek' && !force && this.appliedRevision >= 0
          && Math.abs(reading.position - state.position) <= 0.65
        const needsSeek = !ownYoutubeSeek && seekGap > seekTolerance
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
          if (resumeBeforePlaying) {
            this.resumeSeekRevision = state.revision
            this.resumeBufferWaitSince = null
          }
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
      const retryMuted = reading.needsActivation && !this.muted && this.media.provider !== 'demo'
        && this.soundState !== 'retrying' && this.soundState !== 'blocked'
      if (playing && playAllowed && (!reading.needsActivation || retryMuted) && reading.mode !== 'playing'
        && canStart && observedAt - this.lastPlayAttempt > 650) {
        if (retryMuted) {
          this.soundState = 'retrying'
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
    const peers = this.members?.mediaVersion === this.mediaVersion
      ? this.members.members.filter((peer) => peer.role !== this.role && peer.online && !peer.hidden) : []
    const initialRutube = Boolean(this.timeline?.rutubeFirstPlay && !this.timeline.start)
    const waitingForRutube = initialRutube && this.role === this.controller && this.skippedWarmupVersion !== this.mediaVersion
      && peers.length > 0 && peers.every((peer) => !peer.rutubePrimed)
    const warmingRutube = initialRutube && this.role !== this.controller && !this.rutubeWarmup?.primed
    const preparing = Boolean(this.timeline?.start) || waitingForRutube || warmingRutube
    const trackSound = !preparing && !this.rutubeWarmup && this.media.provider !== 'demo'
      && reading?.ready && !reading.error && reading.mode !== 'ad'
    if (trackSound && reading.muted !== undefined) {
      // SDKs can report the previous volume until a mute/unmute command takes effect.
      if (reading.needsActivation && reading.muted && !this.muted && reading.mode === 'playing') {
        this.soundState = 'blocked'
      } else if (this.soundState === 'retrying') {
        if (reading.muted) this.soundState = 'blocked'
      } else if (this.soundState === 'synced' && !reading.needsActivation) {
        this.muted = reading.muted
      } else if (reading.muted === this.muted) {
        this.soundState = 'synced'
      }
    }
    const playing = Boolean(this.timeline?.start || (latest?.playing && (duration === null
      || positionAt(latest, Math.max(latest.effectiveAt, this.connection.serverTime()), duration) < duration)))
    const ready = Boolean(reading?.ready && !reading.error)
    const now = performance.now()
    const stalledWarmup = warmingRutube && this.rutubeWarmup && ready && !reading?.contentReady && reading?.mode !== 'ad'
      && this.rutubeWarmupRetryVersion === this.mediaVersion && now - this.rutubeWarmup.openedAt >= RUTUBE_WARMUP_LOAD_MS
    const error = reading?.error ?? (stalledWarmup ? 'RUTUBE пока не загрузил видео. Попробуйте повторить загрузку.' : null)
    const rutube = this.media.provider === 'rutube'
    const rutubeStarting = rutube && playing && reading?.mode === 'paused' && !reading.needsActivation
    const rawBuffering = this.resumeSeekRevision !== null || reading?.mode === 'buffering' || rutubeStarting
    this.rutubeLoadingSince = rutube && rawBuffering ? this.rutubeLoadingSince ?? now : null
    const buffering = rawBuffering && (!rutube || now - (this.rutubeLoadingSince ?? now) >= RUTUBE_LOADING_DELAY_MS)
    const advertising = reading?.mode === 'ad'
    const consentNeeded = this.media.provider === 'youtube' && !this.youtubeConsent
    const available = ready && !document.hidden && !reading?.needsActivation && !advertising && !buffering && !warmingRutube
    let issue: PlaybackIssue | null = error ? 'error' : null
    if (!issue && !document.hidden && !reading?.needsActivation && !consentNeeded) {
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
    if (this.connection.state === 'connected' && !document.hidden && (this.lastReadySent !== readiness || newPosition || sampleChanged || sampleDue)
      && this.connection.send({ type: 'ready', ready: available, issue, position, playback, rutubePrimed,
        mediaVersion: this.mediaVersion, rtt: this.connection.roundTripTime() })) {
      this.lastReadySent = readiness
      this.lastPositionSent = position
      this.lastPositionSentAt = now
      this.lastRutubeSample = playback
    }
    this.onView({
      connection: this.connection.state,
      media: this.media,
      position: reading?.position ?? latest?.position ?? 0,
      playing,
      actualPlaying: reading?.mode === 'playing',
      ended: reading?.mode === 'ended',
      controller: this.controller,
      waitingFor: this.timeline?.waitingFor ?? null,
      waitingToStart: this.timeline?.start?.waiting ?? null,
      canContinue: this.canContinue(),
      ready,
      buffering,
      preparing,
      waitingForRutube,
      startError: this.timeline?.startError ?? null,
      advertising,
      needsActivation: this.connection.state === 'connected' && (playing || warmingRutube) && Boolean(reading?.needsActivation && reading.mode !== 'playing'),
      offerSound: Boolean(trackSound && this.connection.state === 'connected' && !this.muted
        && reading?.muted && reading.mode === 'playing'),
      consentNeeded,
      error,
    })
  }
}
