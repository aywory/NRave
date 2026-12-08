import { normalizeNickname } from './chat.js'

export const PROFILE_COLORS = /** @type {const} */ ([
  { id: 'lavender', name: 'Лавандовый' },
  { id: 'mint', name: 'Мятный' },
  { id: 'blue', name: 'Голубой' },
  { id: 'amber', name: 'Янтарный' },
  { id: 'silver', name: 'Серебристый' },
])
export const DEFAULT_PROFILE_COLOR = PROFILE_COLORS[0].id
export const PROFILE_AVATAR_LIMIT = 7200
const jpegAvatar = /^data:image\/jpeg;base64,\/9j\/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** @typedef {{color: (typeof PROFILE_COLORS)[number]['id'], avatar: string}} ProfileStyle */
/** @typedef {ProfileStyle & {nickname: string}} RoomProfile */

/** @param {{color?: unknown, avatar?: unknown}} [input] @returns {ProfileStyle} */
export function normalizeProfileStyle(input) {
  const color = PROFILE_COLORS.find(({ id }) => id === input?.color)?.id ?? DEFAULT_PROFILE_COLOR
  const avatar = input?.avatar
  return { color, avatar: typeof avatar === 'string' && avatar.length <= PROFILE_AVATAR_LIMIT && jpegAvatar.test(avatar) ? avatar : '' }
}

/** @param {{nickname?: unknown, color?: unknown, avatar?: unknown}} [input] @returns {RoomProfile} */
export function normalizeRoomProfile(input) {
  return { nickname: normalizeNickname(input?.nickname), ...normalizeProfileStyle(input) }
}
