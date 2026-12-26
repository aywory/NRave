export const MAX_ATTACHMENTS = 10
export const IMAGE_LIMIT = 10 * 1024 ** 2
export const GIF_LIMIT = 2 * IMAGE_LIMIT
export const CHAT_STORAGE_LIMIT = 20 * IMAGE_LIMIT

export const reactions = [
  ['haha', 'Ахаха', 'смех смешно ржу лол хаха ахах laugh lol'],
  ['wow', 'Ого!', 'шок удивление вау фига wow'],
  ['love', 'Люблю', 'любовь сердце мило love'],
  ['yes', 'Да!', 'ага ок хорошо согласен кивок yes ok'],
  ['no', 'Нет', 'неа отказ против no'],
  ['cry', 'Плачу', 'слезы грусть грустно рыдаю sad cry'],
  ['party', 'Ура!', 'праздник поздравляю победа супер party'],
  ['sleep', 'Сплю', 'сон устал скучно ночь sleep'],
  ['angry', 'Бесит', 'злость злой ярость angry'],
  ['hello', 'Привет', 'пока здравствуй машет hi hello bye'],
  ['popcorn', 'Смотрю', 'кино фильм попкорн жду смотрим popcorn'],
  ['cat', 'Мяу', 'кот котик кошка котенок cat'],
]

export function isCatalogGif(item) {
  return typeof item?.id === 'string' && (item.kind === 'local' && reactions.some(([id]) => id === item.id)
    || item.kind === 'giphy' && /^[a-zA-Z0-9]{1,64}$/.test(item.id))
}

export function isStoredImage(item) {
  return item?.kind === 'file' && typeof item.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.id)
    && ['gif', 'webp', 'png'].includes(item.format) && Number.isSafeInteger(item.size) && item.size > 0
    && item.size <= (item.format === 'gif' ? GIF_LIMIT : IMAGE_LIMIT)
}

export function attachmentLabel(items) {
  if (!items?.length) return ''
  if (items.length > 1) return 'Альбом · ' + items.length
  return items[0].kind !== 'file' || items[0].format === 'gif' ? 'GIF' : 'Фото'
}
