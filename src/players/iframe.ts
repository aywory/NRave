import type { MediaSource } from '../../shared/playback.js'
import type { PlayerEvent, Report } from './player.js'

const scriptDownloads = new Map<string, Promise<void>>()

export function loadSdk(src: string, isReady: () => boolean, youtube = false) {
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

export function iframeFor(media: MediaSource, url: URL) {
  const iframe = document.createElement('iframe')
  iframe.title = media.title
  iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture'
  iframe.allowFullscreen = true
  iframe.referrerPolicy = 'strict-origin-when-cross-origin'
  iframe.src = url.href
  return iframe
}

type TransportAction = 'play' | 'pause' | 'seek'

export function iframeActions(report: Report) {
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
