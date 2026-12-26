import { MAX_DURATION } from '../shared/playback.js'
import { normalizeRoomProfile, type RoomProfile } from '../shared/room-profile.js'
import { VIDEO_QUEUE_LIMIT, type SavedQueuedVideo } from '../shared/video-queue.js'

export const chatDelayKey = 'nrave-chat-delay'
export const chatDelays = ['instant', 5, 10, 15, 30, 60, 0] as const
export type ChatDelay = typeof chatDelays[number]

export function readChatDelay(): ChatDelay {
  try {
    const value = localStorage.getItem(chatDelayKey)
    return chatDelays.find(delay => String(delay) === value) ?? 'instant'
  } catch { return 'instant' }
}

export function saveChatDelay(delay: ChatDelay) {
  try { localStorage.setItem(chatDelayKey, String(delay)); return true } catch { return false }
}

export const nicknameStorageKey = 'nrave-nickname'
export const roomProfileStorageKey = 'nrave-room-profile'
const legacyQueueStorageKey = 'nrave-saved-queue'
const queueRoomStorageKey = 'nrave-saved-queue-room'

function queueStorageKey(roomId: string) {
  return `${legacyQueueStorageKey}:${roomId}`
}

export function readRoomProfile() {
  let nickname: string | null = null
  try {
    nickname = localStorage.getItem(nicknameStorageKey)
    const profile = JSON.parse(localStorage.getItem(roomProfileStorageKey) ?? 'null')
    if (profile && typeof profile === 'object') return normalizeRoomProfile(profile)
  } catch { /* Keep the previous nickname if the stored profile is unavailable. */ }
  return normalizeRoomProfile({ nickname })
}

export function saveRoomProfile(profile: RoomProfile) {
  try { localStorage.setItem(roomProfileStorageKey, JSON.stringify(profile)); return true } catch { return false }
}

export function readSavedQueue(): SavedQueuedVideo[] {
  try {
    const roomId = localStorage.getItem(queueRoomStorageKey)
    const key = roomId ? queueStorageKey(roomId) : legacyQueueStorageKey
    const items = JSON.parse(localStorage.getItem(key) ?? localStorage.getItem(legacyQueueStorageKey) ?? 'null')
    if (!Array.isArray(items)) return []
    return items.filter((item): item is SavedQueuedVideo => item && typeof item.url === 'string'
      && item.url.startsWith('https://') && item.url.length <= 2048 && typeof item.title === 'string' && item.title.length <= 160
      && Number.isFinite(item.position) && item.position >= 0 && item.position <= MAX_DURATION).slice(0, VIDEO_QUEUE_LIMIT)
  } catch { return [] }
}

export function setSavedQueueRoom(roomId: string, items: SavedQueuedVideo[]) {
  try {
    const previous = localStorage.getItem(queueRoomStorageKey)
    // Keep an unselected list local until the host edits the new room's queue.
    if (items.length) {
      localStorage.setItem(queueStorageKey(roomId), JSON.stringify(items))
      localStorage.removeItem(legacyQueueStorageKey)
    } else if (previous) {
      const saved = localStorage.getItem(queueStorageKey(previous))
      if (saved) localStorage.setItem(legacyQueueStorageKey, saved)
    }
    localStorage.setItem(queueRoomStorageKey, roomId)
    if (previous && previous !== roomId) localStorage.removeItem(queueStorageKey(previous))
  } catch { /* Watching also works when browser storage is unavailable. */ }
}

export function saveQueue(roomId: string, items: SavedQueuedVideo[], adoptExistingRoom = false) {
  try {
    const owner = localStorage.getItem(queueRoomStorageKey)
    if (owner === roomId && (adoptExistingRoom || items.length)) {
      localStorage.setItem(queueStorageKey(roomId), JSON.stringify(items))
      localStorage.removeItem(legacyQueueStorageKey)
    } else if (!owner && adoptExistingRoom) setSavedQueueRoom(roomId, items)
  } catch { /* Watching also works when browser storage is unavailable. */ }
}
