import { normalizeProfileStyle } from '../shared/room-profile.js'

export function createRoomAvatar() {
  const element = document.createElement('span')
  element.className = 'room-avatar'
  element.setAttribute('aria-hidden', 'true')
  const initials = document.createElement('span')
  const image = document.createElement('img')
  image.alt = ''
  image.hidden = true
  image.addEventListener('error', () => { image.hidden = true })
  element.append(initials, image)

  return {
    element,
    update(name: string, source: string) {
      const label = name.trim().split(/\s+/u).slice(0, 2).map((word) => Array.from(word)[0] ?? '').join('').toUpperCase()
      if (initials.textContent !== label) initials.textContent = label
      if ((image.getAttribute('src') ?? '') === source) return
      if (source) image.src = source
      else image.removeAttribute('src')
      image.hidden = !source
    },
  }
}

export async function prepareRoomAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || (file.type && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) {
    throw new Error('Выберите изображение JPG, PNG или WebP размером до 8 МБ.')
  }
  const source = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = source
    await image.decode()
    const side = Math.min(image.naturalWidth, image.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 80
    const context = canvas.getContext('2d')
    if (!context || !side) throw new Error('No image')
    context.fillStyle = '#141519'
    context.fillRect(0, 0, 80, 80)
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 80, 80)
    for (const quality of [.78, .55, .35]) {
      const result = normalizeProfileStyle({ avatar: canvas.toDataURL('image/jpeg', quality) }).avatar
      if (result) return result
    }
  } catch {
    throw new Error('Не удалось обработать изображение.')
  } finally {
    URL.revokeObjectURL(source)
  }
  throw new Error('Не удалось подготовить аватар. Попробуйте другое изображение.')
}
