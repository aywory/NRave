import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

async function remove(path) {
  try { await unlink(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function createLocalFileBucket() {
  let directory
  let closing = false
  const uploads = new Map()
  const objects = new Map()

  async function deleteObjects(keys) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const object = objects.get(key)
      if (!object) continue
      await remove(object.path)
      objects.delete(key)
    }
  }

  function resumeMultipartUpload(key, uploadId) {
    function activeUpload() {
      const upload = uploads.get(uploadId)
      if (upload?.key !== key) throw new Error('Локальная загрузка завершена')
      return upload
    }

    return {
      uploadId,
      async uploadPart(partNumber, bytes) {
        const upload = activeUpload()
        if (upload.completing) throw new Error('Файл уже собирается')
        const path = join(upload.directory, randomUUID())
        try {
          await writeFile(path, bytes, { flag: 'wx' })
          if (activeUpload().completing) throw new Error('Файл уже собирается')
        } catch (error) {
          await remove(path)
          throw error
        }
        const etag = createHash('sha256').update(bytes).digest('hex')
        const previous = upload.parts.get(partNumber)
        upload.parts.set(partNumber, { path, etag, size: bytes.byteLength })
        if (previous) await remove(previous.path)
        return { partNumber, etag }
      },
      async complete(parts) {
        const upload = activeUpload()
        if (upload.completing) return upload.completing
        const selected = parts.map(({ partNumber, etag }) => {
          const stored = upload.parts.get(partNumber)
          if (stored?.etag !== etag) throw new Error('Часть локального файла не найдена')
          return stored
        })
        const path = join(upload.directory, randomUUID())
        const size = selected.reduce((total, part) => total + part.size, 0)
        async function* bytes() {
          for (const part of selected) yield* createReadStream(part.path)
        }
        upload.completing = (async () => {
          try {
            await pipeline(Readable.from(bytes()), createWriteStream(path, { flags: 'wx' }))
            activeUpload()
          } catch (error) {
            await remove(path)
            throw error
          }
          objects.set(key, { path, size })
          uploads.delete(uploadId)
          await Promise.allSettled([...upload.parts.values()].map((part) => remove(part.path)))
          return { size }
        })()
        try { return await upload.completing } finally { upload.completing = null }
      },
      async abort() {
        const upload = uploads.get(uploadId)
        if (upload?.key !== key) return
        uploads.delete(uploadId)
        await upload.completing?.catch(() => {})
        await Promise.all([...upload.parts.values()].map((part) => remove(part.path)))
      },
    }
  }

  return {
    async createMultipartUpload(key) {
      if (closing) throw new Error('Хранилище закрыто')
      directory ??= mkdtemp(join(tmpdir(), 'nrave-video-'))
      const folder = await directory
      if (closing) throw new Error('Хранилище закрыто')
      const uploadId = randomUUID()
      uploads.set(uploadId, { key, directory: folder, parts: new Map(), completing: null })
      return resumeMultipartUpload(key, uploadId)
    },
    resumeMultipartUpload,
    head(key) {
      return objects.get(key) ?? null
    },
    get(key, options) {
      const object = objects.get(key)
      if (!object) return null
      const range = options?.range
      const stream = createReadStream(object.path, range && { start: range.offset, end: range.offset + range.length - 1 })
      return { body: Readable.toWeb(stream) }
    },
    delete: deleteObjects,
    async close() {
      closing = true
      await Promise.allSettled([...uploads].map(([id, upload]) => resumeMultipartUpload(upload.key, id).abort()))
      await deleteObjects([...objects.keys()])
      if (directory) await rmdir(await directory).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
    },
  }
}
