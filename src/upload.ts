import { MAX_UPLOAD_BYTES, UPLOAD_LIMIT_MIB, UPLOAD_PART_BYTES, videoFileType } from '../shared/uploads.js'
import { roomHeaders } from './api.js'

type UploadedPart = { partNumber: number; etag: string }

class UploadError extends Error {
  constructor(message: string, readonly status = 0) {
    super(message)
    this.name = 'UploadError'
  }
}

function uploadError(status: number, body: unknown) {
  const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : ''
  return new UploadError(message || 'Передача файла прервалась. Попробуйте ещё раз.', status)
}

async function retryTransfer<T>(send: (headers: Record<string, string>) => Promise<T>, signal: AbortSignal) {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    // A reconnect can replace the socket while a part is in flight.
    const headers = roomHeaders()
    const connection = headers['X-Nrave-Connection']
    try {
      if (!connection) throw new UploadError('Соединение прервалось. Повторите загрузку после подключения.', 409)
      return await send(headers)
    } catch (error) {
      signal.throwIfAborted()
      const status = error instanceof UploadError ? error.status : 0
      const reconnecting = status === 409 && (!connection || connection !== roomHeaders()['X-Nrave-Connection'])
      const busy = status === 429 || reconnecting
      if (attempt >= (busy ? 4 : 2) || (!busy && status && (status < 500 || status === 507))) throw error
      const delay = (busy ? 2000 : 500) * (attempt + 1)
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          window.clearTimeout(timer)
          reject(signal.reason)
        }
        const timer = window.setTimeout(() => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }, delay)
        signal.addEventListener('abort', cancel, { once: true })
      })
    }
  }
}

async function uploadPost(path: string, body: object, signal: AbortSignal, headers: Record<string, string>) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) throw uploadError(response.status, await response.json().catch(() => null))
  await response.json()
}

function sendPart(path: string, bytes: Blob, signal: AbortSignal, headers: Record<string, string>, progress: (loaded: number) => void) {
  return new Promise<UploadedPart>((resolve, reject) => {
    signal.throwIfAborted()
    const xhr = new XMLHttpRequest()
    const abort = () => xhr.abort()
    xhr.open('PUT', path)
    xhr.timeout = 180_000
    xhr.responseType = 'json'
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value)
    xhr.upload.addEventListener('progress', (event) => progress(event.loaded))
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300 && typeof xhr.response?.etag === 'string') resolve(xhr.response as UploadedPart)
      else reject(uploadError(xhr.status, xhr.response))
    })
    xhr.addEventListener('abort', () => reject(signal.reason))
    for (const event of ['error', 'timeout']) xhr.addEventListener(event, () => reject(uploadError(0, null)))
    xhr.addEventListener('loadend', () => signal.removeEventListener('abort', abort))
    signal.addEventListener('abort', abort, { once: true })
    xhr.send(bytes)
  })
}

export async function uploadVideo(endpoint: string, file: File, signal: AbortSignal, progress: (value: number) => void, position = 0, queued = false) {
  if (!videoFileType(file.name)) throw new UploadError('Выберите видео в формате MP4 или WebM.')
  if (file.size < 1 || file.size > MAX_UPLOAD_BYTES) throw new UploadError('Выберите непустой файл до ' + UPLOAD_LIMIT_MIB + ' МиБ.')
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const uploads = endpoint + '/uploads'
  const path = uploads + '/' + id
  try {
    await retryTransfer((headers) => uploadPost(uploads, { id, name: file.name, size: file.size, position, queued }, signal, headers), signal)
    const parts: UploadedPart[] = []
    for (let offset = 0; offset < file.size; offset += UPLOAD_PART_BYTES) {
      const bytes = file.slice(offset, offset + UPLOAD_PART_BYTES)
      const number = parts.length + 1
      const part = await retryTransfer((headers) => sendPart(path + '/' + number, bytes, signal, headers, (loaded) => {
        progress(Math.min(1, (offset + loaded) / file.size))
      }), signal)
      parts.push(part)
      progress((offset + bytes.size) / file.size)
    }
    await retryTransfer((headers) => uploadPost(path, { parts }, signal, headers), signal)
  } catch (error) {
    const headers = roomHeaders()
    if (headers['X-Nrave-Connection']) void fetch(path, { method: 'DELETE', headers, keepalive: true }).catch(() => {})
    throw error
  }
}
