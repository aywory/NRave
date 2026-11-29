export const CHAT_LIMIT = 600
export const CHAT_HISTORY = 80
export const CHAT_TYPING_LIFETIME = 4500

/** @typedef {{sequence: number, role: 'host' | 'guest', text: string}} ChatQuote */
/** @typedef {{id: string, sequence: number, role: 'host' | 'guest', text: string, sentAt?: number, reply?: ChatQuote}} ChatEntry */
/** @typedef {{epoch: number, messages: ChatEntry[]}} ChatSnapshot */
/** @typedef {{epoch: number, sequence: number}} ChatCursor */

/** @param {string} text */
export function chatExcerpt(text) {
  const compact = text.replace(/\s+/gu, ' ').trim()
  const characters = Array.from(compact)
  return characters.length > 140 ? `${characters.slice(0, 139).join('')}…` : compact
}
