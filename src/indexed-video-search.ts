import { parseMediaLink } from '../shared/media-links.js'

const providers = {
  rutube: { label: 'RUTUBE', domain: 'rutube.ru' },
  vk: { label: 'VK Видео', domain: 'vkvideo.ru' },
}

export type IndexedProvider = keyof typeof providers
const engineId = import.meta.env.VITE_NRAVE_VIDEO_SEARCH_ENGINE?.trim()
export const indexedSearchEnabled = typeof engineId === 'string' && /^[\w:-]+$/.test(engineId)

type ElementControl = {
  render(options: { div: string; tag: 'search'; gname: string; attributes: { as_sitesearch: string; linkTarget: string } }): void
}
type SearchResult = { url?: unknown }
type SearchWindow = Window & {
  google?: { search?: { cse?: { element?: ElementControl } } }
  __gcse?: {
    parsetags: 'explicit'
    initializationCallback: () => void
    searchCallbacks: { web: {
      ready: (name: string, query: string, promotions: unknown, results?: SearchResult[]) => void
      rendered: (name: string, query: string, promotions: unknown, results: HTMLElement[]) => void
    } }
  }
}

function resultUrl(value: unknown, provider: IndexedProvider) {
  if (typeof value !== 'string') return null
  try {
    const result = new URL(value)
    const url = result.origin === 'https://www.google.com' && result.pathname === '/url'
      ? result.searchParams.get('q') : result.href
    return parseMediaLink(url).media.provider === provider ? url : null
  } catch {
    return null
  }
}

export function bindIndexedVideoSearch(room: HTMLElement, host: boolean, pick: (url: string, queue: boolean) => void) {
  if (!indexedSearchEnabled) return null
  const page = document.createElement('main')
  page.className = 'indexed-video-search'
  page.hidden = true
  page.innerHTML = `<div class="indexed-search-heading">
    <h1 id="indexed-search-title"></h1>
    <button type="button" class="button secondary">К просмотру</button>
  </div>
  <p id="indexed-search-status" role="status" hidden></p>
  <div id="indexed-rutube" class="indexed-search-results" hidden></div>
  <div id="indexed-vk" class="indexed-search-results" hidden></div>`
  room.after(page)
  const heading = page.querySelector<HTMLElement>('#indexed-search-title')!
  const back = page.querySelector<HTMLButtonElement>('button')!
  const status = page.querySelector<HTMLElement>('#indexed-search-status')!
  const containers = {
    rutube: page.querySelector<HTMLElement>('#indexed-rutube')!,
    vk: page.querySelector<HTMLElement>('#indexed-vk')!,
  }
  const mounted = new Set<IndexedProvider>()
  const matches = new Map<string, (string | null)[]>()
  let active: IndexedProvider | null = null
  let loading: Promise<ElementControl> | null = null

  function close() {
    if (!active) return
    active = null
    page.hidden = true
    room.hidden = false
    room.querySelector<HTMLButtonElement>('#choose-video')?.focus({ preventScroll: true })
  }
  back.addEventListener('click', close)
  page.addEventListener('keydown', (event) => { if (event.key === 'Escape') close() })

  function loadSearch() {
    if (loading) return loading
    const googleWindow = window as SearchWindow
    const script = document.createElement('script')
    loading = new Promise<ElementControl>((resolve, reject) => {
      const fail = () => reject(new Error('Google Search Element is unavailable'))
      const timeout = window.setTimeout(fail, 10_000)
      googleWindow.__gcse = {
        parsetags: 'explicit',
        initializationCallback() {
          window.clearTimeout(timeout)
          const element = googleWindow.google?.search?.cse?.element
          if (element) resolve(element)
          else fail()
        },
        searchCallbacks: { web: {
          ready(name, _query, _promotions, results) {
            const provider = name === 'nrave-rutube' ? 'rutube' : name === 'nrave-vk' ? 'vk' : null
            if (provider) matches.set(name, (results ?? []).map((result) => resultUrl(result.url, provider)))
          },
          rendered(name, _query, _promotions, results) {
            const urls = matches.get(name)
            matches.delete(name)
            if (!urls) return
            results.forEach((result, index) => {
              const url = urls[index]
              if (!url) return
              const actions: [string, boolean][] = host
                ? [['Открыть в комнате', false], ['В очередь', true]] : [['Предложить ведущему', false]]
              for (const [label, queue] of actions) {
                const choose = document.createElement('button')
                choose.className = 'button secondary indexed-search-pick'
                choose.type = 'button'
                choose.textContent = label
                choose.addEventListener('click', () => { close(); pick(url, queue) })
                result.append(choose)
              }
            })
          },
        } },
      }
      script.addEventListener('error', () => { window.clearTimeout(timeout); fail() }, { once: true })
      script.src = `https://cse.google.com/cse.js?cx=${encodeURIComponent(engineId!)}`
      script.async = true
      document.head.append(script)
    }).catch((error) => {
      script.remove()
      loading = null
      throw error
    })
    return loading
  }

  return {
    get open() { return active !== null },
    close,
    async show(provider: IndexedProvider) {
      active = provider
      const { label, domain } = providers[provider]
      heading.textContent = `Найти видео на ${label}`
      for (const key of Object.keys(containers) as IndexedProvider[]) containers[key].hidden = key !== provider
      room.hidden = true
      page.hidden = false
      back.focus({ preventScroll: true })
      status.textContent = 'Подключаем поиск по открытым видео…'
      status.hidden = false
      try {
        const element = await loadSearch()
        if (active !== provider) return
        if (!mounted.has(provider)) {
          element.render({ div: containers[provider].id, tag: 'search', gname: `nrave-${provider}`,
            attributes: { as_sitesearch: domain, linkTarget: '_blank' } })
          mounted.add(provider)
        }
        status.hidden = true
      } catch {
        if (active === provider) status.textContent = 'Поиск временно недоступен. Вернитесь в комнату, чтобы вставить ссылку.'
      }
    },
  }
}
