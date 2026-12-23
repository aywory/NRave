import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRoomService } from './rooms.js'
import { openRoomStorage } from './room-storage.js'
import { createVideoTitleLookup, youtubeMetadataLookup } from './media.js'
import { byteRange } from './byte-range.js'
import { createDownloadService } from './downloads.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const roomPage = /^\/r\/[A-Za-z0-9_-]{16}\/?$/
const assetPath = /^\/assets\/[\w.-]+\.(?:js|css|webp)$/
const installAssets = new Set(['/manifest.webmanifest', '/apple-touch-icon.png', '/nrave-icon-192.png', '/nrave-icon-512.png'])
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
}

function sendMedia(request, response, bytes, contentType) {
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  }
  const range = request.headers.range
  if (!range) {
    response.writeHead(200, { ...headers, 'Content-Length': bytes.length })
    response.end(request.method === 'HEAD' ? undefined : bytes)
    return
  }

  const requested = byteRange(range, bytes.length)
  if (!requested) {
    response.writeHead(416, { ...headers, 'Content-Range': `bytes */${bytes.length}` })
    response.end()
    return
  }

  const { start, end } = requested
  const content = bytes.subarray(start, end + 1)
  response.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
    'Content-Length': content.length,
  })
  response.end(request.method === 'HEAD' ? undefined : content)
}

function sendFile(request, response, path, bytes) {
  const cacheControl = path === '/index.html' ? 'no-store' : 'no-cache'
  response.writeHead(200, {
    'Content-Type': mimeTypes[extname(path)],
    'Content-Length': bytes.length,
    'Cache-Control': assetPath.test(path) ? 'public, max-age=31536000, immutable' : cacheControl,
  })
  response.end(request.method === 'HEAD' ? undefined : bytes)
}

export async function startServer({
  host = '127.0.0.1', port = 4173, dev = false, publicOrigin,
  youtubeApiKey = process.env.NRAVE_YOUTUBE_API_KEY, youtubeRequest, downloadRequest,
  videoTitleRequest, dataDirectory, reportMetrics,
} = {}) {
  const assetRoot = join(root, dev ? 'public' : 'dist')
  const [webm, mp4, poster, index] = await Promise.all([
    readFile(join(assetRoot, 'demo.webm')),
    readFile(join(assetRoot, 'demo.mp4')),
    readFile(join(assetRoot, 'demo-poster.webp')),
    readFile(join(root, dev ? 'index.html' : 'dist/index.html')),
  ])
  let origin
  let vite
  const allowedOrigins = new Set()
  const rooms = createRoomService((value) => allowedOrigins.has(value), youtubeMetadataLookup(youtubeApiKey, youtubeRequest),
    createVideoTitleLookup(videoTitleRequest, { coalesce: true }), await openRoomStorage(dataDirectory), reportMetrics)
  const downloads = createDownloadService((value) => allowedOrigins.has(value), downloadRequest)

  async function respond(request, response) {
    const path = new URL(request.url, 'http://localhost').pathname
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('X-Robots-Tag', 'noindex, nofollow')
    response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    if (path.startsWith('/api/download/')) return downloads.handle(request, response, path)
    if (path.startsWith('/api/')) return rooms.handleApi(request, response, path)
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }

    if (path === '/demo.webm') return sendMedia(request, response, webm, mimeTypes['.webm'])
    if (path === '/demo.mp4') return sendMedia(request, response, mp4, mimeTypes['.mp4'])
    if (path === '/demo-poster.webp') return sendFile(request, response, path, poster)
    if (path === '/' || path === '/privacy' || /^\/download\/?$/.test(path) || roomPage.test(path)) {
      const html = vite ? Buffer.from(await vite.transformIndexHtml(path, index.toString('utf8'))) : index
      return sendFile(request, response, '/index.html', html)
    }
    const installAsset = installAssets.has(path)
    if (installAsset || path === '/nrave-extension.zip' || (!vite && assetPath.test(path))) {
      try {
        const directory = installAsset ? assetRoot : join(root, 'dist')
        const asset = await readFile(join(directory, path.slice(1)))
        return sendFile(request, response, path, asset)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    if (vite) {
      vite.middlewares(request, response, () => response.writeHead(404).end())
      return
    }
    response.writeHead(404).end()
  }

  const preconnections = new Set()
  const server = createServer((request, response) => {
    preconnections.delete(request.socket)
    respond(request, response).catch((error) => {
      console.error('Ошибка запроса NRAVE.', error.message)
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
  server.on('connection', (socket) => {
    preconnections.add(socket)
    socket.once('close', () => preconnections.delete(socket))
  })

  if (dev) {
    const { createServer: createViteServer } = await import('vite')
    vite = await createViteServer({ root, appType: 'custom', server: { middlewareMode: true, hmr: { server } } })
  }
  server.on('upgrade', (request, socket, head) => {
    preconnections.delete(socket)
    if (request.url?.startsWith('/api/')) rooms.upgrade(request, socket, head)
    else if (!vite) socket.destroy()
  })

  async function close() {
    downloads.close()
    const closeHttp = async () => {
      await vite?.close()
      if (server.listening) await new Promise((done) => {
        server.close(done)
        // Browser preconnects have no HTTP request and can otherwise hold up a restart.
        for (const socket of preconnections) socket.destroy()
      })
    }
    await Promise.all([rooms.close(), closeHttp()])
  }

  try {
    await new Promise((done, fail) => {
      server.once('error', fail)
      server.listen(port, host, () => {
        server.off('error', fail)
        done()
      })
    })
    const localHost = host.includes(':') ? `[${host}]` : host
    origin = publicOrigin ? new URL(publicOrigin).origin : `http://${localHost}:${server.address().port}`
    allowedOrigins.add(origin)
    if (!publicOrigin && host === '127.0.0.1') allowedOrigins.add(`http://localhost:${server.address().port}`)
  } catch (error) {
    await close()
    throw error
  }

  return { origin, close }
}

export async function runServer() {
  const onRender = process.env.RENDER === 'true'
  const app = await startServer({
    dev: process.argv.includes('--dev'),
    dataDirectory: process.env.NRAVE_DATA_DIR,
    reportMetrics: process.env.NRAVE_METRICS === '1' ? (stats) => console.log('NRAVE playback', JSON.stringify(stats)) : undefined,
    host: process.env.NRAVE_HOST ?? (onRender ? '0.0.0.0' : undefined),
    port: Number(process.env.NRAVE_PORT ?? (onRender ? process.env.PORT : undefined) ?? 4173),
    publicOrigin: process.env.NRAVE_ORIGIN ?? (onRender ? process.env.RENDER_EXTERNAL_URL : undefined),
  })
  console.log(`NRAVE: ${app.origin}`)
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await app.close()
      process.exit(0)
    })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runServer()
}
