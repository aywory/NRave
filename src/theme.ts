export const themeStorageKey = 'nrave-theme'
const themes = [
  { id: 'graphite', name: 'Графит' },
  { id: 'night', name: 'Ночной эфир' },
  { id: 'cinema', name: 'Кинозал' },
] as const

export function applyTheme(preference: string | null) {
  const theme = themes.find(({ id }) => id === preference) ?? themes[0]
  const root = document.documentElement
  root.dataset.theme = theme.id
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--page').trim())
  return theme.id
}

export function themePickerMarkup() {
  const current = document.documentElement.dataset.theme
  return `<div class="theme-picker" id="theme-picker" hidden>
    <div class="theme-options" role="radiogroup" aria-label="Тема оформления">
      ${themes.map(({ id, name }) => `<label class="theme-option">
        <input class="sr-only" type="radio" name="nrave-theme" value="${id}" ${id === current ? 'checked' : ''} />
        <span class="theme-swatch" data-theme="${id}" aria-hidden="true"></span>
        <span>${name}</span><span class="theme-check" aria-hidden="true"></span>
      </label>`).join('')}
    </div>
    <button id="chat-wallpaper-toggle" class="theme-wallpaper-action" type="button" aria-expanded="false" aria-controls="chat-wallpaper-picker">Обои чата <span aria-hidden="true">›</span></button>
  </div>`
}

export function applySavedTheme() {
  let preference: string | null = null
  try { preference = localStorage.getItem(themeStorageKey) } catch { /* Use the default when storage is unavailable. */ }
  applyTheme(preference)
}
