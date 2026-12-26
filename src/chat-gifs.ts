import { reactions } from '../shared/chat-media.js'
import type { ChatMediaDraft } from '../shared/chat.js'

const gifs = import.meta.glob<string>('./assets/gifs/*.gif', { eager: true, query: '?url', import: 'default' })
export const localGif = (id: string) => gifs['./assets/gifs/' + id + '.gif']
const key = import.meta.env.VITE_GIPHY_API_KEY?.trim()
type Gif = NonNullable<ChatMediaDraft['gif']>
type Result = {id: string; title: string; images: { fixed_width: {url: string}; fixed_width_small: {url: string} }}

async function request(path: string, params: Record<string, string>, signal: AbortSignal) {
  if (!key) throw new Error('GIPHY')
  const query = new URLSearchParams({api_key: key, ...params})
  const response = await fetch('https://api.giphy.com/v1/gifs' + path + '?' + query, {
    signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
  })
  if (!response.ok) throw new Error('GIPHY')
  return (await response.json()).data
}

function source(url: string) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.giphy.com')) throw new Error('GIPHY')
  return url
}

export async function remoteGif(id: string, signal: AbortSignal) {
  const item: Result = await request('/' + encodeURIComponent(id), {}, signal)
  return source(item.images.fixed_width.url)
}

export function bindGifPicker(picker: HTMLElement, place: () => void, choose: (gif: Gif, url: string) => void) {
  const emojis = document.createElement('div')
  emojis.className = 'chat-emoji-list'
  emojis.append(...picker.childNodes)
  picker.innerHTML = `<div class="chat-tabs">
    <button type="button" aria-pressed="true">Эмодзи</button>
    <button type="button" aria-pressed="false">GIF</button>
    ${key ? '<button type="button" aria-pressed="false">GIPHY</button>' : ''}
  </div>
  <div class="gif-search" hidden>
    <input type="search" placeholder="Поиск GIF" aria-label="Поиск GIF" maxlength="50" autocomplete="off">
    <small role="status"></small>
    <div class="gif-grid"></div>
  </div>`
  picker.append(emojis)
  const tabs = picker.querySelectorAll<HTMLButtonElement>('.chat-tabs button')
  const search = picker.querySelector<HTMLElement>('.gif-search')!
  const input = search.querySelector('input')!
  const status = search.querySelector('small')!
  const grid = search.querySelector<HTMLElement>('.gif-grid')!
  let tab = 0
  let timer = 0
  let controller: AbortController | undefined
  function preview(gif: Gif, url: string, title: string) {
    const button = document.createElement('button')
    button.type = 'button'
    button.title = title
    const img = new Image()
    img.alt = title
    img.referrerPolicy = 'no-referrer'
    img.loading = 'lazy'
    img.src = url
    button.append(img)
    button.onclick = () => choose(gif, url)
    grid.append(button)
  }
  function refresh() {
    window.clearTimeout(timer)
    controller?.abort()
    grid.replaceChildren()
    const query = input.value.trim()
    if (tab === 1) {
      const normalize = (t: string) => t.toLowerCase().replaceAll('ё', 'е')
      for (const [id, title, tags] of reactions) {
        if (normalize(title + ' ' + tags).includes(normalize(query))) preview({kind:'local', id}, localGif(id), title)
      }
      status.textContent = !grid.childElementCount ? 'Ничего не найдено' : query ? 'Результаты' : 'Популярные'
    } else if (tab === 2) {
      status.textContent = 'Powered by GIPHY · Поиск…'
      controller = new AbortController()
      const signal = controller.signal
      timer = window.setTimeout(async () => {
        try {
          const params: Record<string,string> = {limit:'18', rating:'pg-13', lang:'ru'}
          if (query) params.q = input.value
          const results: Result[] = await request(query ? '/search' : '/trending', params, signal)
          if (signal.aborted) return
          for (const item of results) preview({kind:'giphy', id:item.id}, source(item.images.fixed_width_small.url), item.title || 'GIF')
          status.textContent = 'Powered by GIPHY' + (results.length ? '' : ' · Ничего не найдено')
        } catch {
          if (!signal.aborted) status.textContent = 'GIPHY недоступен. Откройте вкладку GIF.'
        }
        place()
      }, 450)
    }
    picker.scrollTop = 0
    place()
  }
  function switchTab(index: number) {
    tab = index
    tabs.forEach((t, i) => t.setAttribute('aria-pressed', String(i === tab)))
    emojis.hidden = tab !== 0
    search.hidden = tab === 0
    input.value = ''
    refresh()
  }
  tabs.forEach((t, i) => t.onclick = () => switchTab(i))
  input.oninput = refresh
  return () => switchTab(0)
}
