export const themeStorageKey = 'nrave-theme'
export const themes = [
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

export function applySavedTheme() {
  let preference: string | null = null
  try { preference = localStorage.getItem(themeStorageKey) } catch { /* Use the default when storage is unavailable. */ }
  applyTheme(preference)
}
