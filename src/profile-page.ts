import { bindEditor, profileMarkup } from './room-settings.js'
import { chatDelayKey, chatDelays, readChatDelay, saveChatDelay } from './room-preferences.js'
import { element, privacyLink } from './site-shell.js'
import { readVideoFit, saveVideoFit, videoFitKey } from './video-fit.js'
import './profile-page.css'

function icon(path: string) {
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`
}

const panels = [
  ['profile', 'Профиль', 'M7 8a5 5 0 1 0 10 0 5 5 0 1 0-10 0M3 22a9 9 0 0 1 18 0'],
  ['video', 'Отображение видео', 'M4 3h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM10 7l5 3-5 3ZM12 18v3m-4 0h8'],
  ['chat', 'Чат', 'M4 17a9.5 9.5 0 1 1 4 3l-6 2Z'],
]

export function showProfile(app: HTMLElement) {
  document.title = 'Настройки — NRAVE'
  app.className = 'profile-page'
  app.innerHTML = `<main id="room-settings" aria-labelledby="room-settings-title">
    <header><h1 id="room-settings-title">Настройки</h1>
      <button id="room-settings-close" aria-label="Закрыть настройки">${icon('M5 5l14 14M19 5 5 19')}</button>
    </header>
    <form id="room-settings-form">
      <div id="room-settings-content">
        <nav aria-label="Разделы настроек">
          ${panels.map(([key, title, path]) => `<button type="button" data-panel="${key}" aria-controls="prefs-${key}">${icon(path)}${title}</button>`).join('')}
          ${privacyLink}
        </nav>
        <section id="prefs-profile"><h2>Профиль</h2>${profileMarkup()}</section>
        <section id="prefs-video" hidden>
          <h2>Отображение видео</h2>
          <div class="still" aria-hidden="true"></div>
          <div class="fit-options" role="radiogroup" aria-label="Отображение видео">
            <label><input class="sr-only" type="radio" name="video-fit" value="cover">Заполнить экран</label>
            <label><input class="sr-only" type="radio" name="video-fit" value="contain">Показать целиком</label>
          </div>
          <p>При заполнении края кадра могут обрезаться. При показе целиком по бокам или сверху и снизу могут появиться полосы.</p>
        </section>
        <section id="prefs-chat" hidden>
          <h2>Чат</h2>
          <label class="chat-delay">Скрывать чат
            <select id="chat-delay">${chatDelays.map(n => `<option value="${n}">${n === 'instant' ? 'Сразу' : n === 0 ? 'Не скрывать' : n === 60 ? 'Через минуту' : 'Через ' + n + ' секунд'}</option>`).join('')}</select>
          </label>
          <p id="delay-hint"></p>
          <div class="still sample">
            <div class="sample-message"><strong></strong>Смотрим вместе?</div>
            <div class="sample-composer"><span>Написать сообщение</span>${icon('M2 11 22 2l-9 20-3-8zM10 14 22 2')}</div>
            <button id="sample-toggle" type="button">Свернуть</button>
          </div>
        </section>
      </div>
      <footer><span id="settings-feedback" role="status"></span>
        <button id="settings-cancel" type="button">Отмена</button>
        <button id="room-settings-save" type="submit">Сохранить</button>
      </footer>
    </form>
  </main>`
  const form = element<HTMLFormElement>('room-settings-form')
  const feedback = element('settings-feedback')
  const delay = element<HTMLSelectElement>('chat-delay')
  const sample = element('prefs-chat')
  const toggle = element('sample-toggle')
  const preview = element('room-profile-preview')
  const nickname = element<HTMLInputElement>('room-nickname')
  const editor = bindEditor(() => 'Зритель', () => {}, profileSaved => {
    const fitSaved = saveVideoFit(form.querySelector<HTMLInputElement>('input[value="contain"]')!.checked ? 'contain' : 'cover')
    const delaySaved = saveChatDelay(chatDelays.find(n => String(n) === delay.value) ?? 'instant')
    feedback.classList.toggle('saved', profileSaved && fitSaved && delaySaved)
    feedback.textContent = profileSaved && fitSaved && delaySaved
      ? 'Настройки сохранены' : 'Не все настройки сохранены. Проверь доступ к хранилищу браузера.'
  })
  element('room-avatar-choose').insertAdjacentHTML('afterbegin', icon('M3 6h4l2-3h6l2 3h4v14H3ZM8 13a4 4 0 1 0 8 0 4 4 0 1 0-8 0'))
  form.querySelector('.privacy-link')!.insertAdjacentHTML('afterbegin', icon('M12 2 3 6v5q0 7 9 11 9-4 9-11V6ZM8 12l3 3 5-6'))

  let timer = 0
  function showSample(folded = delay.value === 'instant') {
    clearTimeout(timer)
    const instant = delay.value === 'instant'
    const seconds = instant ? 0 : Number(delay.value)
    sample.classList.toggle('folded', folded)
    toggle.hidden = seconds === 0
    toggle.textContent = folded ? 'Развернуть' : 'Свернуть'
    element('delay-hint').textContent = instant
      ? 'Наведи курсор на самолётик, чтобы открыть чат. Уведи курсор с чата, чтобы сразу его свернуть.'
      : seconds ? 'При бездействии чат свернётся в самолётик. Наведи на него курсор, чтобы прочитать сообщения.'
      : 'Сообщения и строка ввода всегда видны поверх видео.'
    if (!sample.hidden && seconds && !folded) timer = window.setTimeout(() => showSample(true), seconds * 1000)
  }

  const buttons = [...form.querySelectorAll<HTMLButtonElement>('[data-panel]')]
  function selectPanel(selected: HTMLButtonElement) {
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button === selected))
      element('prefs-' + button.dataset.panel).hidden = button !== selected
    }
    sample.querySelector('strong')!.textContent = nickname.value.trim() || nickname.placeholder
    sample.dataset.profileColor = preview.dataset.profileColor
    showSample()
  }
  const restoreFit = () => { form.querySelector<HTMLInputElement>(`input[value="${readVideoFit()}"]`)!.checked = true }
  function restore() {
    editor.setView(null)
    editor.setView('settings')
    restoreFit()
    delay.value = String(readChatDelay())
    selectPanel(buttons.find(button => button.getAttribute('aria-pressed') === 'true') ?? buttons[0])
    feedback.textContent = ''
  }

  for (const button of buttons) button.addEventListener('click', () => selectPanel(button))
  toggle.addEventListener('click', () => showSample(!sample.classList.contains('folded')))
  sample.querySelector('.sample-composer')!.addEventListener('pointerenter', () => showSample(false))
  sample.querySelector('.sample')!.addEventListener('pointerleave', () => {
    if (delay.value === 'instant') showSample(true)
  })
  delay.addEventListener('change', () => showSample())
  form.addEventListener('input', () => { feedback.textContent = '' })
  element('settings-cancel').addEventListener('click', restore)
  editor.settingsClose.addEventListener('click', () => window.close())
  window.addEventListener('storage', event => {
    if (event.key === videoFitKey || !event.key) restoreFit()
    if (event.key === chatDelayKey || !event.key) {
      delay.value = String(readChatDelay())
      showSample()
    }
  })
  restore()
}
