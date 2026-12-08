import type { Role } from './room-protocol.js'

const adjectives = ['Лунный', 'Северный', 'Рыжий', 'Тихий', 'Синий', 'Зимний', 'Солнечный', 'Янтарный', 'Лесной', 'Мятный', 'Серебряный', 'Пушистый']
const animals = ['Енот', 'Лис', 'Филин', 'Кит', 'Кот', 'Барс', 'Сокол', 'Волк', 'Дельфин', 'Тигр', 'Ёж', 'Кролик']

export function roomMemberName(roomId: string, role: Role, epoch: number, nickname?: string) {
  if (nickname) return nickname

  // The same participant gets the same fallback name in every browser.
  let hash = 2166136261
  for (const character of roomId) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619)
  const count = adjectives.length * animals.length
  const host = (hash >>> 0) % count
  let index = host
  if (role !== 'host') {
    const offset = role === 'guest' ? 0 : Number(role.slice('guest-'.length)) - 1
    const guest = ((hash >>> 16) + Math.max(0, epoch) + offset) % (count - 1)
    index = guest < host ? guest : guest + 1
  }
  return `${adjectives[Math.floor(index / animals.length)]} ${animals[index % animals.length]}`
}
