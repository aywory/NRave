import type { MediaSource } from '../shared/playback.js'

export type PlayerEvent = 'update' | 'play' | 'pause' | 'seek' | 'ended' | 'activated'
type Report = (event?: PlayerEvent) => void
type PlaybackMode = 'loading' | 'paused' | 'playing' | 'buffering' | 'ended' | 'ad'

export type Reading = {
  ready: boolean
  seekable: boolean
  position: number
  duration: number | null
  mode: PlaybackMode
  error: string | null
  needsActivation: boolean
  bufferedAhead?: number
  rate?: number
}

export type Player = {
  read: () => Reading
  play: () => void
  pause: () => void
  seek: (position: number, playing: boolean) => void
  setMuted: (muted: boolean) => void
  setRate?: (rate: number) => void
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
  let failed = false
  video.addEventListener('loadedmetadata', () => {
    const { videoWidth, videoHeight } = video
    const portrait = videoHeight > videoWidth
    video.toggleAttribute('data-portrait', portrait)
    if (!portrait && videoWidth && videoHeight) stage.style.setProperty('--video-aspect-ratio', `${videoWidth} / ${videoHeight}`)
    else stage.style.removeProperty('--video-aspect-ratio')
    report()
  }, { signal: listeners.signal })
  for (const event of ['durationchange', 'canplay', 'waiting', 'seeking', 'seeked', 'playing', 'pause', 'ended']) {
    video.addEventListener(event, () => report(), { signal: listeners.signal })
  }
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
      return { ready, seekable, position, duration, mode, error, needsActivation: activation, bufferedAhead, rate: video.playbackRate }
    },
    play() {
      if (!video.paused || playing) return
      activation = false
      playing = video.play().catch((error: DOMException) => {
        if (error.name === 'NotAllowedError') activation = true
        else if (error.name !== 'AbortError') failed = true
      }).finally(() => {
        playing = null
        if (!listeners.signal.aborted) report()
      })
    },
    pause: () => video.pause(),
    seek: (position) => { video.currentTime = position },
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
  const videoId = media.id!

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
          report(startedAfterBlock ? 'activated' : 'play')
        } else if (event.data === 2) {
          cue = null
          report('pause')
        } else if (event.data === 0) report('ended')
        else report()
      },
      onError: (event) => fail(youtubeError(event.data)),
      onAutoplayBlocked() {
        if (destroyed) return
        activation = true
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
      return { ready, seekable: ready && duration !== null, position, duration, mode, error, needsActivation: activation }
    },
    play() {
      activation = false
      api?.playVideo()
    },
    pause: () => api?.pauseVideo(),
    seek(position, playing) {
      if (!api) return
      const state = api.getPlayerState()
      if (!playing && (state === -1 || state === 0 || state === 5)) {
        cue = position
        api.cueVideoById({ videoId, startSeconds: position })
      } else {
        cue = null
        if (!playing && state !== 2) api.pauseVideo()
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
        for (const name of ['started', 'resumed']) {
          player.on(name, () => {
            const startedAfterBlock = activation
            activation = false
            report(startedAfterBlock ? 'activated' : 'play')
          })
        }
        player.on('paused', () => report('pause'))
        player.on('seeked', () => report('seek'))
        player.on('ended', () => report('ended'))
        player.on('error', () => fail('VK Видео не смогло открыть ролик во встроенном плеере.'))
        player.on('recommendationClicked', () => fail('В плеере открылась рекомендация. Вернитесь к ролику комнаты.'))
        player.on('autoplaySoundProhibited', () => { activation = true; report() })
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
      return { ready, seekable: ready && duration !== null, position: api?.getCurrentTime() ?? 0, duration, mode, error, needsActivation: activation }
    },
    play() {
      activation = false
      api?.play()
    },
    pause: () => api?.pause(),
    seek: (position) => api?.seek(position),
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

export function mountPlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  if (media.provider === 'youtube') return youtubePlayer(stage, media, muted, report)
  if (media.provider === 'vk') return vkPlayer(stage, media, muted, report)
  return nativePlayer(stage, media, muted, report)
}
