export const brand = `<a class="brand" href="/" aria-label="NRAVE, главная"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">NRAVE</span></a>`
export const privacyLink = '<a class="privacy-link" href="/privacy" target="_blank" rel="noopener">Конфиденциальность</a>'

export function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

export function header(action: 'privacy' | 'download' = 'privacy') {
  const link = action === 'download'
    ? '<a class="home-download-link" href="/download" target="_blank" rel="noopener" title="Загрузчик видео откроется в новой вкладке"><span class="download-arrow" aria-hidden="true"></span>Загрузчик видео</a>'
    : privacyLink
  return `<header class="site-header"><div class="shell header-inner">${brand}${link}</div></header>`
}

export const youtubeTerms = '<a href="https://www.youtube.com/t/terms" target="_blank" rel="noopener">Условия YouTube</a>'
export const googlePrivacy = '<a href="https://policies.google.com/privacy" target="_blank" rel="noopener">Политика Google</a>'

export function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds))
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)
  return `${hours ? `${hours}:` : ''}${String(minutes).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}
