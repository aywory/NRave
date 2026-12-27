import type { MediaSource } from '../../shared/playback.js'
import { iframeActions, iframeFor, loadSdk } from './iframe.js'
import { validDuration, type Player, type Report } from './player.js'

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
  onPlaybackQualityChange: () => void
  onPlaybackRateChange: () => void
  onReady: (event: { target: Youtube }) => void
  onStateChange: (event: { data: number }) => void
  onError: (event: { data: number }) => void
  onAutoplayBlocked: () => void
}

declare global {
  interface Window {
    YT?: { Player?: new (iframe: HTMLIFrameElement, options: { events: YoutubeEvents }) => Youtube }
    onYouTubeIframeAPIReady?: () => void
  }
}

function youtubeError(code: number) {
  if (code === 100) return 'Ролик YouTube удалён или закрыт.'
  if (code === 153) return 'YouTube не принял адрес сайта. Откройте комнату напрямую в браузере.'
  return 'YouTube не смог воспроизвести этот ролик.'
}

export function youtubePlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report): Player {
  let api: Youtube | null = null
  let iframe: HTMLIFrameElement | null = null
  let ready = false
  let destroyed = false
  let error: string | null = null
  let embedBlocked = false
  let activation = false
  let cue: number | null = null
  let desiredMute = muted
  let lastPosition: { time: number; at: number } | null = null
  let requestedSeek: { position: number; until: number } | null = null
  const videoId = media.id!
  const actions = iframeActions(report)
  // Only the desktop glass layout displays the surface. Leave initial play to YouTube.
  const surface = document.createElement('button')
  surface.type = 'button'
  surface.className = 'youtube-click-surface'
  surface.hidden = true
  // The API reports applied settings, not dismissal of the settings panel.
  function restoreAfterSelection() {
    if (surface.dataset.pass === 'menu') delete surface.dataset.pass
  }
  // Shift remains a fallback for menus opened by keyboard or from another edge.
  surface.addEventListener('pointermove', event => {
    if (event.shiftKey) surface.dataset.pass = 'shift'
  })
  surface.addEventListener('click', () => {
    if (!api || destroyed || error) return
    const state = api.getPlayerState()
    // This is a user action, not an echo of a command received from the room.
    if (state === 1) {
      actions.clear('pause')
      api.pauseVideo()
    } else if (state === 2 || state === 5) {
      actions.clear('play')
      api.playVideo()
    }
  })

  // YouTube exposes the playhead through its API, with no seek event for the built-in timeline.
  function observePosition() {
    if (!ready || !api || error || cue !== null || api.getPlayerState() === -1) return
    const time = api.getCurrentTime()
    if (!Number.isFinite(time)) return
    const now = performance.now()
    const previous = lastPosition
    lastPosition = { time, at: now }
    const jumped = previous && (time < previous.time - 0.65
      || time - previous.time > Math.max(0.65, (now - previous.at) / 500 + 0.35))
    if (requestedSeek) {
      // Ignore the SDK's acknowledgement, but let a newer scrub supersede it.
      const acknowledged = Math.abs(time - requestedSeek.position) <= 0.65
      if (!jumped && !acknowledged && now < requestedSeek.until) return
      requestedSeek = null
      if (acknowledged) return
    }
    if (jumped) report('seek', true)
  }
  const monitorPosition = window.setInterval(observePosition, 200)

  function fail(detail: string, blocked = false) {
    if (destroyed) return
    window.clearTimeout(timeout)
    error = detail
    surface.hidden = true
    embedBlocked = blocked
    report()
  }
  const timeout = window.setTimeout(() => fail('Плеер YouTube не ответил. Проверьте доступ к YouTube и повторите загрузку.'), 18_000)
  void loadSdk('https://www.youtube.com/iframe_api', () => Boolean(window.YT?.Player), true).then(() => {
    if (destroyed) return
    const url = new URL(`/embed/${videoId}`, 'https://www.youtube.com')
    url.search = new URLSearchParams({ enablejsapi: '1', origin: location.origin, playsinline: '1', autoplay: '0' }).toString()
    iframe = iframeFor(media, url)
    stage.replaceChildren(iframe)
    if (['nrave.onrender.com', 'localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
      stage.append(surface)
      const frame = iframe
      let fromTop = false
      // YouTube exposes no settings-open event. A click in its top strip
      // focuses the frame; simply moving across the strip does not.
      frame.addEventListener('pointerenter', event => {
        if (event.pointerType !== 'mouse' || !surface.offsetHeight || surface.dataset.pass) return
        fromTop = event.clientY < surface.getBoundingClientRect().top
        if (fromTop && document.activeElement === frame) frame.blur()
      })
      frame.addEventListener('pointerleave', event => {
        // The room toolbar sits directly below the gear, so a diagonal path
        // to the menu often crosses the toolbar before reaching the surface.
        const toolbar = event.relatedTarget instanceof Element && event.relatedTarget.closest('.room-header')
        if ((event.relatedTarget === surface || toolbar) && fromTop && document.activeElement === frame) {
          surface.dataset.pass = 'menu'
        } else if (!toolbar) {
          delete surface.dataset.pass
        }
        fromTop = false
      })
    }
    api = new window.YT!.Player!(iframe, { events: {
      onPlaybackQualityChange: restoreAfterSelection,
      onPlaybackRateChange() {
        // Dragging the speed slider also emits changes but leaves its menu open.
        if (!iframe?.matches(':active')) restoreAfterSelection()
      },
      onReady(event) {
        if (destroyed) return
        window.clearTimeout(timeout)
        if (embedBlocked) return
        error = null
        ready = true
        if (desiredMute) event.target.mute()
        else event.target.unMute()
        observePosition()
        report()
      },
      onStateChange(event) {
        if (destroyed) return
        if (event.data === 1 && !error) surface.hidden = false
        if (event.data === 0) surface.hidden = true
        surface.setAttribute('aria-label', event.data === 1 ? 'Пауза' : 'Продолжить просмотр')
        // Capture a scrub before the next room tick, even if the new frames are still loading.
        if (event.data === 3 || event.data === 2) observePosition()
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
      onError({ data }) {
        if (data === 101 || data === 150) fail('YouTube не разрешает показ этого видео в комнате.', true)
        else fail(youtubeError(data))
      },
      onAutoplayBlocked() {
        if (destroyed) return
        surface.hidden = true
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
      return { ready, seekable: ready && duration !== null, position, duration, mode, error, embedBlocked, needsActivation: activation,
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
      surface.remove()
      api?.destroy()
      iframe?.remove()
    },
  }
}
