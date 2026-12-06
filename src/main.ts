import { roomPagePath } from './room-link.js'
import { applySavedTheme } from './theme.js'
import './style.css'

const app = document.querySelector<HTMLDivElement>('#app')!
applySavedTheme()

const route = location.pathname.match(roomPagePath)
if (route) {
  window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).has('invite')) location.reload()
  })
  void import('./pages/room.js').then(({ enterRoom }) => enterRoom(app, route[1]))
} else if (location.pathname === '/privacy') {
  void import('./pages/privacy.js').then(({ showPrivacy }) => showPrivacy(app))
} else if (/^\/download\/?$/.test(location.pathname)) {
  void import('./pages/download.js').then(({ showDownload }) => showDownload(app))
} else {
  void import('./pages/home.js').then(({ showHome }) => {
    showHome(app)
    const root = document.documentElement
    if (root.dataset.appLaunch !== 'intro') return
    const launch = document.querySelector<HTMLElement>('#launch-screen')!
    // Resolve the visible starting frame before fading it over the ready home page.
    launch.getBoundingClientRect()
    launch.addEventListener('transitionend', () => {
      delete root.dataset.appLaunch
      root.removeAttribute('data-android-launch')
    }, { once: true })
    root.dataset.appLaunch = 'leaving'
  })
}
