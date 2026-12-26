import { constants } from 'node:fs'
import { access, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEMO_MEDIA } from '../shared/playback.js'
import { changeSource, ROOM_LIFETIME } from './room-state.js'
import { restoreSnapshot, serialize } from './room-snapshot.js'

const snapshotFile = /^([A-Za-z0-9_-]{16})\.json$/
const temporaryFile = /^(?:[A-Za-z0-9_-]{16}\.(?:json\.new|retention(?:\.new)?)|nrave-part-[a-f0-9-]{36})$/
const videoFile = /^nrave-video-[a-f0-9-]{36}$/
const isolatedFile = /^quarantine-(\d+)-([A-Za-z0-9_-]{16}\.json|nrave-video-[a-f0-9-]{36})$/

export function videoFilename(key) {
  const id = key.split('/').at(-1)
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Некорректное имя видео')
  return 'nrave-video-' + id
}

async function readJson(path) {
  let value
  try {
    value = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ERR_FS_FILE_TOO_LARGE' || error.code === 'ERR_STRING_TOO_LONG') return null
    throw error
  }
  try { return JSON.parse(value) } catch { return null }
}

async function writeAtomic(path, value) {
  await writeFile(path + '.new', value, { mode: 0o600 })
  await rename(path + '.new', path)
}

export async function openRoomStorage(root) {
  if (!root) return
  try {
    const directory = join(root, 'nrave-rooms-v1')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await access(directory, constants.R_OK | constants.W_OK)
    return await loadRooms(directory)
  } catch (error) {
    // File system failures must not silently start an empty, in-memory server.
    const code = error.code ?? 'STORAGE_ERROR'
    throw Object.assign(new Error('NRAVE_DATA_DIR: не удалось открыть хранилище комнат (' + code + ').'), { code })
  }
}

async function loadRooms(directory) {
  const rooms = new Map()
  const files = new Map()
  const keep = new Set()
  const isolated = new Map()
  const videoDeadlines = new Map()
  const contents = new Set((await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name))
  const now = Date.now()
  let orphanDeadline
  let damaged = 0
  let missingVideos = 0
  let isolatedBytes = 0

  function rememberDeadline(name, expiresAt) {
    videoDeadlines.set(name, Math.min(videoDeadlines.get(name) ?? Infinity, expiresAt))
  }

  async function track(name, original, expiresAt) {
    const bytes = videoFile.test(original) ? (await stat(join(directory, name))).size : 0
    isolated.set(name, { expiresAt, bytes })
    isolatedBytes += bytes
  }

  async function isolate(name, expiresAt) {
    if (expiresAt <= now) return rm(join(directory, name), { force: true })
    const target = 'quarantine-' + expiresAt + '-' + name
    await rename(join(directory, name), join(directory, target))
    await track(target, name, expiresAt)
  }

  async function cleanup(now) {
    for (const [name, { expiresAt, bytes }] of isolated) {
      if (expiresAt > now) continue
      await rm(join(directory, name), { force: true })
      if (isolated.delete(name)) isolatedBytes -= bytes
    }
  }

  for (const name of contents) {
    const deadline = name.match(isolatedFile)
    if (deadline) {
      await track(name, deadline[2], Number(deadline[1]))
      continue
    }
    const match = name.match(snapshotFile)
    if (!match) continue
    const id = match[1]
    const path = join(directory, name)
    const data = await readJson(path)
    const room = Number.isSafeInteger(data?.expiresAt) && data.expiresAt <= now + ROOM_LIFETIME ? restoreSnapshot(data, id) : null
    if (!room) {
      // This small independent record survives even a completely unreadable JSON snapshot.
      const marker = id + '.retention'
      const info = contents.has(marker) ? await readJson(join(directory, marker)) : null
      const modified = Math.floor((await stat(path)).mtimeMs)
      const deadlines = [info?.expiresAt, data?.expiresAt, modified + ROOM_LIFETIME, now + ROOM_LIFETIME]
      const expiresAt = Math.min(...deadlines.filter(Number.isSafeInteger))
      if (Array.isArray(info?.queued)) {
        for (const name of info.queued) if (typeof name === 'string' && videoFile.test(name)) rememberDeadline(name, expiresAt)
      }
      const key = data?.file?.key
      const video = info?.video ?? (typeof key === 'string' && 'nrave-video-' + key.split('/').at(-1))
      if (typeof video === 'string' && videoFile.test(video)) rememberDeadline(video, expiresAt)
      else if (!info) orphanDeadline = Math.min(orphanDeadline ?? Infinity, expiresAt)
      await isolate(name, expiresAt)
      damaged++
      continue
    }
    if (room.expiresAt <= now) {
      for (const { file } of room.videoQueue) if (file) rememberDeadline(videoFilename(file.key), room.expiresAt)
      if (room.file) rememberDeadline(videoFilename(room.file.key), room.expiresAt)
      await rm(path)
      continue
    }
    const marker = id + '.retention'
    keep.add(marker)
    async function restoreVideo(file) {
      const filename = videoFilename(file.key)
      const path = join(directory, filename)
      const info = contents.has(filename) && await stat(path)
      if (info && info.size === file.size && !keep.has(filename)) {
        keep.add(filename)
        files.set(file.key, { path, size: file.size, readers: new Set(), parts: [] })
        return true
      }
      if (info) rememberDeadline(filename, room.expiresAt)
      missingVideos++
      return false
    }
    if (room.file && !await restoreVideo(room.file)) {
      room.file = null
      changeSource(room, { media: DEMO_MEDIA, position: 0 }, now)
    }
    for (const item of [...room.videoQueue]) {
      if (item.file && !await restoreVideo(item.file)) {
        room.videoQueue.splice(room.videoQueue.indexOf(item), 1)
        room.queueRevision++
      }
    }
    for (const entry of room.chat.messages) {
      for (const item of entry.attachments ?? []) {
        if (item.kind !== 'file') continue
        const key = room.id + '/images/' + item.id
        const filename = videoFilename(key)
        const path = join(directory, filename)
        if (!keep.has(filename) && contents.has(filename) && (await stat(path)).size === item.size) {
          keep.add(filename)
          files.set(key, { path, size: item.size, readers: new Set(), parts: [] })
        }
      }
    }
    rooms.set(room.id, room)
  }
  // Resolve all healthy references before moving any unclaimed videos.
  for (const name of contents) {
    if (keep.has(name)) continue
    if (videoFile.test(name)) {
      const deadline = videoDeadlines.get(name) ?? orphanDeadline
      if (deadline !== undefined) {
        await isolate(name, deadline)
        continue
      }
    } else if (!temporaryFile.test(name)) continue
    await rm(join(directory, name), { force: true })
  }
  await cleanup(now)
  if (damaged || missingVideos) console.warn('NRAVE room recovery', { restored: rooms.size, damaged, missingVideos })

  // Serialize updates per room so a late write cannot recreate an explicitly closed room.
  const writing = new Map()
  const saved = new Map()
  const retention = new Map()
  function enqueue(id, action) {
    const task = (writing.get(id) ?? Promise.resolve()).catch(() => {}).then(action)
    writing.set(id, task)
    return task.finally(() => { if (writing.get(id) === task) writing.delete(id) })
  }
  function save(room) {
    return enqueue(room.id, async () => {
      if (rooms.get(room.id) !== room) return
      const value = serialize(room, Date.now())
      if (saved.get(room.id) === value) return
      const queued = room.videoQueue.flatMap(item => item.file ? [videoFilename(item.file.key)] : [])
      const marker = JSON.stringify({ expiresAt: room.expiresAt, video: room.file && videoFilename(room.file.key), queued })
      if (retention.get(room.id) !== marker) {
        await writeAtomic(join(directory, room.id + '.retention'), marker)
        retention.set(room.id, marker)
      }
      await writeAtomic(join(directory, room.id + '.json'), value)
      saved.set(room.id, value)
    })
  }
  function remove(id) {
    return enqueue(id, async () => {
      saved.delete(id)
      retention.delete(id)
      for (const suffix of ['.json', '.json.new', '.retention', '.retention.new']) {
        await rm(join(directory, id + suffix), { force: true })
      }
    })
  }
  return {
    rooms, files, directory, save, remove,
    get isolatedBytes() { return isolatedBytes },
    flush: (now = Date.now()) => Promise.all([cleanup(now), ...[...rooms.values()].map(save)]),
  }
}
