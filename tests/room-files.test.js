import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLocalFileBucket } from '../server/local-files.js'
import { ROOM_FILE_ROUTE, createRoomFileHandler } from '../server/room-files.js'
import { newRoom } from '../server/room-state.js'

const mp4Header = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])

test('Переподключение во время сборки сохраняет файл для повторного подтверждения', async (t) => {
  const { handle } = createRoomFileHandler()
  const bucket = createLocalFileBucket()
  t.after(() => bucket.close())
  const room = newRoom('a'.repeat(16), 'host', Date.now())
  delete room.creationId
  room.peers.host = { id: 'first' }
  const id = 'b'.repeat(32)
  const send = (method, suffix, body, tab = 'first') => {
    const path = '/api/rooms/' + room.id + '/uploads' + suffix
    const request = new Request('https://nrave.test' + path, {
      method, body: body instanceof Uint8Array ? body : JSON.stringify(body), headers: { 'X-Nrave-Connection': tab },
    })
    return handle(request, path.match(ROOM_FILE_ROUTE), {
      bucket, room, session: 'host', createUpload: bucket.createMultipartUpload,
      apply: (transform) => {
        // The socket changes between the disk write and committing the room's new source.
        if (room.upload && bucket.head(room.upload.key)) room.peers.host = { id: 'second' }
        return transform(room, Date.now())
      },
    })
  }
  assert.equal((await send('POST', '', { id, name: 'movie.mp4', size: mp4Header.length })).status, 201)
  const part = await send('PUT', '/' + id + '/1', mp4Header)
  const body = { parts: [await part.json()] }
  assert.equal((await send('POST', '/' + id, body)).status, 409)
  assert.equal(room.media.provider, 'demo')
  assert.ok(bucket.head(room.upload.key))
  assert.equal((await send('POST', '/' + id, body)).status, 409)
  assert.equal((await send('POST', '/' + id, body, 'second')).status, 200)
  assert.equal((await send('POST', '/' + id, body, 'second')).status, 200)
  assert.equal(room.mediaVersion, 1)
  assert.equal(room.upload, null)
  assert.equal(room.file.id, id)
  assert.equal(bucket.head(room.file.key).size, mp4Header.length)
})

test('Загрузка занимает один слот на комнату и до четырёх на сервер', async () => {
  const { handle } = createRoomFileHandler()
  const rooms = Array.from({ length: 5 }, (_, index) => {
    const room = newRoom(String(index).repeat(16), 'host', 0)
    room.upload = { id: 'a'.repeat(32), key: room.id, type: 'video/mp4', size: mp4Header.byteLength }
    return room
  })
  const gates = new Map(rooms.slice(0, 4).map(({ id }) =>
    [id, { started: Promise.withResolvers(), release: Promise.withResolvers() }]))
  const bucket = {
    resumeMultipartUpload(key) {
      return {
        async uploadPart() {
          const gate = gates.get(key)
          gate?.started.resolve()
          await gate?.release.promise
          return { etag: 'part' }
        },
      }
    },
  }
  const send = (room, part = true) => {
    const path = '/api/rooms/' + room.id + '/uploads/' + room.upload.id + (part ? '/1' : '')
    const request = new Request('https://nrave.test' + path, { method: part ? 'PUT' : 'POST', body: mp4Header,
      headers: { 'X-Nrave-Connection': room.creationId } })
    return handle(request, path.match(ROOM_FILE_ROUTE), { bucket, room, session: 'host', apply: (fn) => fn(room) })
  }

  const first = send(rooms[0])
  const requests = [first]
  try {
    await gates.get(rooms[0].id).started.promise
    assert.equal((await send(rooms[0], false)).status, 429)
    requests.push(...rooms.slice(1, 4).map((room) => send(room)))
    await Promise.all([...gates.values()].map(({ started }) => started.promise))
    assert.equal((await send(rooms[4])).status, 429)
  } finally {
    for (const { release } of gates.values()) release.resolve()
    assert.deepEqual((await Promise.all(requests)).map(({ status }) => status), Array(requests.length).fill(200))
  }
  assert.equal((await send(rooms[4])).status, 200)
})

test('Квота диска резервирует место для частей и копии до завершения сборки', async (t) => {
  const bucket = createLocalFileBucket(32)
  t.after(() => bucket.close())
  const [first, blocked] = await Promise.all([bucket.createMultipartUpload('first', 12), bucket.createMultipartUpload('next', 8)])
  assert.ok(first)
  assert.equal(blocked, null)
  const part = await first.uploadPart(1, mp4Header)
  assert.deepEqual(await first.uploadPart(1, mp4Header), part)
  const completing = first.complete([part])
  assert.equal(await bucket.createMultipartUpload('next', 8), null)
  assert.equal((await completing).size, 12)

  const next = await bucket.createMultipartUpload('next', 10)
  assert.ok(next, 'Удаление частей освобождает половину резерва первого файла')
  assert.equal(await bucket.createMultipartUpload('extra', 1), null)
  await next.abort()
  assert.equal(await bucket.createMultipartUpload('extra', 11), null, 'Готовый файл занимает место до удаления')
  await bucket.delete('first')
  const extra = await bucket.createMultipartUpload('extra', 16)
  assert.ok(extra)
  await extra.abort()
})

test('Очистка незавершённой загрузки освобождает квоту и сохраняет готовый файл', async (t) => {
  const size = mp4Header.byteLength
  const bucket = createLocalFileBucket(3 * size)
  t.after(() => bucket.close())
  const room = newRoom('a'.repeat(16), 'host', 0)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const idleTimeout = 5_000
  const { handle, expireIdleUploads } = createRoomFileHandler({ idleTimeout })
  const roomPath = '/api/rooms/' + room.id

  const send = (method, path, body) => {
    const request = new Request('https://nrave.test' + path, { method, body, duplex: 'half',
      headers: { 'X-Nrave-Connection': room.creationId } })
    return handle(request, path.match(ROOM_FILE_ROUTE), {
      bucket, room, session: 'host', createUpload: bucket.createMultipartUpload,
      apply: (transform) => transform(room, now),
    })
  }
  const uploads = roomPath + '/uploads'
  const begin = (id) => send('POST', uploads, JSON.stringify({ id, name: 'test.mp4', size }))
  const ready = 'b'.repeat(32)
  assert.equal((await begin(ready)).status, 201)
  const part = await send('PUT', `${uploads}/${ready}/1`, mp4Header)
  assert.equal(part.status, 200)
  assert.equal((await send('POST', `${uploads}/${ready}`, JSON.stringify({ parts: [await part.json()] }))).status, 200)

  const abandoned = 'c'.repeat(32)
  assert.equal((await begin(abandoned)).status, 201)
  now += idleTimeout - 1
  const { readable, writable } = new TransformStream()
  const receiving = send('PUT', `${uploads}/${abandoned}/1`, readable)
  now += 2
  try {
    await expireIdleUploads(bucket, [room])
    assert.equal(room.upload?.id, abandoned, 'Часть ещё передаётся')
  } finally {
    const writer = writable.getWriter()
    await writer.write(mp4Header)
    await writer.close()
  }
  assert.equal((await receiving).status, 200)

  now += idleTimeout - 1
  await expireIdleUploads(bucket, [room])
  assert.equal(room.upload?.id, abandoned, 'Полученная часть продлила срок ожидания')
  assert.equal(await bucket.createMultipartUpload('next', size), null)

  now += 1
  await expireIdleUploads(bucket, [room])
  assert.equal(room.upload, null)
  assert.equal((await send('PUT', `${uploads}/${abandoned}/1`, mp4Header)).status, 409)
  assert.equal((await begin('d'.repeat(32))).status, 201)
  const file = await send('GET', `${roomPath}/file/${ready}`)
  assert.equal(file.status, 200)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), mp4Header)
})
