const layouts = {
  ru: ['йцукенгшщзхъ', 'фывапролджэё', 'ячсмитьбю'],
  en: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
  symbols: ['1234567890', '@#$%&*-+()_=', `!?.,"'/:;`],
}

export const chatKeyboardMarkup = `<div id="chat-keyboard" class="chat-keyboard" role="group" aria-label="Компактная клавиатура" hidden>
  <div class="chat-keyboard-row chat-keyboard-letters"></div>
  <div class="chat-keyboard-row chat-keyboard-letters"></div>
  <div class="chat-keyboard-row chat-keyboard-letter-controls">
    <button type="button" id="chat-keyboard-shift" aria-label="Заглавные буквы" aria-pressed="false">⇧</button>
    <div class="chat-keyboard-row chat-keyboard-letters"></div>
    <button type="button" id="chat-keyboard-delete" aria-label="Удалить символ">⌫</button>
  </div>
  <div class="chat-keyboard-row chat-keyboard-controls">
    <button type="button" id="chat-keyboard-symbols" aria-label="Цифры и символы">123</button>
    <button type="button" id="chat-keyboard-language" aria-label="Английская раскладка">EN</button>
    <button type="button" class="chat-space-key" aria-label="Пробел">Пробел<span aria-hidden="true">РУ</span></button>
  </div>
</div>`

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

export function bindChatKeyboard(
  panel: HTMLElement, input: HTMLTextAreaElement,
  replaceSelection: (value: string, start?: number, end?: number) => boolean,
) {
  const toggle = panel.querySelector<HTMLButtonElement>('#chat-keyboard-toggle')!
  const keyboard = panel.querySelector<HTMLElement>('#chat-keyboard')!
  const rows = keyboard.querySelectorAll<HTMLElement>('.chat-keyboard-letters')
  const controls = keyboard.querySelector<HTMLElement>('.chat-keyboard-controls')!
  const emoji = panel.querySelector<HTMLButtonElement>('#chat-emoji-toggle')!
  const send = panel.querySelector<HTMLButtonElement>('#chat-send')!
  const shiftKey = keyboard.querySelector<HTMLButtonElement>('#chat-keyboard-shift')!
  const languageKey = keyboard.querySelector<HTMLButtonElement>('#chat-keyboard-language')!
  const symbolsKey = keyboard.querySelector<HTMLButtonElement>('#chat-keyboard-symbols')!
  const eraseKey = keyboard.querySelector<HTMLButtonElement>('#chat-keyboard-delete')!
  const spaceKey = keyboard.querySelector<HTMLButtonElement>('.chat-space-key')!
  const spaceLanguage = spaceKey.querySelector('span')!
  const phone = window.matchMedia('(max-width: 760px) and (orientation: portrait) and (pointer: coarse)')
  let language: 'ru' | 'en' = 'ru'
  let symbols = false
  let shifted = false

  function setShift(active: boolean) {
    shifted = active
    shiftKey.setAttribute('aria-pressed', String(active))
    for (const key of keyboard.querySelectorAll<HTMLButtonElement>('button[data-keyboard-letter]')) {
      const letter = key.dataset.keyboardLetter!
      key.textContent = active ? letter.toUpperCase() : letter
    }
  }

  function renderLayout() {
    const layout = layouts[symbols ? 'symbols' : language]
    rows.forEach((row, index) => {
      row.replaceChildren(...Array.from(layout[index], (character) => {
        const key = document.createElement('button')
        key.type = 'button'
        key.dataset.keyboardLetter = character
        return key
      }))
    })
    spaceLanguage.textContent = language === 'ru' ? 'РУ' : 'EN'
    languageKey.textContent = language === 'ru' ? 'EN' : 'РУ'
    languageKey.setAttribute('aria-label', language === 'ru' ? 'Английская раскладка' : 'Русская раскладка')
    symbolsKey.textContent = symbols ? (language === 'ru' ? 'АБВ' : 'ABC') : '123'
    symbolsKey.setAttribute('aria-label', symbols ? 'Буквы' : 'Цифры и символы')
    shiftKey.disabled = symbols
    setShift(false)
  }

  function setOpen(open: boolean) {
    if (open === !keyboard.hidden) return false
    const returnFocus = document.activeElement === input || keyboard.contains(document.activeElement)
    // Refocus so iOS picks up the new input mode if the system keyboard was already open.
    if (document.activeElement === input) input.blur()
    keyboard.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    if (open) {
      languageKey.before(emoji)
      controls.append(send)
      symbols = false
      renderLayout()
      input.inputMode = 'none'
      input.focus({ preventScroll: true })
    } else {
      keyboard.before(emoji, send)
      input.removeAttribute('inputmode')
      if (returnFocus && !toggle.hidden && !toggle.disabled) toggle.focus({ preventScroll: true })
    }
    return true
  }

  function updateAvailability() {
    toggle.hidden = !phone.matches
    if (toggle.hidden) setOpen(false)
  }

  function keepInputFocus(event: PointerEvent) {
    if (document.activeElement === input) event.preventDefault()
  }

  toggle.addEventListener('pointerdown', keepInputFocus)
  toggle.addEventListener('click', () => setOpen(Boolean(keyboard.hidden)))
  keyboard.addEventListener('pointerdown', keepInputFocus)
  keyboard.addEventListener('click', (event) => {
    const key = event.target
    if (key instanceof HTMLButtonElement && key.hasAttribute('data-keyboard-letter') && replaceSelection(key.textContent!) && shifted) {
      setShift(false)
    }
  })
  spaceKey.addEventListener('click', () => replaceSelection(' '))
  shiftKey.addEventListener('click', () => setShift(!shifted))
  languageKey.addEventListener('click', () => {
    language = language === 'ru' ? 'en' : 'ru'
    symbols = false
    renderLayout()
  })
  symbolsKey.addEventListener('click', () => {
    symbols = !symbols
    renderLayout()
  })
  eraseKey.addEventListener('click', () => {
    const { value, selectionStart, selectionEnd } = input
    if (selectionStart !== selectionEnd) replaceSelection('', selectionStart, selectionEnd)
    else if (selectionStart > 0) {
      const previous = graphemes?.segment(value).containing(selectionStart - 1)?.index
        ?? selectionStart - Array.from(value.slice(0, selectionStart)).at(-1)!.length
      replaceSelection('', previous, selectionEnd)
    }
  })
  document.addEventListener('focusin', ({ target }) => {
    if (target !== input && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && !target.readOnly) setOpen(false)
  })
  phone.addEventListener('change', updateAvailability)
  updateAvailability()

  return {
    close: () => setOpen(false),
    setDisabled(disabled: boolean) {
      toggle.disabled = disabled
      if (disabled) setOpen(false)
    },
  }
}
