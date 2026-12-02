import { normalizeNickname } from '../shared/chat.js'
import { MAX_DURATION } from '../shared/playback.js'
import { VIDEO_QUEUE_LIMIT, type SavedQueuedVideo } from '../shared/video-queue.js'

export const nicknameStorageKey = 'nrave-nickname'
const queueStorageKey = 'nrave-saved-queue'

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
    const items = JSON.parse(localStorage.getItem(queueStorageKey) ?? 'null')
    if (!Array.isArray(items)) return []
    return items.filter((item): item is SavedQueuedVideo => item && typeof item.url === 'string'
      && item.url.startsWith('https://') && item.url.length <= 2048 && typeof item.title === 'string' && item.title.length <= 160
      && Number.isFinite(item.position) && item.position >= 0 && item.position <= MAX_DURATION).slice(0, VIDEO_QUEUE_LIMIT)
  } catch { return [] }
}

export function saveQueue(items: SavedQueuedVideo[]) {
  try {
    if (items.length) localStorage.setItem(queueStorageKey, JSON.stringify(items))
    else localStorage.removeItem(queueStorageKey)
  } catch { /* Watching also works when browser storage is unavailable. */ }
}
