import { CHAT_REACTIONS, type ChatReaction } from '../shared/chat.js'

const storageKey = 'nrave-reaction-use'
type ReactionCounts = Partial<Record<ChatReaction, number>>

export function createReactionPreference() {
  let counts: ReactionCounts = {}
  let storageAvailable = true

  function refresh() {
    if (!storageAvailable) return
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as ReactionCounts | null
      counts = {}
      for (const { id } of CHAT_REACTIONS) {
        const value = stored?.[id]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) counts[id] = value
      }
    } catch { storageAvailable = false }
  }

  return {
    favorite() {
      refresh()
      return CHAT_REACTIONS.reduce<ChatReaction>((best, { id }) => (counts[id] ?? 0) > (counts[best] ?? 0) ? id : best, 'heart')
    },
    record(id: ChatReaction) {
      refresh()
      counts[id] = Math.min(Number.MAX_SAFE_INTEGER, (counts[id] ?? 0) + 1)
      if (!storageAvailable) return
      try { localStorage.setItem(storageKey, JSON.stringify(counts)) } catch { storageAvailable = false }
    },
  }
}
