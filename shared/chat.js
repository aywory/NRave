export const CHAT_LIMIT = 600
export const CHAT_HISTORY = 80
export const CHAT_TYPING_LIFETIME = 4500
export const CHAT_REACTIONS = /** @type {const} */ ([
  { id: 'like', emoji: '👍', label: 'Лайк' },
  { id: 'heart', emoji: '❤️', label: 'Сердце' },
  { id: 'laugh', emoji: '😂', label: 'Смех' },
  { id: 'fire', emoji: '🔥', label: 'Огонь' },
  { id: 'wow', emoji: '😮', label: 'Удивление' },
  { id: 'poop', emoji: '💩', label: 'Какашка' },
])

/** @typedef {{sequence: number, role: 'host' | 'guest', text: string}} ChatQuote */
/** @typedef {(typeof CHAT_REACTIONS)[number]['id']} ChatReaction */
/** @typedef {Partial<Record<'host' | 'guest', ChatReaction>>} ChatReactions */
/** @typedef {{id: string, sequence: number, role: 'host' | 'guest', text: string, sentAt?: number, reply?: ChatQuote, reactions?: ChatReactions}} ChatEntry */
/** @typedef {{epoch: number, messages: ChatEntry[], reactionRevision?: number}} ChatSnapshot */
/** @typedef {{epoch: number, sequence: number, reactionRevision: number}} ChatCursor */

/** @param {string} text */
export function chatExcerpt(text) {
  const compact = text.replace(/\s+/gu, ' ').trim()
  const characters = Array.from(compact)
  return characters.length > 140 ? `${characters.slice(0, 139).join('')}…` : compact
}
