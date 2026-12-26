import { MAX_DURATION } from '../shared/playback.js'
import type { PlayerView } from './sync.js'

const storageKey = 'nrave-watch-bookmark'

type SavedPosition = { title: string; position: number; duration?: number }
export type WatchBookmark = SavedPosition & ({ kind: 'link'; url: string } | { kind: 'file'; size?: number })

export function readWatchBookmark(): WatchBookmark | null {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as WatchBookmark | null
    if (!value || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160
      || !Number.isFinite(value.position) || value.position < 1 || value.position > MAX_DURATION) return null
    if (value.kind === 'link' && typeof value.url === 'string' && value.url.startsWith('https://') && value.url.length <= 2048) return value
    if (value.kind === 'file' && (value.size === undefined || (Number.isSafeInteger(value.size) && value.size > 0))) return value
  } catch { /* Watching also works when browser storage is unavailable. */ }
  return null
}

function sameVideo(first: WatchBookmark | null, second: WatchBookmark) {
  return first?.kind === 'link' && second.kind === 'link' ? first.url === second.url
    : first?.kind === 'file' && second.kind === 'file' && first.title === second.title && first.size === second.size
}

export function trackWatchBookmark() {
  let saved = readWatchBookmark()
  let lastWriteAt = -Infinity
  let latest: PlayerView | undefined

  function save(force = false) {
    const view = latest
    if (!view || (!force && document.hidden) || view.connection !== 'connected' || !view.ready
      || view.error || view.advertising || view.buffering || view.preparing || view.media.provider === 'demo') return

    const { media } = view
    const progress = { title: media.title, duration: media.duration ?? undefined, position: Math.floor(view.position) }
    const bookmark: WatchBookmark = media.provider === 'file' && media.url.startsWith('/')
      ? { kind: 'file', ...progress, size: media.fileSize }
      : { kind: 'link', ...progress, url: media.provider === 'vk' ? media.embedUrl ?? media.url : media.url }
    const same = sameVideo(saved, bookmark)
    try {
      if (view.ended) {
        if (same && sameVideo(readWatchBookmark(), bookmark)) localStorage.removeItem(storageKey)
        if (same) saved = null
        return
      }
      if (!Number.isFinite(progress.position) || progress.position < 1 || progress.position > MAX_DURATION
        || (same && saved?.title === progress.title
          && (saved.position === progress.position || (!force && view.actualPlaying && performance.now() - lastWriteAt < 5000)))) return
      localStorage.setItem(storageKey, JSON.stringify(bookmark))
      saved = bookmark
      lastWriteAt = performance.now()
    } catch { /* The room can continue without a saved position. */ }
  }

  window.addEventListener('pagehide', () => save(true))
  document.addEventListener('visibilitychange', () => { if (document.hidden) save(true) })
  return (view: PlayerView) => {
    if (latest && (view.connection === 'closed' || view.media.url !== latest.media.url)) save(true)
    latest = view
    save()
  }
}
