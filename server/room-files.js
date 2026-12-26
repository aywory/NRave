import { MAX_DURATION } from '../shared/playback.js'
import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_MIB, UPLOAD_PART_BYTES, uploadedVideoTitle, videoFileType } from '../shared/uploads.js'
import { byteRange } from './byte-range.js'
import { INACTIVE_TAB, activeConnection, changeSource, roleOf } from './room-state.js'
import { VIDEO_QUEUE_LIMIT } from '../shared/video-queue.js'
import { cancelRoomUpload, queueUploadedFile } from './video-queue.js'

const UPLOAD_ID = /^[a-f0-9]{32}$/
const FILE_PREFIX = 'room-video/'
const FILE_MISSING = { error: 'Файл недоступен в этой комнате.' }
const UPLOAD_MISSING = { error: 'Эта загрузка уже завершена или отменена. Выберите файл ещё раз.' }
const REQUEST_LIMIT = 16 * 1024
const MAX_ACTIVE_UPLOADS = 4
const UPLOAD_BUSY = { error: 'Другие части видео ещё обрабатываются. Повторите попытку чуть позже.' }
const STORAGE_BUSY = { error: 'Временное хранилище NRAVE заполнено. Попробуйте позже.' }

export const ROOM_FILE_ROUTE = /^\/api\/rooms\/([A-Za-z0-9_-]{16})\/(?:uploads(?:\/([a-f0-9]{32})(?:\/([1-9]\d{0,2}))?)?|file\/([a-f0-9]{32}))$/

function json(status, body) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

function newStorageKey(room) {
  return FILE_PREFIX + room.expiresAt + '/' + room.id + '/' + crypto.randomUUID()
}

async function discard(bucket, action) {
  try {
    await action(bucket)
    return true
  } catch (error) {
    console.error('NRAVE file cleanup failed', error.message)
    return false
  }
}

export async function discardRoomFiles(bucket, room) {
  if (!bucket || !room) return true
  const { upload, file } = room
  const keys = (room.videoQueue ?? []).flatMap(item => item.file ? [item.file.key] : [])
  let aborted = true
  if (upload) {
    aborted = await discard(bucket, (store) => store.resumeMultipartUpload(upload.key, upload.storageId).abort())
    keys.push(upload.key)
  }
  if (file) keys.push(file.key)
  const deleted = !keys.length || await discard(bucket, (store) => store.delete(keys))
  return aborted && deleted
}

export async function sweepExpiredFiles(bucket, now, removedRooms) {
  if (!bucket) return
  // Complete files can be found even when the room record or the original cleanup request is gone.
  await discard(bucket, async (store) => {
    let cursor
    do {
      const page = await store.list({ prefix: FILE_PREFIX, limit: 100, cursor })
      const keys = page.objects.map(({ key }) => key).filter((key) =>
        /^room-video\/\d+\//.test(key) && Number(key.split('/')[1]) <= now)
      if (keys.length) await store.delete(keys)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
  })
  // R2 also automatically aborts abandoned multipart uploads.
  const pending = removedRooms.filter((room) => room.upload)
  for (let index = 0; index < pending.length; index += 10) {
    await Promise.all(pending.slice(index, index + 10).map(({ upload }) => discardRoomFiles(bucket, { upload })))
  }
}

async function readBytes(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const bytes = new Uint8Array(limit)
  let written = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return bytes.subarray(0, written)
      if (written + value.byteLength > limit) {
        await reader.cancel()
        return null
      }
      bytes.set(value, written)
      written += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
}

async function readFileJson(request) {
  try {
    const bytes = await readBytes(request, REQUEST_LIMIT)
    return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null
  } catch {
    return null
  }
}

function hasContainerHeader(bytes, type) {
  const header = bytes.subarray(0, 4096)
  if (header.length < 8) return false
  if (type === 'video/webm') {
    return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3
      && new TextDecoder().decode(header).includes('webm')
  }
  const boxes = new DataView(header.buffer, header.byteOffset, header.byteLength)
  for (let offset = 0; offset + 8 <= header.length;) {
    const size = boxes.getUint32(offset)
    if (boxes.getUint32(offset + 4) === 0x66747970) return size >= 12 && size <= bytes.length - offset
    if (size < 8) break
    offset += size
  }
  return false
}

async function readVideo(request, bucket, file) {
  const header = request.headers.get('Range')
  const range = header ? byteRange(header, file.size) : null
  const headers = {
    'Content-Type': file.type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  }
  if (header && !range) {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': 'bytes */' + file.size } })
  }
  const length = range ? range.end - range.start + 1 : file.size
  if (range) headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + file.size
  headers['Content-Length'] = String(length)
  const head = request.method === 'HEAD'
  const object = head ? await bucket.head(file.key) : await bucket.get(file.key, range ? { range: { offset: range.start, length } } : undefined)
  if (!object) return json(404, FILE_MISSING)
  return new Response(head ? null : object.body, { status: range ? 206 : 200, headers })
}

function hasFile(room, id) {
  return room.file?.id === id || room.videoQueue?.some(item => item.file?.id === id)
}

async function beginUpload(request, bucket, initial, apply, createUpload) {
  const input = await readFileJson(request)
  const type = typeof input?.name === 'string' && videoFileType(input.name)
  if (!type) return json(415, { error: 'Выберите видео в формате MP4 или WebM.' })
  if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_UPLOAD_BYTES) {
    return json(413, { error: 'Выберите непустой файл до ' + UPLOAD_LIMIT_MIB + ' МиБ.' })
  }
  const position = input.position ?? 0
  if (!Number.isFinite(position) || position < 0 || position > MAX_DURATION) {
    return json(422, { error: 'Сохранённая позиция недоступна.' })
  }
  if (typeof input.id !== 'string' || !UPLOAD_ID.test(input.id)) return json(400, { error: 'Некорректная загрузка.' })
  const queued = input.queued === true
  const matchesUpload = (upload) => upload?.id === input.id && upload.size === input.size
    && Boolean(upload.queued) === queued && upload.type === type && (upload.position ?? 0) === position
  if (matchesUpload(initial.upload)) {
    return json(200, { id: input.id })
  }
  if (hasFile(initial, input.id) || initial.upload?.id === input.id) return json(409, UPLOAD_MISSING)
  if (queued && initial.videoQueue.length >= VIDEO_QUEUE_LIMIT) return json(409, { error: 'Очередь заполнена.' })
  const title = uploadedVideoTitle(input.name)
  const key = newStorageKey(initial)
  const created = await createUpload(key, input.size, type)
  if (!created) return json(507, STORAGE_BUSY)
  const upload = { id: input.id, key, storageId: created.uploadId, title, type, size: input.size, position, queued }
  let accepted
  try {
    if (request.signal.aborted) return json(409, UPLOAD_MISSING)
    const result = await apply((room) => {
      if (hasFile(room, upload.id)) return { conflict: true }
      if (room.upload?.id === upload.id) {
        return matchesUpload(room.upload) ? { existing: true } : { conflict: true }
      }
      if (queued && room.videoQueue.length >= VIDEO_QUEUE_LIMIT) return { queueFull: true }
      const previous = room.upload && { upload: room.upload }
      room.upload = upload
      return { changed: true, stored: true, previous }
    }, upload.size)
    accepted = result?.stored
    if (!result) return json(404, FILE_MISSING)
    if (result.inactive) return json(409, INACTIVE_TAB)
    if (result.queueFull) return json(409, { error: 'Очередь заполнена.' })
    if (result.full) return json(507, STORAGE_BUSY)
    if (result.conflict) return json(409, UPLOAD_MISSING)
    await discardRoomFiles(bucket, result.previous)
    return json(result.existing ? 200 : 201, { id: input.id })
  } finally {
    if (!accepted) await discard(bucket, () => created.abort())
  }
}

async function storePart(request, bucket, upload, partNumber, apply) {
  const length = Math.min(UPLOAD_PART_BYTES, upload.size - (partNumber - 1) * UPLOAD_PART_BYTES)
  if (length <= 0) return json(400, { error: 'Некорректная часть видео.' })
  const bytes = await readBytes(request, length)
  if (bytes?.byteLength !== length) return json(400, { error: 'Часть видео получена не полностью. Повторите загрузку.' })
  if (partNumber === 1 && !hasContainerHeader(bytes, upload.type)) {
    return json(415, { error: 'Содержимое файла не соответствует формату MP4 или WebM.' })
  }
  const current = await apply((room) => ({ active: room.upload?.storageId === upload.storageId }))
  if (current?.inactive) return json(409, INACTIVE_TAB)
  if (!current?.active) return json(409, UPLOAD_MISSING)
  const part = await bucket.resumeMultipartUpload(upload.key, upload.storageId).uploadPart(partNumber, bytes)
  return json(200, { partNumber, etag: part.etag })
}

async function completeUpload(request, bucket, upload, apply) {
  const body = await readFileJson(request)
  const parts = body?.parts
  if (!Array.isArray(parts) || parts.length !== Math.ceil(upload.size / UPLOAD_PART_BYTES)
    || parts.some((part, index) => part?.partNumber !== index + 1 || typeof part.etag !== 'string'
      || !part.etag.length || part.etag.length > 180)) {
    return json(400, { error: 'Получены не все части видео.' })
  }

  const { key } = upload
  const current = await apply((room) => ({ active: room.upload?.key === key }))
  if (current?.inactive) return json(409, INACTIVE_TAB)
  if (!current?.active) return json(409, UPLOAD_MISSING)
  let object
  try {
    object = await bucket.resumeMultipartUpload(key, upload.storageId).complete(parts.map(({ partNumber, etag }) => ({ partNumber, etag })))
  } catch (error) {
    // A retry can follow a successful storage write whose HTTP response was lost.
    object = await bucket.head(key)
    if (!object) throw error
  }
  if (object.size !== upload.size) {
    await discard(bucket, (store) => store.delete(key))
    return json(422, { error: 'Размер собранного файла не совпал. Загрузите видео ещё раз.' })
  }

  const result = await apply((room, now) => {
    if (room.file?.key === key || room.videoQueue?.some(item => item.file?.key === key)) return { stored: true }
    if (room.upload?.id !== upload.id || room.upload.storageId !== upload.storageId) return
    const previous = room.file && { file: room.file }
    const { id, title, type, size } = upload
    const file = { id, key, title, type, size }
    const selection = {
      media: { provider: 'file', url: '/api/rooms/' + room.id + '/file/' + id, title, duration: null, fileSize: size },
      position: upload.position ?? 0,
    }
    if (upload.queued) return queueUploadedFile(room, { ...selection, file, id: crypto.randomUUID() }, now)
    room.file = file
    room.upload = null
    room.sourceRequest += 1
    changeSource(room, selection, now)
    return { changed: true, stored: true, sourceChanged: true, previous }
  })
  // Assembly consumes the parts. Keep the object for a retry by the current tab, but never
  // publish it for the old connection or retain a cancelled/replaced upload.
  if (result?.inactive && result.retained) return json(409, INACTIVE_TAB)
  if (!result?.stored) {
    await discard(bucket, (store) => store.delete(key))
    return json(409, UPLOAD_MISSING)
  }
  await discardRoomFiles(bucket, result.previous)
  return json(200, { ok: true })
}

export function createRoomFileHandler({ idleTimeout = 0, onQueueChange } = {}) {
  const activeUploads = new Set()
  const expiredUploads = new Set()
  let cleanup

  return {
    handle: (request, route, options) => handleRoomFiles(request, route, options, activeUploads, idleTimeout),
    expireIdleUploads(bucket, rooms, now = Date.now()) {
      if (cleanup) return cleanup
      for (const room of rooms) {
        if (room.upload?.idleUntil <= now && !activeUploads.has(room.id)) {
          const { previous, queueChange } = cancelRoomUpload(room, now)
          expiredUploads.add(previous)
          if (queueChange) onQueueChange?.(room, queueChange)
        }
      }
      if (!expiredUploads.size) return

      // Keep failed deletions for the next sweep, even after a room starts another upload.
      cleanup = Promise.all([...expiredUploads].map(async (files) => {
        if (await discardRoomFiles(bucket, files)) expiredUploads.delete(files)
      })).finally(() => { cleanup = undefined })
      return cleanup
    },
  }
}

async function handleRoomFiles(request, route, {
  bucket, room, session, apply: store,
  createUpload = (key, _size, type) => bucket.createMultipartUpload(key, { httpMetadata: { contentType: type } }),
}, activeUploads, idleTimeout) {
  const [, , uploadId, part, fileId] = route
  const role = room && roleOf(room, session)
  if (!role) return json(404, FILE_MISSING)
  if (fileId) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    if (room.file?.id !== fileId || !bucket) return json(404, FILE_MISSING)
    return readVideo(request, bucket, room.file)
  }
  if (role !== 'host') return json(403, { error: 'Видео с компьютера загружает ведущий.' })
  const active = (current) => activeConnection(current, role, request.headers.get('X-Nrave-Connection'))
  if (!active(room)) return json(409, INACTIVE_TAB)
  // Receiving or assembling a file can outlive the tab that started it.
  const initialKey = room.upload?.key
  const apply = (transform, reserve) => store((current, now) => {
    if (active(current)) return transform(current, now)
    const retained = initialKey && (current.upload?.key === initialKey || current.file?.key === initialKey
      || current.videoQueue?.some(item => item.file?.key === initialKey))
    return { inactive: true, retained }
  }, reserve)
  if (!bucket) return json(503, { error: 'Хранилище видео временно недоступно.' })

  let processing = false
  try {
    if (!uploadId && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    if (part && request.method !== 'PUT') return new Response(null, { status: 405, headers: { Allow: 'PUT' } })
    if (uploadId && !part && request.method === 'DELETE') {
      const result = await apply((current, now) => {
        if (current.upload?.id !== uploadId) return
        return cancelRoomUpload(current, now)
      })
      if (result?.inactive) return json(409, INACTIVE_TAB)
      await discardRoomFiles(bucket, result?.previous)
      return json(200, { ok: true })
    }
    if (!part && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE' } })
    if (uploadId) {
      if (!part && hasFile(room, uploadId)) return json(200, { ok: true })
      if (room.upload?.id !== uploadId) return json(409, UPLOAD_MISSING)
    }

    // Take a slot before reading a part into memory or assembling a file.
    if (activeUploads.size >= MAX_ACTIVE_UPLOADS || activeUploads.has(room.id)) return json(429, UPLOAD_BUSY)
    activeUploads.add(room.id)
    processing = true
    const response = !uploadId ? await beginUpload(request, bucket, room, apply, createUpload)
      : part ? await storePart(request, bucket, room.upload, Number(part), apply)
        : await completeUpload(request, bucket, room.upload, apply)
    if (idleTimeout && response.ok && room.upload) room.upload.idleUntil = Date.now() + idleTimeout
    return response
  } catch (error) {
    console.error('NRAVE upload failed', error.message)
    return json(503, { error: 'Не удалось передать файл. Проверьте соединение и повторите загрузку.' })
  } finally {
    if (processing) activeUploads.delete(room.id)
  }
}
