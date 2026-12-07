export const DEMO_DURATION = 60
export const MAX_DURATION = 24 * 60 * 60
export const WAIT_LOADING_MS = 3000
export const PLAYBACK_END_WINDOW_SECONDS = 1.25

/** @typedef {'host' | 'guest'} RoomRole */
/** @typedef {'ad' | 'loading' | 'error'} PlaybackIssue */
/** @typedef {{role: RoomRole, version: number}} PlaybackControl */
/** @typedef {{provider: 'demo' | 'file' | 'youtube' | 'vk' | 'rutube', url: string, title: string, duration: number | null, id?: string, embedUrl?: string, fileSize?: number}} MediaSource */
/** @typedef {{revision: number, playing: boolean, position: number, effectiveAt: number, action: 'play' | 'pause' | 'seek', advancing?: boolean}} PlaybackState */
/** @typedef {{id: number, position: number}} PlaybackStart */
/** @typedef {{media: MediaSource, mediaVersion: number, active: PlaybackState, pending: PlaybackState[], start: PlaybackStart | null, startError: string | null, control: PlaybackControl, waitingFor: RoomRole | null, rutubeFirstPlay?: boolean}} PlaybackTimeline */

/** @param {RoomRole} role @returns {RoomRole} */
export function otherRole(role) {
  return role === 'host' ? 'guest' : 'host'
}

/** @param {import('./playback.js').PlaybackIssue | null | undefined} issue @param {number} elapsed */
export function shouldWaitForIssue(issue, elapsed) {
  return issue === 'ad' || (issue === 'loading' && elapsed >= WAIT_LOADING_MS)
}

/** @type {MediaSource} */
export const DEMO_MEDIA = { provider: 'demo', title: 'Тестовое видео', url: '/demo.webm', duration: DEMO_DURATION }

/** @param {number} position @param {number | null} duration */
export function clampPosition(position, duration) {
  return Math.max(0, Math.min(duration ?? MAX_DURATION, position))
}

/** @param {PlaybackState} state @param {number} serverTime @param {number | null} duration */
export function positionAt(state, serverTime, duration) {
  const elapsed = (state.advancing ?? state.playing) ? Math.max(0, serverTime - state.effectiveAt) / 1000 : 0
  return clampPosition(state.position + elapsed, duration)
}
