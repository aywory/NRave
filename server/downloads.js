import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { MediaError } from '../shared/media-links.js'
import { inspectProviderDownload, muxProviderStream } from './download-sources.js'
import { readJson, sendJson } from './http-json.js'

const INSPECT = '/api/download/inspect'
const STREAM_FILE = /^\/api\/download\/file\/([A-Za-z0-9_-]{22})\/(\d{1,3})$/
const DOWNLOAD_LIFETIME = 15 * 60_000
const MAX_PREPARED = 128
const MAX_ACTIVE_REQUESTS = 10
const MAX_ACTIVE_STREAMS = 2
const MAX_STREAM_BYTES = 4 * 1024 ** 3

function fileStream(response, title, height, signal) {
  const suffix = height ? `-${height}p` : ''
  const name = `${title.replace(/[<>:"|?*]/g, ' ')}${suffix}.mp4`
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)
  let size = 0
  return new WritableStream({
    async write(chunk) {
      signal.throwIfAborted()
      size += chunk.byteLength
      if (size > MAX_STREAM_BYTES) throw new MediaError('Файл оказался больше 4 ГиБ. Выберите меньшее качество.', 413)
      if (!response.headersSent) response.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Disposition': `attachment; filename="nrave${suffix}.mp4"; filename*=UTF-8''${encoded}`,
        'Cache-Control': 'no-store',
      })
      if (!response.write(chunk)) await once(response, 'drain', { signal })
    },
    close() { response.end() },
    abort() { if (response.headersSent) response.destroy() },
  })
}

export function createDownloadService(allowOrigin, request = fetch) {
  const prepared = new Map()
  const active = new Set()
  let streams = 0

  function remember(info) {
    const now = Date.now()
    for (const [token, download] of prepared) if (download.expires <= now) prepared.delete(token)
    if (prepared.size >= MAX_PREPARED) prepared.delete(prepared.keys().next().value)
    const token = randomBytes(16).toString('base64url')
    prepared.set(token, { ...info, expires: now + DOWNLOAD_LIFETIME })
    return token
  }

  async function handle(requestIn, response, path) {
    const file = path.match(STREAM_FILE)
    if (path !== INSPECT && !file) return sendJson(response, 404, { error: 'Ссылка для скачивания не найдена.' })
    if (requestIn.method !== (file ? 'GET' : 'POST')) {
      response.setHeader('Allow', file ? 'GET' : 'POST')
      return sendJson(response, 405, { error: 'Этот способ запроса не поддерживается.' })
    }
    if (!file && !allowOrigin(requestIn.headers.origin)) return sendJson(response, 403, { error: 'Откройте вкладку скачивания в NRAVE.' })
    if (active.size >= MAX_ACTIVE_REQUESTS || (file && streams >= MAX_ACTIVE_STREAMS)) {
      return sendJson(response, 429, { error: 'Скачивания сейчас заняты. Повторите попытку позже.' })
    }

    const controller = new AbortController()
    const { signal } = controller
    const disconnect = () => { if (!response.writableEnded) controller.abort() }
    response.once('close', disconnect)
    active.add(controller)
    if (file) streams += 1
    try {
      if (!file) {
        const info = await inspectProviderDownload((await readJson(requestIn))?.url, request, signal)
        signal.throwIfAborted()
        if (info.variants.every(({ href }) => href)) return sendJson(response, 200, info)
        const token = remember(info)
        return sendJson(response, 200, {
          provider: info.provider,
          title: info.title,
          variants: info.variants.map(({ height, width }, index) => ({ height, width, href: `/api/download/file/${token}/${index}` })),
        })
      }
      const download = prepared.get(file[1])
      if (!download || download.expires <= Date.now()) {
        prepared.delete(file[1])
        return sendJson(response, 404, { error: 'Срок ссылки истёк. Проверьте ссылку на ролик ещё раз.' })
      }
      const variant = download.variants[Number(file[2])]
      if (!variant) return sendJson(response, 404, { error: 'Это качество отсутствует в списке.' })
      await muxProviderStream(download.provider, variant, request, fileStream(response, download.title, variant.height, signal), signal)
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent || signal.aborted) response.destroy()
      else if (error instanceof MediaError) sendJson(response, error.status, { error: error.message })
      else sendJson(response, 502, { error: 'Не удалось получить видео. Попробуйте ещё раз или выберите другое качество.' })
    } finally {
      response.off('close', disconnect)
      active.delete(controller)
      if (file) streams -= 1
    }
  }

  function close() {
    for (const controller of active) controller.abort()
    prepared.clear()
  }

  return { handle, close }
}
