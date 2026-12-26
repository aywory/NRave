export const CHAT_LIMIT = 600
export const CHAT_HISTORY = 80
export const CHAT_TYPING_LIFETIME = 4500
export const NICKNAME_LIMIT = 32
export const CHAT_REACTIONS = /** @type {const} */ ([
  { id: 'like', emoji: '👍', label: 'Лайк' },
  { id: 'heart', emoji: '❤️', label: 'Сердце' },
  { id: 'laugh', emoji: '😂', label: 'Смех' },
  { id: 'fire', emoji: '🔥', label: 'Огонь' },
  { id: 'wow', emoji: '😮', label: 'Удивление' },
  { id: 'poop', emoji: '💩', label: 'Какашка' },
])

/** @typedef {import('./playback.js').RoomRole} RoomRole */
/** @typedef {{sequence: number, role: RoomRole, text: string}} ChatQuote */
/** @typedef {(typeof CHAT_REACTIONS)[number]['id']} ChatReaction */
/** @typedef {Partial<Record<RoomRole, ChatReaction>>} ChatReactions */
// Uploaded images carry only a room-scoped ID, never an arbitrary URL.
/** @typedef {{kind:'file', id:string, size:number, format:'webp'|'gif'|'png'} | {kind:'local'|'giphy', id:string}} Attachment */
/** @typedef {{files?:string[], gif?:{kind:'local'|'giphy', id:string}}} ChatMediaDraft */
/** @typedef {{attachments?: Attachment[], id: string, sequence: number, role: RoomRole, text: string, sentAt?: number, reply?: ChatQuote, reactions?: ChatReactions}} ChatEntry */
/** @typedef {{epoch: number, messages: ChatEntry[], reactionRevision?: number}} ChatSnapshot */
/** @typedef {{epoch: number, sequence: number, reactionRevision: number}} ChatCursor */

/** @param {string} text */
export function chatExcerpt(text) {
  const compact = text.replace(/\s+/gu, ' ').trim()
  const characters = Array.from(compact)
  return characters.length > 140 ? `${characters.slice(0, 139).join('')}…` : compact
}

/** @param {unknown} value */
export function normalizeNickname(value) {
  if (typeof value !== 'string') return ''
  const compact = value.replace(/\s+/gu, ' ').replace(/[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f]/gu, '').trim()
  return Array.from(compact).slice(0, NICKNAME_LIMIT).join('').trimEnd()
}
