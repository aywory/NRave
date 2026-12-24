import './chat-wallpapers.css'

const wallpaperStorageKey = 'nrave-chat-wallpaper'
const defaultWallpaperName = 'Без обоев'
const wallpapers = [
  { id: 'orbit', name: 'Орбита' },
  { id: 'cinema', name: 'Киноклуб' },
  { id: 'forest', name: 'Ночной лес' },
  { id: 'arcade', name: 'Аркада' },
] as const

export function chatWallpaperPickerMarkup() {
  return `<section id="chat-wallpaper-picker" class="chat-wallpaper-picker" aria-labelledby="chat-wallpaper-title" hidden>
    <header class="chat-wallpaper-header">
      <button id="chat-wallpaper-back" type="button" aria-label="К настройкам оформления"><span aria-hidden="true">‹</span></button>
      <h2 id="chat-wallpaper-title">Обои чата</h2>
      <button id="chat-wallpaper-close" type="button" aria-label="Закрыть обои чата"><span aria-hidden="true">×</span></button>
    </header>
    <div class="chat-wallpaper-content">
      <p>Обои видны только тебе</p>
      <div class="chat-wallpaper-options" role="radiogroup" aria-label="Фон чата">
        ${wallpapers.map(({ id, name }) => `<label class="chat-wallpaper-option">
          <input class="sr-only" type="radio" name="nrave-chat-wallpaper" value="${id}" />
          <span class="chat-wallpaper-sample" data-wallpaper="${id}" aria-hidden="true"></span>
          <span class="chat-wallpaper-caption"><span>${name}</span><span class="chat-wallpaper-check" aria-hidden="true">✓</span></span>
        </label>`).join('')}
        <label class="chat-wallpaper-reset">
          <input class="sr-only" type="radio" name="nrave-chat-wallpaper" value="" checked />
          <span>${defaultWallpaperName}</span>
        </label>
      </div>
    </div>
  </section>`
}

export function bindChatWallpaper(panel: HTMLElement) {
  const history = panel.querySelector<HTMLElement>('.chat-history')!
  const picker = panel.querySelector<HTMLElement>('#chat-wallpaper-picker')!
  const current = panel.querySelector<HTMLElement>('#chat-wallpaper-current')!
  const options = [...picker.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
  const defaultOption = picker.querySelector<HTMLInputElement>('input[value=""]')!

  function apply(preference: string | null) {
    const option = options.find(({ value }) => value === preference) ?? defaultOption
    option.checked = true
    current.textContent = wallpapers.find(({ id }) => id === option.value)?.name ?? defaultWallpaperName
    if (option.value) history.dataset.wallpaper = option.value
    else delete history.dataset.wallpaper
  }

  function restore() {
    let preference: string | null = null
    try { preference = localStorage.getItem(wallpaperStorageKey) } catch { /* Use the default when storage is unavailable. */ }
    apply(preference)
  }

  restore()
  picker.addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement) || !options.includes(target)) return
    apply(target.value)
    try {
      if (target.value) localStorage.setItem(wallpaperStorageKey, target.value)
      else localStorage.removeItem(wallpaperStorageKey)
    } catch { /* The selection still applies to this page. */ }
  })
  window.addEventListener('storage', (event) => {
    if (event.key === wallpaperStorageKey || event.key === null) restore()
  })
}
