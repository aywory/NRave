import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEMO_MEDIA, positionAt } from '../shared/playback.js'
import { changeSource } from './room-state.js'

const snapshotFile = /^([A-Za-z0-9_-]{16})\.json$/
const temporaryFile = /^(?:[A-Za-z0-9_-]{16}\.json\.new|nrave-(?:video|part)-[a-f0-9-]{36})$/

export function videoFilename(key) {
  const id = key.split('/').at(-1)
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Некорректное имя видео')
  return 'nrave-video-' + id
}

// Save only room data. Sockets, access to a particular tab and pending uploads end with the process.
function serialize(room, now) {
  const latest = room.pending.at(-1) ?? room.active
  const position = positionAt(latest, Math.max(now, latest.effectiveAt), room.media.duration)
  const active = { revision: latest.revision, playing: false, action: 'pause', position, effectiveAt: latest.effectiveAt }
  return JSON.stringify({
    id: room.id, host: room.host, guests: room.guests, guestSequence: room.guestSequence, expiresAt: room.expiresAt,
    invite: room.invite, control: room.control, nicknames: room.nicknames, profileStyles: room.profileStyles,
    profileRevision: room.profileRevision, chat: { ...room.chat, recent: {} },
    media: room.media, mediaVersion: room.mediaVersion, file: room.file, active, suggestion: room.suggestion,
    videoQueue: room.videoQueue, queueRevision: room.queueRevision, startSequence: room.startSequence,
  })
}

export async function openRoomStorage(root) {
  if (!root) return
  const directory = join(root, 'nrave-rooms-v1')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const rooms = new Map()
  const files = new Map()
  const keep = new Set()
  const contents = await readdir(directory)
  for (const name of contents) {
    const match = name.match(snapshotFile)
    if (!match) continue
    const path = join(directory, name)
    const data = JSON.parse(await readFile(path, 'utf8'))
    if (data.id !== match[1] || !Number.isSafeInteger(data.expiresAt)) throw new Error('Повреждён снимок комнаты')
    if (data.expiresAt <= Date.now()) {
      await rm(path)
      continue
    }
    const room = { ...data, peers: { host: null }, pending: [], start: null, startError: null,
      waitingFor: null, sourceRequest: 0, upload: null }
    if (room.file) {
      const filename = videoFilename(room.file.key)
      const path = join(directory, filename)
      const info = await stat(path).catch((error) => { if (error.code !== 'ENOENT') throw error })
      if (info?.isFile() && info.size === room.file.size) {
        keep.add(filename)
        files.set(room.file.key, { path, size: room.file.size, readers: new Set(), parts: [] })
      } else {
        room.file = null
        changeSource(room, { media: DEMO_MEDIA, position: 0 }, Date.now())
      }
    }
    rooms.set(room.id, room)
  }
  for (const name of contents) {
    if (temporaryFile.test(name) && !keep.has(name)) await rm(join(directory, name), { force: true })
  }

  // Serialize updates per room so a late write cannot recreate an explicitly closed room.
  const writing = new Map()
  const saved = new Map()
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
      const path = join(directory, room.id + '.json')
      await writeFile(path + '.new', value, { mode: 0o600 })
      await rename(path + '.new', path)
      saved.set(room.id, value)
    })
  }
  function remove(id) {
    return enqueue(id, async () => {
      saved.delete(id)
      await rm(join(directory, id + '.json'), { force: true })
      await rm(join(directory, id + '.json.new'), { force: true })
    })
  }
  return { rooms, files, directory, save, remove, flush: () => Promise.all([...rooms.values()].map(save)) }
}
