import { normalizeNickname } from '../shared/chat.js'
import { MAX_DURATION } from '../shared/playback.js'
import { VIDEO_QUEUE_LIMIT, type SavedQueuedVideo } from '../shared/video-queue.js'

export const nicknameStorageKey = 'nrave-nickname'
const legacyQueueStorageKey = 'nrave-saved-queue'
const queueRoomStorageKey = 'nrave-saved-queue-room'

function queueStorageKey(roomId: string) {
  return `${legacyQueueStorageKey}:${roomId}`
}

export function readNickname() {
  try { return normalizeNickname(localStorage.getItem(nicknameStorageKey)) } catch { return '' }
}

export function saveNickname(nickname: string) {
  try {
    if (nickname) localStorage.setItem(nicknameStorageKey, nickname)
    else localStorage.removeItem(nicknameStorageKey)
  } catch { /* The nickname still applies to the open room. */ }
}

export function readSavedQueue(): SavedQueuedVideo[] {
  try {
    const roomId = localStorage.getItem(queueRoomStorageKey)
    const key = roomId ? queueStorageKey(roomId) : legacyQueueStorageKey
    const items = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!Array.isArray(items)) return []
    return items.filter((item): item is SavedQueuedVideo => item && typeof item.url === 'string'
      && item.url.startsWith('https://') && item.url.length <= 2048 && typeof item.title === 'string' && item.title.length <= 160
      && Number.isFinite(item.position) && item.position >= 0 && item.position <= MAX_DURATION).slice(0, VIDEO_QUEUE_LIMIT)
  } catch { return [] }
}

export function setSavedQueueRoom(roomId: string, items: SavedQueuedVideo[]) {
  try {
    const previous = localStorage.getItem(queueRoomStorageKey)
    localStorage.setItem(queueStorageKey(roomId), JSON.stringify(items))
    localStorage.setItem(queueRoomStorageKey, roomId)
    if (previous && previous !== roomId) localStorage.removeItem(queueStorageKey(previous))
  } catch { /* Watching also works when browser storage is unavailable. */ }
}

export function saveQueue(roomId: string, items: SavedQueuedVideo[], adoptExistingRoom = false) {
  try {
    const owner = localStorage.getItem(queueRoomStorageKey)
    if (owner === roomId) localStorage.setItem(queueStorageKey(roomId), JSON.stringify(items))
    else if (!owner && adoptExistingRoom) setSavedQueueRoom(roomId, items)
  } catch { /* Watching also works when browser storage is unavailable. */ }
}
