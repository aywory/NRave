import { cleanupExpiredRooms, handleRoomRequest } from './worker-rooms.js'
import { byteRange } from './byte-range.js'

const ROOM_PAGE = /^\/r\/[A-Za-z0-9_-]{16}\/?$/
const DOWNLOAD_PAGE = /^\/download\/?$/
const LEGACY_ORIGIN = 'https://nrave.epic-mouse-9960.chatgpt.site'
const PUBLIC_HOME = 'https://nrave.onrender.com/'
let nextLegacyCleanup = 0

async function mediaResponse(request, assets, url, type) {
  const range = request.headers.get('Range')
  const asset = await assets.fetch(new Request(url, { method: request.method }))
  if (!asset.ok) return asset
  const headers = new Headers(asset.headers)
  headers.set('Content-Type', type)
  headers.set('Accept-Ranges', 'bytes')
  headers.set('Cache-Control', 'public, max-age=3600')
  if (!range) return new Response(asset.body, { headers })

  const assetLength = Number(asset.headers.get('Content-Length'))
  if (range === 'bytes=0-' && assetLength > 0 && !asset.headers.has('Content-Encoding')) {
    headers.set('Content-Range', `bytes 0-${assetLength - 1}/${assetLength}`)
    return new Response(asset.body, { status: 206, headers })
  }
  const bytes = request.method === 'HEAD' ? null : await asset.arrayBuffer()
  const length = bytes?.byteLength ?? assetLength
  const requested = byteRange(range, length)
  headers.delete('Content-Encoding')
  if (!requested) {
    headers.set('Content-Range', `bytes */${length}`)
    headers.delete('Content-Length')
    return new Response(null, { status: 416, headers })
  }
  const { start, end } = requested
  headers.set('Content-Range', `bytes ${start}-${end}/${length}`)
  headers.set('Content-Length', String(end - start + 1))
  return new Response(bytes?.slice(start, end + 1) ?? null, { status: 206, headers })
}

export default {
  async scheduled(_event, env) {
    await cleanupExpiredRooms(env)
  },
  async fetch(request, env, context) {
    const url = new URL(request.url)
    const isDownload = DOWNLOAD_PAGE.test(url.pathname)
    if (url.origin === LEGACY_ORIGIN) {
      if (env?.DB && context?.waitUntil && Date.now() >= nextLegacyCleanup) {
        nextLegacyCleanup = Date.now() + 60 * 60_000
        context.waitUntil(cleanupExpiredRooms(env))
      }
      if ((url.pathname === '/' || isDownload) && (request.method === 'GET' || request.method === 'HEAD')) {
        const location = isDownload ? new URL('/download' + url.search, PUBLIC_HOME).href : PUBLIC_HOME
        return new Response(null, { status: 307, headers: { Location: location, 'Cache-Control': 'no-store' } })
      }
      if (url.pathname === '/api/rooms' && request.method === 'POST') {
        return Response.json({ error: 'Новые комнаты открываются на nrave.onrender.com. Перейдите на главную страницу.' },
          { status: 409, headers: { 'Cache-Control': 'no-store' } })
      }
    }
    if (url.pathname.startsWith('/api/')) return handleRoomRequest(request, env, url, context)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    const isPage = url.pathname === '/' || url.pathname === '/privacy' || isDownload || ROOM_PAGE.test(url.pathname)
    if (isPage) url.pathname = '/'
    const media = url.pathname.match(/^\/demo\.(mp4|webm)$/)
    if (media) url.pathname = `/media${url.pathname}`
    const asset = media ? await mediaResponse(request, env.ASSETS, url, `video/${media[1]}`)
      : await env.ASSETS.fetch(new Request(url, request))
    const response = new Response(asset.body, asset)
    response.headers.set('X-Content-Type-Options', 'nosniff')
    response.headers.set('X-Robots-Tag', 'noindex, nofollow')
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    if (isPage) response.headers.set('Cache-Control', 'no-store')
    if (url.pathname.startsWith('/assets/')) response.headers.set('Cache-Control', 'public, max-age=31536000, immutable')
    return response
  },
}
