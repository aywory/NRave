import { MAX_DURATION } from '../shared/playback.js'
import { canStartPlayback, controlsPlayback, peerHidden } from './room-state.js'

export const ROOM_MESSAGE_LIMIT = 8192
const CONTROL_WINDOW_MS = 1000
const CONTROL_LIMIT = 12
const encoder = new TextEncoder()
const commandTypes = new Set([
  'ping', 'resume', 'pull', 'chat-sync', 'nickname', 'profile', 'chat-typing', 'chat-react', 'chat-send',
  'transfer-control', 'visibility', 'ready', 'wait-for-peer', 'skip-wait', 'prepared', 'ended', 'duration', 'control',
])

export function roomMessageTooLarge(text) {
  return text.length > ROOM_MESSAGE_LIMIT || encoder.encode(text).byteLength > ROOM_MESSAGE_LIMIT
}

export function parseRoomCommand(text) {
  let message
  try { message = JSON.parse(text) } catch { return null }
  if (!commandTypes.has(message?.type)) return null
  if ((message.type === 'ping' || message.type === 'resume') && !Number.isFinite(message.clientTime)) return null
  if (message.type === 'resume' && !Number.isSafeInteger(message.id)) return null
  if (message.type === 'visibility' && typeof message.hidden !== 'boolean') return null
  return message
}

export function checkPlaybackMessage(room, role, message) {
  if (message.type === 'transfer-control') return role === 'host' ? 'accepted' : 'ignored'
  if (message.type === 'pull') return 'ignored'
  if (message.mediaVersion !== room.mediaVersion) return 'stale'

  if (peerHidden(room, role) && (message.type === 'ready' || message.type === 'control' || message.type === 'wait-for-peer')) return 'ignored'
  if (message.type === 'ready' || message.type === 'wait-for-peer') return 'accepted'
  if (message.type === 'prepared') return room.start && room.start.id === message.startId ? 'accepted' : 'ignored'

  const ownsPlayback = controlsPlayback(room, role, message.controlVersion)
  const controller = room.control?.role ?? 'host'
  const peer = room.peers[role]
  const visibleWitness = peerHidden(room, controller) && peer && !peer.hidden && peer.issue !== 'ad' && peer.issue !== 'error'
    && message.controlVersion === (room.control?.version ?? 0)
  if (message.type === 'ended') return ownsPlayback || visibleWitness ? 'accepted' : 'ignored'
  if (message.type === 'control' || message.type === 'skip-wait') return ownsPlayback ? 'accepted' : 'ignored'
  if (message.type === 'duration' && (role === 'host' || ownsPlayback || visibleWitness) && room.media.duration === null
    && Number.isFinite(message.duration) && message.duration > 0 && message.duration <= MAX_DURATION) return 'accepted'
  return 'ignored'
}

export function checkControlCommand(room, role, message, previous, now) {
  const { action, position, id } = message
  if (!Number.isSafeInteger(id) || id <= (previous?.id ?? 0)) return null
  if (action !== 'play' && action !== 'pause' && (action !== 'seek' || !Number.isFinite(position))) return null

  const inWindow = previous && now - previous.windowStart < CONTROL_WINDOW_MS
  const count = inWindow ? previous.count : 0
  if (count >= CONTROL_LIMIT) return { limited: true }

  const state = { id, count: count + 1, windowStart: inWindow ? previous.windowStart : now }
  const allowed = action !== 'play' || canStartPlayback(room)
  const prepare = action === 'play' && (room.media.provider === 'youtube' || Boolean(room.file))
    && Object.entries(room.peers).some(([member, peer]) => member !== role && peer?.ready)
  return { state, allowed, prepare }
}
