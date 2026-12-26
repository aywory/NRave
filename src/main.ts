import { roomPagePath } from './room-link.js'
import './style.css'

const app = document.querySelector<HTMLDivElement>('#app')!

const route = location.pathname.match(roomPagePath)
if (route) {
  window.addEventListener('hashchange', () => {
    if (new URLSearchParams(location.hash.slice(1)).has('invite')) location.reload()
  })
  void import('./pages/room.js').then(({ enterRoom }) => enterRoom(app, route[1]))
} else if (location.pathname === '/' && location.search === '?settings') {
  void import('./profile-page.js').then(({ showProfile }) => showProfile(app))
} else if (location.pathname === '/privacy') {
  void import('./pages/privacy.js').then(({ showPrivacy }) => showPrivacy(app))
} else {
  void import('./pages/home.js').then(({ showHome }) => showHome(app))
}
