import { NICKNAME_LIMIT, normalizeNickname } from '../shared/chat.js'
import { DEFAULT_PROFILE_COLOR, normalizeRoomProfile, PROFILE_COLORS, type RoomProfile } from '../shared/room-profile.js'
import { createRoomAvatar, prepareRoomAvatar } from './room-avatar.js'
import { nicknameStorageKey, readRoomProfile, roomProfileStorageKey, saveRoomProfile } from './room-preferences.js'
import { element } from './site-shell.js'
import { applyTheme, themes, themeStorageKey } from './theme.js'
import './room-settings.css'

export function roomSettingsMarkup() {
  return `<section class="room-settings" id="room-settings" aria-labelledby="room-settings-title" hidden>
    <header class="room-settings-header">
      <h2 id="room-settings-title">Настройки</h2>
      <button type="button" id="room-settings-close" aria-label="Закрыть настройки">×</button>
    </header>
    <form class="room-settings-form" id="room-settings-form">
      <div class="room-settings-content" id="room-settings-content">
        <section class="room-settings-profile" aria-label="Профиль">
          <div class="room-profile-preview" id="room-profile-preview">
            <div>
              <label class="room-settings-nickname">Никнейм
                <input id="room-nickname" type="text" maxlength="${NICKNAME_LIMIT}" autocomplete="off" enterkeyhint="done">
              </label>
              <div class="room-profile-photo-actions">
                <button type="button" id="room-avatar-choose">Сменить аватар</button>
                <button type="button" id="room-avatar-remove" hidden>Удалить аватар</button>
              </div>
              <input id="room-avatar-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>
            </div>
          </div>
          <p class="error-text room-avatar-error" id="room-avatar-error" role="alert" hidden></p>
          <div class="room-settings-colors" role="radiogroup" aria-labelledby="room-settings-colors-label">
            <span id="room-settings-colors-label">Цвет ника</span>
            <div>
              ${PROFILE_COLORS.map(({ id, name }) => `<label data-profile-color="${id}" title="${name}">
                <input class="sr-only" type="radio" name="profile-color" value="${id}" aria-label="${name}" ${id === DEFAULT_PROFILE_COLOR ? 'checked' : ''}>
                <span aria-hidden="true"></span>
              </label>`).join('')}
            </div>
          </div>
        </section>
        <div class="room-settings-theme">
          <div>Тема</div>
          <div class="room-settings-themes" role="radiogroup" aria-label="Тема оформления">
            ${themes.map(({ id, name }) => `<label>
              <input class="sr-only" type="radio" name="nrave-theme" value="${id}">
              <span>${name}</span>
            </label>`).join('')}
          </div>
        </div>
        <div class="room-settings-wallpapers">
          <button id="chat-wallpaper-toggle" class="room-settings-link" type="button" aria-labelledby="chat-wallpaper-label" aria-describedby="chat-wallpaper-current" aria-expanded="false" aria-controls="chat-wallpaper-picker">
            <span id="chat-wallpaper-label">Обои чата</span>
            <span class="room-settings-current" id="chat-wallpaper-current"></span>
          </button>
        </div>
      </div>
      <div class="room-settings-footer">
        <button class="button primary room-settings-save" id="room-settings-save" type="submit">Сохранить</button>
      </div>
    </form>
  </section>`
}

export function bindRoomSettings(menu: HTMLElement, fallbackName: () => string, shareProfile: (profile: RoomProfile) => void) {
  const toggle = element<HTMLButtonElement>('room-menu-toggle')
  const menuPanel = element('room-menu-panel')
  const settingsToggle = element<HTMLButtonElement>('room-settings-toggle')
  const settings = element('room-settings')
  const settingsClose = element<HTMLButtonElement>('room-settings-close')
  const form = element<HTMLFormElement>('room-settings-form')
  const content = element('room-settings-content')
  const save = element<HTMLButtonElement>('room-settings-save')
  const nickname = element<HTMLInputElement>('room-nickname')
  const preview = element('room-profile-preview')
  const avatar = createRoomAvatar()
  const file = element<HTMLInputElement>('room-avatar-file')
  const removeAvatar = element<HTMLButtonElement>('room-avatar-remove')
  const avatarError = element('room-avatar-error')
  const wallpaperToggle = element<HTMLButtonElement>('chat-wallpaper-toggle')
  const wallpaperPicker = element('chat-wallpaper-picker')
  const wallpaperBack = element<HTMLButtonElement>('chat-wallpaper-back')
  let preferredProfile = readRoomProfile()
  let preferredTheme = document.documentElement.dataset.theme ?? 'graphite'
  let draftAvatar = ''
  let avatarRequest = 0
  let menuVersion = 0
  let view: 'settings' | 'wallpapers' | null = null
  preview.prepend(avatar.element)
  shareProfile(preferredProfile)

  function updateAvatarError(message = '') {
    avatarError.textContent = message
    avatarError.hidden = !message
  }

  function selected(name: string) {
    return form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value
  }

  function previewProfile() {
    nickname.placeholder = fallbackName()
    const displayName = normalizeNickname(nickname.value) || nickname.placeholder
    preview.dataset.profileColor = selected('profile-color') ?? DEFAULT_PROFILE_COLOR
    avatar.update(displayName, draftAvatar)
    removeAvatar.hidden = !draftAvatar
  }

  function setView(next: typeof view) {
    if (view === next) return
    if (!view && next) {
      nickname.value = preferredProfile.nickname
      draftAvatar = preferredProfile.avatar
      for (const input of form.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
        input.checked = input.value === (input.name === 'profile-color' ? preferredProfile.color : preferredTheme)
      }
      updateAvatarError()
      previewProfile()
    } else if (!next) {
      ++avatarRequest
      save.disabled = false
      applyTheme(preferredTheme)
    }
    view = next
    settings.hidden = view !== 'settings'
    wallpaperPicker.hidden = view !== 'wallpapers'
    settingsToggle.setAttribute('aria-expanded', String(view === 'settings'))
    wallpaperToggle.setAttribute('aria-expanded', String(view === 'wallpapers'))
  }

  function setMenuOpen(open: boolean) {
    if (open === (menu.dataset.open === 'true')) return
    const version = ++menuVersion
    if (open) menu.dataset.layoutOpen = ''
    else if (menuPanel.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    menuPanel.inert = !open
    menu.dataset.open = String(open)
    toggle.setAttribute('aria-expanded', String(open))
    if (!open) {
      // Leave room for the closing animation in the narrow header.
      void Promise.allSettled(menuPanel.getAnimations().map((animation) => animation.finished)).then(() => {
        if (version === menuVersion) delete menu.dataset.layoutOpen
      })
    }
  }

  function closeView() {
    setView(null)
    const target = menu.dataset.open === 'true' ? settingsToggle : toggle
    target.focus({ preventScroll: true })
  }

  function dismissRoomMenu() {
    const restoreFocus = settings.contains(document.activeElement) || wallpaperPicker.contains(document.activeElement)
    setView(null)
    setMenuOpen(false)
    if (restoreFocus) toggle.focus({ preventScroll: true })
  }

  toggle.addEventListener('click', () => {
    if (menu.dataset.open === 'true') dismissRoomMenu()
    else {
      setView(null)
      setMenuOpen(true)
    }
  })
  settingsToggle.addEventListener('click', () => {
    if (view === 'settings') closeView()
    else {
      setView('settings')
      content.scrollTop = 0
      settingsClose.focus({ preventScroll: true })
    }
  })
  settingsClose.addEventListener('click', closeView)
  wallpaperToggle.addEventListener('click', () => {
    setView('wallpapers')
    setMenuOpen(false)
    wallpaperPicker.scrollTop = 0
    wallpaperBack.focus({ preventScroll: true })
  })
  wallpaperBack.addEventListener('click', () => {
    setMenuOpen(true)
    setView('settings')
    wallpaperToggle.focus()
  })
  element('chat-wallpaper-close').addEventListener('click', closeView)

  nickname.addEventListener('input', previewProfile)
  form.addEventListener('change', ({ target }) => {
    if (!(target instanceof HTMLInputElement)) return
    if (target.name === 'profile-color') previewProfile()
    if (target.name === 'nrave-theme') applyTheme(target.value)
  })
  element('room-avatar-choose').addEventListener('click', () => file.click())
  removeAvatar.addEventListener('click', () => {
    ++avatarRequest
    draftAvatar = ''
    save.disabled = false
    updateAvatarError()
    previewProfile()
    element('room-avatar-choose').focus({ preventScroll: true })
  })
  file.addEventListener('change', async () => {
    const picked = file.files?.[0]
    file.value = ''
    if (!picked) return
    const request = ++avatarRequest
    save.disabled = true
    updateAvatarError()
    try {
      const result = await prepareRoomAvatar(picked)
      if (request !== avatarRequest) return
      draftAvatar = result
      previewProfile()
    } catch (error) {
      if (request === avatarRequest) updateAvatarError(error instanceof Error ? error.message : 'Не удалось загрузить аватар.')
    } finally {
      if (request === avatarRequest) save.disabled = false
    }
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (save.disabled) return
    preferredProfile = normalizeRoomProfile({ nickname: nickname.value, color: selected('profile-color'), avatar: draftAvatar })
    preferredTheme = applyTheme(selected('nrave-theme') ?? preferredTheme)
    saveRoomProfile(preferredProfile)
    try { localStorage.setItem(themeStorageKey, preferredTheme) } catch { /* Keep the theme for the current room. */ }
    shareProfile(preferredProfile)
    closeView()
  })
  window.addEventListener('storage', (event) => {
    if (event.key !== roomProfileStorageKey && event.key !== nicknameStorageKey && event.key !== null) return
    preferredProfile = readRoomProfile()
    shareProfile(preferredProfile)
  })
  document.addEventListener('click', ({ target }) => {
    if (target instanceof Node && !menu.contains(target) && !settings.contains(target) && !wallpaperPicker.contains(target)) dismissRoomMenu()
  })
  for (const surface of [menu, settings, wallpaperPicker]) {
    surface.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || (!view && menu.dataset.open !== 'true')) return
      event.preventDefault()
      event.stopPropagation()
      if (view) closeView()
      else dismissRoomMenu()
    })
  }
  menuPanel.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('a')) dismissRoomMenu()
  })
  return dismissRoomMenu
}
