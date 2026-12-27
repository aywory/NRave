import type { MediaSource } from '../../shared/playback.js'

export type PlayerEvent = 'update' | 'play' | 'pause' | 'seek' | 'ended' | 'activated' | 'resync'
export type Report = (event?: PlayerEvent, nativeControl?: boolean) => void
export type PlaybackMode = 'loading' | 'paused' | 'playing' | 'buffering' | 'ended' | 'ad'
export type BufferedRange = { start: number; end: number }

export type Reading = {
  ready: boolean
  seekable: boolean
  position: number
  reportedPosition?: number | null
  duration: number | null
  mode: PlaybackMode
  error: string | null
  embedBlocked?: boolean
  needsActivation: boolean
  muted?: boolean
  playPending?: boolean
  userSeeking?: boolean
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

export function validDuration(value: number) {
  return Number.isFinite(value) && value > 0 ? value : null
}
