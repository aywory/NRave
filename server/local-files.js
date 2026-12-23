import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ROOM_FILES_LIMIT } from '../shared/uploads.js'
import { videoFilename } from './room-storage.js'

async function remove(path) {
  try { await unlink(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

async function removeScratch(upload) {
  if (!upload.scratch) return
  await remove(upload.scratch)
  delete upload.scratch
}

async function removeObjectParts(object) {
  await Promise.all(object.parts.map(remove))
  object.parts = []
}

export function createLocalFileBucket(limit = ROOM_FILES_LIMIT, storage) {
  let directory = storage?.directory
  let closing = false
  const uploads = new Map()
  const objects = storage?.files ?? new Map()

  function reservedBytes() {
    let bytes = storage?.isolatedBytes ?? 0
    for (const upload of uploads.values()) bytes += 2 * upload.size
    for (const object of objects.values()) bytes += object.parts.length ? object.peakSize : object.size
    return bytes
  }

  async function deleteObjects(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const object = objects.get(key)
      if (!object) continue
      object.deleting ??= (async () => {
        // Release the file's disk blocks even if a browser was still reading it.
        await Promise.all([...object.readers].map((reader) => new Promise((resolve) => {
          reader.once('close', resolve)
          reader.destroy()
        })))
        await remove(object.path)
        await removeObjectParts(object)
        objects.delete(key)
      })().finally(() => { delete object.deleting })
      await object.deleting
    }
  }

  function resumeMultipartUpload(key, uploadId) {
    function activeUpload() {
      const upload = uploads.get(uploadId)
      if (upload?.key !== key || upload.canceled) throw new Error('Локальная загрузка завершена')
      return upload
    }

    return {
      uploadId,
      async uploadPart(partNumber, bytes) {
        const upload = activeUpload()
        if (upload.writing) throw new Error('Другая часть файла уже сохраняется')
        if (upload.completing) throw new Error('Файл уже собирается')
        const etag = createHash('sha256').update(bytes).digest('hex')
        const previous = upload.parts.get(partNumber)
        if (previous?.etag === etag) return { partNumber, etag }
        upload.writing = (async () => {
          await removeScratch(upload)
          activeUpload()
          const path = join(upload.directory, 'nrave-part-' + randomUUID())
          upload.scratch = path
          await writeFile(path, bytes, { flag: 'wx' })
          activeUpload()
          upload.parts.set(partNumber, { path, etag, size: bytes.byteLength })
          upload.scratch = previous?.path
          await removeScratch(upload)
          return { partNumber, etag }
        })()
        try { return await upload.writing } finally { upload.writing = null }
      },
      async complete(parts) {
        const upload = activeUpload()
        if (upload.completing) return upload.completing
        if (upload.writing) throw new Error('Часть файла ещё сохраняется')
        const selected = parts.map(({ partNumber, etag }) => {
          const stored = upload.parts.get(partNumber)
          if (stored?.etag !== etag) throw new Error('Часть локального файла не найдена')
          return stored
        })
        const path = join(upload.directory, storage ? videoFilename(key) : randomUUID())
        const size = selected.reduce((total, part) => total + part.size, 0)
        async function* bytes() {
          for (const part of selected) yield* createReadStream(part.path)
        }
        upload.completing = (async () => {
          await removeScratch(upload)
          activeUpload()
          upload.scratch = path
          await pipeline(Readable.from(bytes()), createWriteStream(path, { flags: 'wx' }))
          activeUpload()
          const object = {
            path, size, peakSize: 2 * upload.size, readers: new Set(),
            parts: [...upload.parts.values()].map((part) => part.path),
          }
          objects.set(key, object)
          uploads.delete(uploadId)
          await removeObjectParts(object).catch((error) => console.error('NRAVE upload parts cleanup failed', error.message))
          return { size }
        })()
        try { return await upload.completing } finally { upload.completing = null }
      },
      async abort() {
        const upload = uploads.get(uploadId)
        if (upload?.key !== key) return
        upload.canceled = true
        await upload.writing?.catch(() => {})
        await upload.completing?.catch(() => {})
        await removeScratch(upload)
        await Promise.all([...upload.parts.values()].map((part) => remove(part.path)))
        uploads.delete(uploadId)
      },
    }
  }

  return {
    async createMultipartUpload(key, size) {
      if (closing) throw new Error('Хранилище закрыто')
      // The completed copy can coexist with all its parts during assembly.
      if (reservedBytes() + 2 * size > limit) return null
      const uploadId = randomUUID()
      const upload = { key, size, parts: new Map() }
      uploads.set(uploadId, upload)
      try {
        directory ??= mkdtemp(join(tmpdir(), 'nrave-video-'))
        upload.directory = await directory
        if (closing) throw new Error('Хранилище закрыто')
        return resumeMultipartUpload(key, uploadId)
      } catch (error) {
        uploads.delete(uploadId)
        throw error
      }
    },
    resumeMultipartUpload,
    head(key) {
      const object = objects.get(key)
      return object && !object.deleting ? object : null
    },
    get(key, options) {
      const object = objects.get(key)
      if (!object || object.deleting) return null
      const range = options?.range
      const stream = createReadStream(object.path, range && { start: range.offset, end: range.offset + range.length - 1 })
      object.readers.add(stream)
      stream.once('close', () => object.readers.delete(stream))
      return { body: Readable.toWeb(stream) }
    },
    delete: deleteObjects,
    async close() {
      closing = true
      await Promise.allSettled([...uploads].map(([id, upload]) => resumeMultipartUpload(upload.key, id).abort()))
      if (storage) {
        for (const object of objects.values()) for (const reader of object.readers) reader.destroy()
        return
      }
      await deleteObjects([...objects.keys()])
      if (directory) await rmdir(await directory).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
    },
  }
}
