export const DEMO_DURATION = 60
export const MAX_DURATION = 24 * 60 * 60

/** @typedef {{provider: 'demo' | 'file' | 'youtube' | 'vk' | 'rutube', url: string, title: string, duration: number | null, id?: string, embedUrl?: string}} MediaSource */
/** @typedef {{revision: number, playing: boolean, position: number, effectiveAt: number, action: 'play' | 'pause' | 'seek'}} PlaybackState */
/** @typedef {{id: number, position: number}} PlaybackStart */
/** @typedef {{media: MediaSource, mediaVersion: number, active: PlaybackState, pending: PlaybackState[], start: PlaybackStart | null, startError: string | null}} PlaybackTimeline */

/** @type {MediaSource} */
export const DEMO_MEDIA = { provider: 'demo', title: 'Тестовое видео', url: '/demo.webm', duration: DEMO_DURATION }

/** @param {number} position @param {number | null} duration */
export function clampPosition(position, duration) {
  return Math.max(0, Math.min(duration ?? MAX_DURATION, position))
}

/** @param {PlaybackState} state @param {number} serverTime @param {number | null} duration */
export function positionAt(state, serverTime, duration) {
  const elapsed = state.playing ? Math.max(0, serverTime - state.effectiveAt) / 1000 : 0
  return clampPosition(state.position + elapsed, duration)
}
