import { PLAYBACK_END_WINDOW_SECONDS, type MediaSource } from '../shared/playback.js'

export type PlayerEvent = 'update' | 'play' | 'pause' | 'seek' | 'ended' | 'activated' | 'resync'
type Report = (event?: PlayerEvent, nativeControl?: boolean) => void
type PlaybackMode = 'loading' | 'paused' | 'playing' | 'buffering' | 'ended' | 'ad'
type BufferedRange = { start: number; end: number }

export type Reading = {
  ready: boolean
  seekable: boolean
  position: number
  reportedPosition?: number | null
  duration: number | null
  mode: PlaybackMode
  error: string | null
  needsActivation: boolean
  muted?: boolean
  playPending?: boolean
  contentStarted?: boolean
  contentReady?: boolean
  pauseFailed?: boolean
  seekPending?: boolean
  seekUnconfirmed?: boolean
  seekReverted?: boolean
  bufferedAhead?: number
  bufferedRanges?: BufferedRange[]
  rate?: number
}

export type Player = {
  read: () => Reading
  play: () => void
  pause: () => void
  seek: (position: number, playing: boolean) => void
  setMuted: (muted: boolean) => void
  setRate?: (rate: number) => void
  replaceVideo?: (media: MediaSource, report: Report) => Player | null
  destroy: () => void
}

type Youtube = {
  playVideo: () => void
  pauseVideo: () => void
  seekTo: (time: number, allowSeekAhead: boolean) => void
  cueVideoById: (options: { videoId: string; startSeconds: number }) => void
  getPlayerState: () => number
  getCurrentTime: () => number
  getDuration: () => number
  getVideoUrl: () => string
  isMuted: () => boolean
  mute: () => void
  unMute: () => void
  destroy: () => void
}

type YoutubeEvents = {
  onReady: (event: { target: Youtube }) => void
  onStateChange: (event: { data: number }) => void
  onError: (event: { data: number }) => void
  onAutoplayBlocked: () => void
}

type Vk = {
  play: () => void
  pause: () => void
  seek: (time: number) => void
  getCurrentTime: () => number
  getDuration: () => number
  getState: () => string
  isMuted: () => boolean
  mute: () => void
  unmute: () => void
  destroy: () => void
  on: (name: string, handler: () => void) => void
}

declare global {
  interface Window {
    YT?: { Player?: new (iframe: HTMLIFrameElement, options: { events: YoutubeEvents }) => Youtube }
    VK?: { VideoPlayer?: (iframe: HTMLIFrameElement) => Vk }
    onYouTubeIframeAPIReady?: () => void
  }
}

function validDuration(value: number) {
  return Number.isFinite(value) && value > 0 ? value : null
}

const scriptDownloads = new Map<string, Promise<void>>()

function loadSdk(src: string, isReady: () => boolean, youtube = false) {
  if (isReady()) return Promise.resolve()
  const existing = scriptDownloads.get(src)
  if (existing) return existing

  const loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    const timeout = window.setTimeout(fail, 12_000)
    function finish() {
      if (!isReady()) return
      window.clearTimeout(timeout)
      if (youtube) window.onYouTubeIframeAPIReady = undefined
      resolve()
    }
    function fail() {
      window.clearTimeout(timeout)
      if (youtube) window.onYouTubeIframeAPIReady = undefined
      script.remove()
      reject(new Error('Не удалось загрузить API плеера.'))
    }
    if (youtube) window.onYouTubeIframeAPIReady = finish
    script.addEventListener('load', finish)
    script.addEventListener('error', fail, { once: true })
    document.head.append(script)
  }).catch((error) => {
    scriptDownloads.delete(src)
    throw error
  })
  scriptDownloads.set(src, loading)
  return loading
}

function nativePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  const video = document.createElement('video')
  video.id = 'room-video'
  video.controls = true
  video.preload = 'auto'
  video.playsInline = true
  video.defaultMuted = muted
  video.muted = muted
  video.disablePictureInPicture = true
  const demo = media.provider === 'demo'
  const useMp4 = demo && !video.canPlayType('video/webm; codecs="vp9"') && Boolean(video.canPlayType('video/mp4; codecs="avc1.42C01F"'))
  let fallback = demo ? (useMp4 ? media.url : '/demo.mp4') : null
  if (demo) video.poster = '/demo-poster.webp'
  const listeners = new AbortController()
  let activation = false
  let playing: Promise<void> | null = null
  let requestedPlay = false
  let requestedPause = false
  let requestedSeek: number | null = null
  let failed = false
  video.addEventListener('loadedmetadata', () => {
    const { videoWidth, videoHeight } = video
    const portrait = videoHeight > videoWidth
    video.toggleAttribute('data-portrait', portrait)
    if (!portrait && videoWidth && videoHeight) stage.style.setProperty('--video-aspect-ratio', `${videoWidth} / ${videoHeight}`)
    else stage.style.removeProperty('--video-aspect-ratio')
    report()
  }, { signal: listeners.signal })
  for (const event of ['durationchange', 'canplay', 'waiting', 'seeking', 'playing', 'ended', 'volumechange']) {
    video.addEventListener(event, () => report(), { signal: listeners.signal })
  }
  video.addEventListener('play', () => {
    const event = activation ? 'activated' : 'play'
    const native = !requestedPlay
    requestedPlay = false
    activation = false
    report(native ? event : 'update', native)
  }, { signal: listeners.signal })
  video.addEventListener('pause', () => {
    const native = !requestedPause && !video.ended
    requestedPause = false
    report(native ? 'pause' : 'update', native)
  }, { signal: listeners.signal })
  video.addEventListener('seeked', () => {
    const native = requestedSeek === null || Math.abs(video.currentTime - requestedSeek) > 0.1
    requestedSeek = null
    report(native ? 'seek' : 'update', native)
  }, { signal: listeners.signal })
  video.addEventListener('error', () => {
    if (fallback) {
      video.src = fallback
      fallback = null
      failed = false
    }
    report()
  }, { signal: listeners.signal })
  video.src = useMp4 ? '/demo.mp4' : media.url
  stage.replaceChildren(video)

  return {
    read() {
      const duration = validDuration(video.duration)
      const seekable = video.readyState >= HTMLMediaElement.HAVE_METADATA && duration !== null
      const ready = video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && duration !== null
      const position = video.currentTime
      const buffered = video.buffered
      let bufferedAhead = 0
      for (let index = 0; index < buffered.length; index += 1) {
        if (buffered.start(index) <= position + 0.04 && buffered.end(index) >= position) {
          bufferedAhead = buffered.end(index) - position
          break
        }
      }
      if (video.readyState === HTMLMediaElement.HAVE_ENOUGH_DATA) bufferedAhead = Math.max(bufferedAhead, 0.8)
      const error = video.error || failed
        ? 'Файл недоступен или его кодек не поддерживается этим браузером.' : null
      const mode = video.ended ? 'ended' : video.seeking || (!video.paused && !ready) ? 'buffering'
        : !ready ? 'loading' : video.paused ? 'paused' : 'playing'
      return { ready, seekable, position, duration, mode, error, needsActivation: activation, muted: video.muted,
        bufferedAhead, rate: video.playbackRate }
    },
    play() {
      if (!video.paused || playing) return
      activation = false
      requestedPlay = true
      playing = video.play().catch((error: DOMException) => {
        requestedPlay = false
        if (error.name === 'NotAllowedError') activation = true
        else if (error.name !== 'AbortError') failed = true
      }).finally(() => {
        playing = null
        if (!listeners.signal.aborted) report()
      })
    },
    pause() {
      if (video.paused) return
      requestedPause = true
      video.pause()
    },
    seek(position) {
      if (video.currentTime === position) return
      requestedSeek = position
      video.currentTime = position
    },
    setMuted: (value) => { video.muted = value },
    setRate: (rate) => {
      if (Math.abs(video.playbackRate - rate) > 0.008 || (rate === 1 && video.playbackRate !== 1)) video.playbackRate = rate
    },
    destroy() {
      listeners.abort()
      stage.style.removeProperty('--video-aspect-ratio')
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.remove()
    },
  }
}

function iframeFor(media: MediaSource, url: URL) {
  const iframe = document.createElement('iframe')
  iframe.title = media.title
  iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture'
  iframe.allowFullscreen = true
  iframe.referrerPolicy = 'strict-origin-when-cross-origin'
  iframe.src = url.href
  return iframe
}

type TransportAction = 'play' | 'pause' | 'seek'

function iframeActions(report: Report) {
  const awaiting: Partial<Record<TransportAction, number>> = {}
  return {
    expect(action: TransportAction) { awaiting[action] = performance.now() + 1500 },
    clear(action: TransportAction) { delete awaiting[action] },
    received(action: TransportAction, event: PlayerEvent = action) {
      const echo = (awaiting[action] ?? 0) > performance.now()
      delete awaiting[action]
      report(echo ? 'update' : event, !echo)
    },
  }
}

function youtubeError(code: number) {
  if (code === 100) return 'Ролик YouTube удалён или закрыт.'
  if (code === 101 || code === 150) return 'Владелец ролика запретил воспроизведение на других сайтах.'
  if (code === 153) return 'YouTube не принял адрес сайта. Откройте комнату напрямую в браузере.'
  return 'YouTube не смог воспроизвести этот ролик.'
}

function youtubePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  let api: Youtube | null = null
  let iframe: HTMLIFrameElement | null = null
  let ready = false
  let destroyed = false
  let error: string | null = null
  let activation = false
  let cue: number | null = null
  let desiredMute = muted
  let lastPosition: { time: number; at: number } | null = null
  let requestedSeek: { position: number; until: number } | null = null
  const videoId = media.id!
  const actions = iframeActions(report)

  // YouTube exposes the playhead through its API, with no seek event for the built-in timeline.
  const monitorPosition = window.setInterval(() => {
    if (!ready || !api || error || cue !== null || api.getPlayerState() === -1) return
    const time = api.getCurrentTime()
    if (!Number.isFinite(time)) return
    const now = performance.now()
    const previous = lastPosition
    lastPosition = { time, at: now }
    if (requestedSeek) {
      if (Math.abs(time - requestedSeek.position) <= 0.65 || now >= requestedSeek.until) requestedSeek = null
      return
    }
    if (previous && (time < previous.time - 0.65 || time - previous.time > Math.max(0.65, (now - previous.at) / 500 + 0.35))) {
      report('seek', true)
    }
  }, 200)

  function fail(detail: string) {
    if (destroyed) return
    window.clearTimeout(timeout)
    error = detail
    report()
  }
  const timeout = window.setTimeout(() => fail('Плеер YouTube не ответил. Проверьте доступ к YouTube и повторите загрузку.'), 18_000)
  void loadSdk('https://www.youtube.com/iframe_api', () => Boolean(window.YT?.Player), true).then(() => {
    if (destroyed) return
    const url = new URL(`/embed/${videoId}`, 'https://www.youtube.com')
    url.search = new URLSearchParams({ enablejsapi: '1', origin: location.origin, playsinline: '1', autoplay: '0' }).toString()
    iframe = iframeFor(media, url)
    stage.replaceChildren(iframe)
    api = new window.YT!.Player!(iframe, { events: {
      onReady(event) {
        if (destroyed) return
        window.clearTimeout(timeout)
        error = null
        ready = true
        if (desiredMute) event.target.mute()
        report()
      },
      onStateChange(event) {
        if (destroyed) return
        if (event.data === 1) {
          const current = api?.getVideoUrl()
          if (current) {
            const activeId = new URL(current).searchParams.get('v')
            if (activeId && activeId !== videoId) {
              fail('В плеере YouTube открыт другой ролик. Вернитесь к видео комнаты.')
              return
            }
          }
          const startedAfterBlock = activation
          activation = false
          cue = null
          actions.received('play', startedAfterBlock ? 'activated' : 'play')
        } else if (event.data === 2) {
          cue = null
          actions.received('pause')
        } else if (event.data === 0) report('ended')
        else report()
      },
      onError: (event) => fail(youtubeError(event.data)),
      onAutoplayBlocked() {
        if (destroyed) return
        activation = true
        actions.clear('play')
        report()
      },
    } })
  }).catch(() => fail('Не удалось загрузить API плеера YouTube.'))

  return {
    read() {
      const code = ready ? api?.getPlayerState() : undefined
      const mode = !ready ? 'loading' : code === 1 ? 'playing' : code === 3 ? 'buffering' : code === 0 ? 'ended' : 'paused'
      const duration = (ready && api ? validDuration(api.getDuration()) : null) ?? media.duration
      const position = cue ?? (ready ? api?.getCurrentTime() ?? 0 : 0)
      return { ready, seekable: ready && duration !== null, position, duration, mode, error, needsActivation: activation,
        muted: ready ? api?.isMuted() : undefined }
    },
    play() {
      activation = false
      actions.expect('play')
      api?.playVideo()
    },
    pause() {
      actions.expect('pause')
      api?.pauseVideo()
    },
    seek(position, playing) {
      if (!api) return
      requestedSeek = { position, until: performance.now() + 1800 }
      const state = api.getPlayerState()
      if (!playing && (state === -1 || state === 0 || state === 5)) {
        cue = position
        api.cueVideoById({ videoId, startSeconds: position })
      } else {
        cue = null
        if (!playing && state !== 2) {
          actions.expect('pause')
          api.pauseVideo()
        }
        api.seekTo(position, true)
      }
    },
    setMuted(value) {
      desiredMute = value
      if (ready) {
        if (value) api?.mute()
        else api?.unMute()
      }
    },
    destroy() {
      destroyed = true
      window.clearTimeout(timeout)
      window.clearInterval(monitorPosition)
      api?.destroy()
      iframe?.remove()
    },
  }
}

function vkPlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  let api: Vk | null = null
  let iframe: HTMLIFrameElement | null = null
  let ready = false
  let destroyed = false
  let error: string | null = null
  let activation = false
  let showingAd = false
  let desiredMute = muted
  const actions = iframeActions(report)

  function fail(detail: string) {
    if (destroyed) return
    window.clearTimeout(timeout)
    error = detail
    report()
  }
  const timeout = window.setTimeout(() => fail('VK Видео не открыло ролик во встроенном плеере. Попробуйте адрес из кода для встраивания или другой ролик.'), 18_000)
  void loadSdk('https://vkvideo.ru/js/api/videoplayer.js', () => Boolean(window.VK?.VideoPlayer)).then(() => {
    if (destroyed) return
    const frame = iframeFor(media, new URL(media.embedUrl!))
    iframe = frame
    frame.addEventListener('load', () => {
      if (destroyed) return
      try {
        const player = window.VK!.VideoPlayer!(frame)
        api = player
        player.on('inited', () => {
          window.clearTimeout(timeout)
          error = null
          ready = true
          if (desiredMute) player.mute()
          report()
        })
        player.on('timeupdate', () => report())
        player.on('volumechange', () => report())
        for (const name of ['started', 'resumed']) {
          player.on(name, () => {
            const startedAfterBlock = activation
            activation = false
            actions.received('play', startedAfterBlock ? 'activated' : 'play')
          })
        }
        player.on('paused', () => actions.received('pause'))
        player.on('seeked', () => actions.received('seek'))
        player.on('ended', () => report('ended'))
        player.on('error', () => fail('VK Видео не смогло открыть ролик во встроенном плеере.'))
        player.on('recommendationClicked', () => fail('В плеере открылась рекомендация. Вернитесь к ролику комнаты.'))
        player.on('autoplaySoundProhibited', () => { activation = true; actions.clear('play'); report() })
        player.on('adStarted', () => { showingAd = true; report() })
        player.on('adCompleted', () => { showingAd = false; report() })
      } catch {
        fail('Не удалось подключить управление плеером VK Видео.')
      }
    }, { once: true })
    stage.replaceChildren(frame)
  }).catch(() => fail('Не удалось загрузить API плеера VK Видео.'))

  return {
    read() {
      const state = api?.getState()
      const mode = !ready ? 'loading' : showingAd ? 'ad' : state === 'playing' ? 'playing' : state === 'ended' ? 'ended' : 'paused'
      const duration = api ? validDuration(api.getDuration()) : null
      return { ready, seekable: ready && duration !== null, position: api?.getCurrentTime() ?? 0, duration, mode, error,
        needsActivation: activation, muted: ready ? api?.isMuted() : undefined }
    },
    play() {
      activation = false
      actions.expect('play')
      api?.play()
    },
    pause() {
      actions.expect('pause')
      api?.pause()
    },
    seek(position) {
      actions.expect('seek')
      api?.seek(position)
    },
    setMuted(value) {
      desiredMute = value
      if (ready) {
        if (value) api?.mute()
        else api?.unmute()
      }
    },
    destroy() {
      destroyed = true
      window.clearTimeout(timeout)
      api?.destroy()
      iframe?.remove()
    },
  }
}

type RutubeFrame = { iframe: HTMLIFrameElement; previousId?: string }

function rutubePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report, startPosition: number | undefined,
  autoplay: boolean, reuse?: RutubeFrame): Player {
  const url = new URL(media.embedUrl!)
  url.searchParams.set('autoplay', String(autoplay))
  if (autoplay) url.searchParams.set('autostartmute', String(muted))
  if (startPosition !== undefined) {
    if (startPosition >= 1) url.searchParams.set('t', String(Math.floor(startPosition)))
    else url.searchParams.delete('t')
  }
  let frame = reuse?.iframe ?? iframeFor(media, url)
  let switchingVideo = Boolean(reuse)
  let switchTimeout = 0
  const listeners = new AbortController()
  let ready = false
  let error: string | null = null
  let loadWarning: string | null = null
  let duration = media.duration
  let position = 0
  let positionAt = 0
  let reportedPosition: number | null = null
  let reportedAt = 0
  let lastAdvanceAt = 0
  let contentReady = false
  let contentStarted = false
  let playback: 'paused' | 'playing' | 'ended' = 'paused'
  let buffering = false
  let bufferingAt = 0
  let bufferedRanges: BufferedRange[] | undefined
  let advert: 'pending' | 'playing' | 'finished' | null = null
  let advertContentTime: { time: number; receivedAt: number } | null = null
  let advertTimeout = 0
  let pauseDuringAnnouncement = false
  let desiredMute = muted
  let playRequestedAt: number | null = null
  let pauseRequest: { startedAt: number | null; sentAt: number; confirmed: boolean } | null = null
  type SeekRequest = {
    target: number
    from: number | null
    sentAt: number
    finished: boolean
    wasPlaying: boolean
    subsequentSeek: boolean
    matchedAt: number | null
    revertedAt: number | null
  }
  let seekRequest: SeekRequest | null = null
  let seekConfirmationTimer = 0

  function send(type: string, data: object = {}) {
    frame.contentWindow?.postMessage(JSON.stringify({ type, data }), url.origin)
  }

  function modeAt(now: number): PlaybackMode {
    if (!ready) return 'loading'
    if (advert) return 'ad'
    if (buffering) return now - bufferingAt < 4000 ? 'buffering' : 'paused'
    return playback === 'playing' && now - lastAdvanceAt >= 2200 ? 'paused' : playback
  }

  function currentPosition() {
    const now = performance.now()
    if (modeAt(now) !== 'playing') return position
    const advance = Math.max(0, Math.min(0.4, (now - positionAt) / 1000))
    return Math.min(position + advance, duration ?? Infinity)
  }

  function needsActivation() {
    const now = performance.now()
    return playRequestedAt !== null && modeAt(now) === 'paused' && now - playRequestedAt >= 4000
  }

  function clearSeek() {
    window.clearTimeout(seekConfirmationTimer)
    seekConfirmationTimer = 0
    seekRequest = null
  }

  function nearSeekTarget(request: SeekRequest, time: number, now: number) {
    const elapsed = request.matchedAt === null ? 0 : (now - request.matchedAt) / 1000
    return time >= request.target - 0.65 && time <= request.target + elapsed + 0.65
  }

  function backAtPreviousPosition(request: SeekRequest, time: number, now: number) {
    const elapsed = (now - request.sentAt) / 1000
    return request.from !== null && Math.abs(request.from - request.target) > 4
      && time >= request.from - 0.8 && time <= request.from + elapsed + 0.8
  }

  function followSeek(advancing = false) {
    const request = seekRequest
    if (!request || reportedPosition === null) return
    const now = performance.now()
    if (nearSeekTarget(request, reportedPosition, now)) {
      const matched = request.matchedAt !== null
      if (!matched) {
        if (!request.finished && !advancing) return
        request.matchedAt = now
        request.revertedAt = null
      }
      if (seekConfirmationTimer || (request.wasPlaying && playback === 'playing' && !(matched && advancing))) return
      // The iframe can report the target before the playback clock has moved there.
      seekConfirmationTimer = window.setTimeout(() => {
        clearSeek()
        report()
      }, 550)
    } else if (request.matchedAt !== null) {
      window.clearTimeout(seekConfirmationTimer)
      seekConfirmationTimer = 0
      request.matchedAt = null
      request.finished = false
      if (backAtPreviousPosition(request, reportedPosition, now)) request.revertedAt = now
    }
  }

  function applyingSeek(now: number) {
    return seekRequest !== null && now - seekRequest.sentAt < (buffering ? 12_000 : 4000)
  }

  function awaitingPause(now: number) {
    return pauseRequest !== null && !pauseRequest.confirmed && now - pauseRequest.sentAt <= 1200
  }

  function contentWasSeeked(time: number, receivedAt: number) {
    if (!contentReady || reportedPosition === null) return false
    if (seekRequest && applyingSeek(receivedAt) && ((!seekRequest.subsequentSeek && seekRequest.matchedAt === null)
      || nearSeekTarget(seekRequest, time, receivedAt) || backAtPreviousPosition(seekRequest, time, receivedAt))) return false
    const advance = time - reportedPosition
    const elapsed = (receivedAt - reportedAt) / 1000
    const forwardLimit = playback === 'playing' ? Math.max(0.65, elapsed * 2 + 0.35) : 0.65
    return advance < -0.65 || advance > forwardLimit
  }

  function startAdvert(state: 'pending' | 'playing') {
    if (state === 'pending' && advert) return
    position = currentPosition()
    advert = state
    advertContentTime = null
    pauseDuringAnnouncement = false
    if (state === 'pending') scheduleAdvertRecovery()
    else window.clearTimeout(advertTimeout)
  }

  function endAdvert() {
    if (!advert || advert === 'finished') return
    advert = 'finished'
    pauseDuringAnnouncement = false
    scheduleAdvertRecovery()
  }

  function scheduleAdvertRecovery() {
    window.clearTimeout(advertTimeout)
    // An unconfirmed announcement or a completed ad can be followed by a silent paused frame.
    advertTimeout = window.setTimeout(() => {
      const deferredPause = pauseDuringAnnouncement
      const event = finishAdvert()
      if (event === 'seek') report('seek', true)
      if (deferredPause) changeState('pause')
      else if (event === 'resume') report('resync')
    }, 1200)
  }

  function finishAdvert() {
    if (!advert) return null
    window.clearTimeout(advertTimeout)
    let event: 'resume' | 'seek' = 'resume'
    if (advertContentTime) {
      // The advert announcement can be followed by the new content position and no actual ad.
      if (advert === 'pending' && contentWasSeeked(advertContentTime.time, advertContentTime.receivedAt)) {
        clearSeek()
        event = 'seek'
      }
      reportedPosition = position = advertContentTime.time
      reportedAt = advertContentTime.receivedAt
      followSeek()
    }
    advert = null
    advertContentTime = null
    pauseDuringAnnouncement = false
    positionAt = performance.now()
    return event
  }

  function fail(detail: string) {
    window.clearTimeout(timeout)
    window.clearTimeout(advertTimeout)
    error = detail
    report()
  }

  function markReady() {
    window.clearTimeout(timeout)
    loadWarning = null
    ready = true
    send(desiredMute ? 'player:mute' : 'player:unMute')
  }

  function finishPlayback() {
    if (!contentStarted || playback === 'ended') return
    if (advert === 'playing' && (duration === null || reportedPosition === null
      || duration - reportedPosition > PLAYBACK_END_WINDOW_SECONDS)) return
    finishAdvert()
    clearSeek()
    position = duration ?? position
    playback = 'ended'
    buffering = false
    playRequestedAt = null
    report('ended')
  }

  function changeState(state: unknown, fromProvider = true) {
    switch (state) {
      case 'advert':
        startAdvert('pending')
        break
      case 'playing': {
        const now = performance.now()
        // A user can press Play while a seek from a paused frame is still being acknowledged.
        const seekFromPause = seekRequest?.wasPlaying === false && advert === null
        const nativePlay = fromProvider && playback !== 'playing' && playRequestedAt === null && !awaitingPause(now)
          && (!applyingSeek(now) || seekFromPause)
        const afterAdvert = finishAdvert()
        playRequestedAt = null
        if (nativePlay) pauseRequest = null
        buffering = false
        playback = 'playing'
        contentReady = true
        contentStarted = true
        lastAdvanceAt = now
        positionAt = now
        if (afterAdvert) send(desiredMute ? 'player:mute' : 'player:unMute')
        if (afterAdvert === 'seek') report('seek', true)
        if (nativePlay) report('play', true)
        else if (afterAdvert === 'resume') report('resync')
        else if (!afterAdvert) report()
        return
      }
      case 'pause':
      case 'paused': {
        if (advert === 'playing' || playback === 'ended') return
        if (advert === 'pending' && (!contentStarted || !advertContentTime)) {
          pauseDuringAnnouncement = true
          return
        }
        const afterAdvert = advert === 'finished'
        const advertEvent = finishAdvert()
        const now = performance.now()
        // Only treat a pause as a command acknowledgement if we sent a pause.
        const nativePause = playback === 'playing' && !awaitingPause(now)
        if (nativePause && !seekRequest && duration !== null && reportedPosition !== null && reportedPosition >= duration) {
          finishPlayback()
          return
        }
        if (pauseRequest) pauseRequest.confirmed = true
        position = currentPosition()
        if (playback === 'playing') playRequestedAt = null
        buffering = false
        playback = 'paused'
        lastAdvanceAt = 0
        followSeek()
        if (afterAdvert) report('resync')
        else {
          if (advertEvent === 'seek') report('seek', true)
          if (nativePause) report('pause', true)
          else if (advertEvent !== 'seek') report()
        }
        return
      }
      case 'buffering':
      case 'seeking':
        if (advert === 'playing') return
        if (state === 'seeking' && seekRequest?.finished) seekRequest.subsequentSeek = true
        if (!buffering) bufferingAt = performance.now()
        buffering = true
        if (playback === 'ended') playback = 'paused'
        break
      case 'seeked': {
        if (advert === 'playing') return
        const afterAdvert = advert === 'finished'
        const deferredPause = pauseDuringAnnouncement
        // RUTUBE can announce an ad during a seek, then resume the content without an adEnd event.
        const advertEvent = finishAdvert()
        buffering = false
        positionAt = performance.now()
        if (seekRequest) {
          seekRequest.finished = true
          followSeek()
        }
        if (afterAdvert) report('resync')
        else if (advertEvent === 'seek') report('seek', true)
        if (deferredPause) changeState('pause')
        else if (!afterAdvert && advertEvent !== 'seek') report()
        return
      }
      case 'stopped':
      case 'completed':
      case 'ended':
        finishPlayback()
        return
      default:
        return
    }
    report()
  }

  function onMessage(event: MessageEvent<unknown>) {
    if (event.source !== frame.contentWindow || event.origin !== url.origin || error) return
    let message = event.data
    if (typeof message === 'string') {
      try { message = JSON.parse(message) as unknown } catch { return }
    }
    if (!message || typeof message !== 'object') return
    const { type, data } = message as { type?: string; data?: Record<string, unknown> }
    const identifiesContent = type === 'player:init' || type === 'player:ready' || type === 'player:playOptionsLoaded'
      || ((type === 'player:currentTime' || type === 'player:canPlay') && !advert)
    if (switchingVideo) {
      if (!identifiesContent || data?.videoId !== media.id) return
      switchingVideo = false
      window.clearTimeout(switchTimeout)
      markReady()
    }
    if (identifiesContent && typeof data?.videoId === 'string' && data.videoId !== media.id) {
      if (reuse && !contentStarted && data.videoId === reuse.previousId) return
      fail('В плеере RUTUBE открыт другой ролик. Вернитесь к видео комнаты.')
      return
    }

    switch (type) {
      case 'player:ready':
        markReady()
        break
      case 'player:durationChange':
      case 'player:playOptionsLoaded':
        if (!advert && typeof data?.duration === 'number') duration = validDuration(data.duration) ?? duration
        break
      case 'player:volumeChange':
        if (ready && typeof data?.muted === 'boolean') desiredMute = data.muted
        break
      case 'player:currentTime': {
        const time = data?.time
        if (typeof time !== 'number' || !Number.isFinite(time) || time < 0 || (playback === 'ended' && !seekRequest)) return
        const receivedAt = performance.now()
        if (advert) {
          if (advert === 'playing' || (typeof data?.videoId === 'string' && data.videoId !== media.id)) return
          const previous = advertContentTime
          advertContentTime = { time, receivedAt }
          // A single timestamp can be a paused frame or a seek. Look for an advancing content clock.
          if (!previous || time - previous.time < 0.04 || time - previous.time > (receivedAt - previous.receivedAt) / 1000 + 0.2) return
          changeState('playing', false)
          return
        }
        const elapsed = (receivedAt - reportedAt) / 1000
        const advance = reportedPosition === null ? 0 : time - reportedPosition
        const moving = advance >= 0.04 && advance <= Math.max(0.65, elapsed + 0.2)
        const previouslyMoving = reportedAt > 0 && lastAdvanceAt === reportedAt
        const nativeSeek = contentWasSeeked(time, receivedAt)
        position = reportedPosition = time
        reportedAt = receivedAt
        positionAt = receivedAt
        if (typeof data?.duration === 'number') duration = validDuration(data.duration) ?? duration
        if (playback === 'playing' && !nativeSeek && !seekRequest && duration !== null && time >= duration) {
          finishPlayback()
          return
        }
        if (nativeSeek) clearSeek()
        else followSeek(moving)
        if (moving) {
          // An advancing content clock can contradict a pause acknowledgement.
          if (pauseRequest && previouslyMoving) pauseRequest.confirmed = false
          const resumed = (playRequestedAt !== null && lastAdvanceAt >= playRequestedAt)
            || (playback === 'paused' && previouslyMoving && (pauseRequest !== null || !applyingSeek(receivedAt)))
          lastAdvanceAt = receivedAt
          buffering = false
          // Some embeds stop reporting buffer ranges once playback resumes.
          if (bufferedRanges && !bufferedRanges.some(({ start, end }) => time >= start - 0.4 && time <= end + 0.4)) {
            bufferedRanges = undefined
          }
          if (resumed) {
            // Treat an advancing clock as playback without publishing a new Play command.
            changeState('playing', false)
            return
          }
        }
        if (nativeSeek) {
          report('seek', true)
          return
        }
        break
      }
      case 'player:changeState':
        changeState(data?.state)
        return
      case 'player:buffering':
        if (!advert && Array.isArray(data?.range)) {
          bufferedRanges = data.range.filter((range): range is BufferedRange => Number.isFinite(range?.start)
            && Number.isFinite(range?.end) && range.start >= 0 && range.end > range.start)
        }
        return
      case 'player:canPlay': {
        const first = !contentReady
        if (!ready) markReady()
        contentReady = true
        buffering = false
        // A Play sent before the decoder was ready may have gone unanswered.
        if (first && autoplay && playback === 'paused') playRequestedAt = null
        if (advert === 'finished') {
          finishAdvert()
          report('resync')
          return
        }
        if (first && seekRequest) {
          report('resync')
          return
        }
        break
      }
      case 'player:playComplete':
        changeState('ended')
        return
      case 'player:adStart':
        startAdvert('playing')
        break
      case 'player:adEnd':
        endAdvert()
        break
      case 'player:adError':
        // RUTUBE can try several ad candidates before the initial content starts.
        if (!contentStarted && advert === 'pending') scheduleAdvertRecovery()
        else endAdvert()
        break
      case 'player:rollState':
        if (data?.state === 'play') startAdvert('playing')
        if (data?.state === 'complete') endAdvert()
        break
      case 'player:error':
        fail(data?.type === 'blocked_by_copyright'
          ? 'Правообладатель запретил встраивать этот ролик RUTUBE.'
          : 'RUTUBE не смог открыть ролик во встроенном плеере. Проверьте ссылку или выберите другое видео.')
        return
      default:
        return
    }
    report()
  }

  const timeout = window.setTimeout(() => {
    loadWarning = 'Плеер RUTUBE пока не ответил. Можно подождать или повторить загрузку.'
    report()
  }, 18_000)
  window.addEventListener('message', onMessage, { signal: listeners.signal })
  if (reuse) {
    frame.title = media.title
    send('player:mute')
    send('player:changeVideo', { id: media.id })
    switchTimeout = window.setTimeout(() => {
      // A player that did not confirm the new video falls back to a fresh embed.
      switchingVideo = false
      frame = iframeFor(media, url)
      stage.replaceChildren(frame)
    }, 4000)
  } else stage.replaceChildren(frame)

  function release() {
    window.clearTimeout(timeout)
    window.clearTimeout(switchTimeout)
    window.clearTimeout(advertTimeout)
    clearSeek()
    listeners.abort()
  }

  return {
    read() {
      const now = performance.now()
      const mode = modeAt(now)
      return {
        ready, seekable: ready, position: currentPosition(), reportedPosition, duration, mode,
        error: error ?? loadWarning, needsActivation: needsActivation(), playPending: playRequestedAt !== null,
        contentReady, contentStarted,
        muted: desiredMute,
        pauseFailed: Boolean(pauseRequest?.startedAt != null && !pauseRequest.confirmed && now - pauseRequest.startedAt >= 1200),
        seekPending: Boolean(seekRequest && (seekConfirmationTimer || now - seekRequest.sentAt < 1600)),
        seekUnconfirmed: seekRequest !== null,
        seekReverted: Boolean(seekRequest?.revertedAt != null && now - seekRequest.revertedAt >= 220
          && reportedPosition !== null && backAtPreviousPosition(seekRequest, reportedPosition, now)),
        bufferedRanges,
      }
    },
    play() {
      pauseRequest = null
      playRequestedAt ??= performance.now()
      send('player:play')
    },
    pause() {
      const now = performance.now()
      if (pauseRequest && now - pauseRequest.sentAt < 450) return
      // If the provider already paused itself, a second pause would mask a native resume.
      if (contentReady && playback === 'paused' && !buffering && !advert && playRequestedAt === null
        && (!pauseRequest || pauseRequest.confirmed)) return
      const active = playback === 'playing' || playRequestedAt !== null
      pauseRequest = { startedAt: pauseRequest?.startedAt ?? (active ? now : null), sentAt: now, confirmed: false }
      playRequestedAt = null
      send('player:pause')
    },
    seek(time) {
      playRequestedAt = null
      clearSeek()
      const sentAt = performance.now()
      seekRequest = { target: time, from: reportedPosition, sentAt, finished: false,
        wasPlaying: modeAt(sentAt) === 'playing', subsequentSeek: false, matchedAt: null, revertedAt: null }
      send('player:setCurrentTime', { time })
    },
    setMuted(value) {
      desiredMute = value
      if (ready) send(value ? 'player:mute' : 'player:unMute')
    },
    replaceVideo(next, nextReport) {
      if (!contentStarted || error || !next.embedUrl || next.provider !== 'rutube' || next.id === media.id) return null
      const nextUrl = new URL(next.embedUrl)
      if (nextUrl.origin !== url.origin || url.searchParams.has('p') || nextUrl.searchParams.has('p')) return null
      release()
      return rutubePlayer(stage, next, true, nextReport, 0, true, { iframe: frame, previousId: media.id })
    },
    destroy() {
      release()
      frame.remove()
    },
  }
}

export function mountPlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report, startPosition?: number, autoplay = false): Player {
  if (media.provider === 'youtube') return youtubePlayer(stage, media, muted, report)
  if (media.provider === 'vk') return vkPlayer(stage, media, muted, report)
  if (media.provider === 'rutube') return rutubePlayer(stage, media, muted, report, startPosition, autoplay)
  return nativePlayer(stage, media, muted, report)
}
