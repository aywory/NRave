export const cinemaBrand = `<a class="brand cinema-brand" href="/" aria-label="NRAVE, главная">
        <svg width="28" height="24" viewBox="0 0 28 24" fill="rgb(255 217 151 / 84%)" aria-hidden="true">
          <path d="M0 0H7L17 16V0H22V24H15L5 8V24H0Z"/>
          <path d="M24 7L28 12L24 17Z"/>
        </svg>
        NRAVE
      </a>`
export const brand = `<a class="brand" href="/" aria-label="NRAVE, главная"><span class="brand-mark" aria-hidden="true"></span><span class="brand-name">NRAVE</span></a>`
export const privacyLink = '<a class="privacy-link" href="/privacy" target="_blank" rel="noopener">Конфиденциальность</a>'

export function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id) as T
}

export function header(link = privacyLink) {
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
