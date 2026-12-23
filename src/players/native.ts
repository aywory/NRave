import type { MediaSource } from '../../shared/playback.js'
import { validDuration, type Player, type Report } from './player.js'

const demoVersion = 3
const demoMp4 = `/demo.mp4?v=${demoVersion}`

export function nativePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  const video = document.createElement('video')
  video.id = 'room-video'
  video.controls = true
  video.preload = 'auto'
  video.playsInline = true
  video.defaultMuted = muted
  video.muted = muted
  video.disablePictureInPicture = true
  const demo = media.provider === 'demo'
  const mediaUrl = demo ? `${media.url}?v=${demoVersion}` : media.url
  const useMp4 = demo && !video.canPlayType('video/webm; codecs="vp9"') && Boolean(video.canPlayType('video/mp4; codecs="avc1.42C028"'))
  let fallback = demo ? (useMp4 ? mediaUrl : demoMp4) : null
  if (demo) video.poster = `/demo-poster.webp?v=${demoVersion}`
  const listeners = new AbortController()
  let activation = false
  let playing: Promise<void> | null = null
  let requestedPlay = false
  let requestedPause = false
  let requestedSeek: number | null = null
  let seekUnavailable = false
  const isUserSeek = () => requestedSeek === null || Math.abs(video.currentTime - requestedSeek) > 0.1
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
    const native = isUserSeek()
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
  video.src = useMp4 ? demoMp4 : mediaUrl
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
        ? 'Файл недоступен или его кодек не поддерживается этим браузером.'
        : seekUnavailable && (!video.seekable.length || video.seekable.end(video.seekable.length - 1) === 0)
          ? 'Источник не поддерживает перемотку. Для синхронизации выберите другую ссылку или загрузите файл.' : null
      const mode = video.ended ? 'ended' : video.seeking || (!video.paused && !ready) ? 'buffering'
        : !ready ? 'loading' : video.paused ? 'paused' : 'playing'
      return { ready, seekable, position, duration, mode, error, needsActivation: activation, muted: video.muted,
        bufferedAhead, rate: video.playbackRate, userSeeking: video.seeking && isUserSeek() }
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
      video.currentTime = position
      // A non-seekable source can clamp the target to zero. This is not a user rewind.
      requestedSeek = video.currentTime
      seekUnavailable = position > 0.1 && requestedSeek === 0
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
