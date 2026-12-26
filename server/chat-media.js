import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import sharp from 'sharp'
import { CHAT_STORAGE_LIMIT, GIF_LIMIT, IMAGE_LIMIT, MAX_ATTACHMENTS } from '../shared/chat-media.js'
import { activeConnection, roleOf } from './room-state.js'
import { sendJson } from './http-json.js'

export const CHAT_MEDIA_ROUTE = /^\/api\/rooms\/([A-Za-z0-9_-]{16})\/images(?:\/([a-f0-9-]{36}))?$/
const lifetime = 5 * 60_000
const key = (room, id) => room.id + '/images/' + id
const files = room => room.chat.messages.flatMap(entry => entry.attachments ?? []).filter(item => item.kind === 'file')

async function optimize(bytes) {
  const gif = bytes.toString('latin1', 0, 3) === 'GIF'
  const photo = bytes[0] === 255 && bytes[1] === 216 || bytes.readUInt32BE(0) === 0x89504e47
    || bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
  if (!gif && !photo) throw new Error('format')
  const image = sharp(bytes, { animated: gif, limitInputPixels: 48_000_000, failOn: 'warning' })
  const info = await image.metadata()
  if (gif) {
    if (info.format !== 'gif' || info.pages > 500 || info.width > 4096 || (info.pageHeight ?? info.height) > 4096) throw new Error('gif')
    return { format: 'gif', buffer: await image.gif({ loop: 0, effort: 1 }).toBuffer() }
  }
  if (!['jpeg', 'png', 'webp'].includes(info.format) || info.pages > 1) throw new Error('photo')
  // Keep the full resolution and strip metadata. Avoid a large lossless WebP workspace on Render.
  image.autoOrient()
  const large = info.width * info.height > 8_000_000
  const wide = Math.max(info.width, info.height) > 16383
  if (wide || (large && info.format === 'png')) {
    const buffer = await image.clone().png().toBuffer()
    if (wide || buffer.length <= IMAGE_LIMIT) return { format: 'png', buffer }
  } else if (!large) {
    const buffer = await image.clone().webp({ lossless: true, effort: 2 }).toBuffer()
    if (buffer.length <= IMAGE_LIMIT) return { format: 'webp', buffer }
  }
  // Large photos can exceed the upload quota after lossless conversion.
  for (const quality of [96, 90]) {
    const buffer = await image.clone().webp({ quality, smartSubsample: true }).toBuffer()
    if (buffer.length <= IMAGE_LIMIT || quality === 90) return { format: 'webp', buffer }
  }
}

export function createChatMedia(bucket, getRoom, report) {
  const drafts = new Map()
  const busy = new Set()
  function discard(room, items) {
    const keys = items.filter(item => item.kind === 'file').map(item => key(room, item.id))
    return bucket.delete(keys)
  }
  function cleanup(room, now = Date.now()) {
    const jobs = []
    for (const [id, draft] of drafts) {
      if (room ? draft.room !== room : draft.expires > now) continue
      drafts.delete(id)
      jobs.push(discard(draft.room, [draft.file]))
    }
    if (room) jobs.push(discard(room, files(room)))
    return Promise.all(jobs)
  }
  function resolve(room, role, ids) {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_ATTACHMENTS || new Set(ids).size !== ids.length) return null
    const result = []
    for (const id of ids) {
      const draft = drafts.get(id)
      if (draft?.room !== room || draft.role !== role || draft.expires <= Date.now()) return null
      result.push(draft.file)
    }
    return result
  }
  function commit(room, result) {
    if (!result?.update) return
    for (const item of result.update.entry.attachments ?? []) if (item.kind === 'file') drafts.delete(item.id)
    if (result.evicted) void discard(room, result.evicted).catch(report)
  }
  async function handle(req, res, [, roomId, id], session) {
    const room = getRoom(roomId)
    const role = room && roleOf(room, session)
    const fail = (code, error) => sendJson(res, code, {error})
    if (!role) return fail(403, 'Нет доступа к комнате.')
    if (id && ['GET', 'HEAD'].includes(req.method)) {
      const item = files(room).find(item => item.id === id)
      if (!item || !bucket.head(key(room, id))) return fail(404, 'Файл недоступен.')
      res.writeHead(200, {
        'Content-Type': 'image/' + item.format, 'Content-Length': item.size,
        'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff',
      })
      if (req.method === 'HEAD') return res.end()
      return pipeline(Readable.fromWeb(bucket.get(key(room, id)).body), res).catch(error => {
        if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' && !res.destroyed) report(error)
      })
    }
    const authorized = () => getRoom(roomId) === room && roleOf(room, session) === role
      && activeConnection(room, role, req.headers['x-nrave-connection'])
    if (!authorized()) return fail(409, 'Вернитесь в активную вкладку комнаты.')
    if (req.method === 'DELETE' && id) {
      const items = resolve(room, role, [id])
      if (items) {
        drafts.delete(id)
        await discard(room, items)
      }
      return res.writeHead(204).end()
    }
    if (req.method !== 'POST' || id) return fail(405, 'Недоступное действие.')
    const size = Number(req.headers['content-length'])
    if (!Number.isSafeInteger(size) || size < 12 || size > GIF_LIMIT) return fail(413, 'Фото до 10 МБ, GIF до 20 МБ.')
    if (busy.has(room) || busy.size >= 2) return fail(429, 'Сейчас загружается другой файл. Повторите отправку.')
    busy.add(room)
    const timer = setTimeout(() => req.destroy(), 60_000).unref()
    let upload
    try {
      const staged = [...drafts.values()].filter(d => d.room === room)
      if (staged.filter(d => d.role === role).length >= MAX_ATTACHMENTS) return fail(429, 'Слишком много вложений. Повторите через 5 минут.')
      const used = [...files(room), ...staged.map(d => d.file)].reduce((sum, file) => sum + file.size, 0)
      const bytes = Buffer.alloc(size)
      let offset = 0
      for await (const chunk of req) {
        if (offset + chunk.length > size) return fail(413, 'Превышен размер загрузки.')
        offset += chunk.copy(bytes, offset)
      }
      if (offset !== size || size > IMAGE_LIMIT && bytes.toString('latin1', 0, 3) !== 'GIF') return fail(413, 'Фото до 10 МБ, GIF до 20 МБ.')
      let image
      try { image = await optimize(bytes) }
      catch { return fail(422, 'Не удалось прочитать изображение. Выберите JPG, PNG, статичный WebP или GIF меньшего размера.') }
      const file = {kind: 'file', id: randomUUID(), format: image.format, size: image.buffer.length}
      if (file.size > (image.format === 'gif' ? GIF_LIMIT : IMAGE_LIMIT)) return fail(413, 'После обработки файл слишком большой.')
      if (used + file.size > CHAT_STORAGE_LIMIT) return fail(413, 'Лимит чата — 200 МБ. Отправьте файл поменьше или попробуйте позже.')
      if (!authorized() || res.destroyed) return fail(409, 'Комната недоступна.')
      const path = key(room, file.id)
      upload = await bucket.createMultipartUpload(path, file.size)
      if (!upload) return fail(507, 'Недостаточно места для вложения.')
      const part = await upload.uploadPart(1, image.buffer)
      await upload.complete([part])
      if (!authorized() || res.destroyed) {
        await bucket.delete(path)
        return fail(409, 'Комната недоступна.')
      }
      drafts.set(file.id, { room, role, file, expires: Date.now() + lifetime })
      return sendJson(res, 200, { id: file.id })
    } finally {
      clearTimeout(timer)
      busy.delete(room)
      await upload?.abort()
    }
  }
  return { handle, resolve, commit, cleanup }
}
