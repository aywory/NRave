import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLocalFileBucket } from '../server/local-files.js'
import { ROOM_FILE_ROUTE, createRoomFileHandler } from '../server/room-files.js'
import { newRoom } from '../server/room-state.js'

const mp4Header = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])

test('Загрузка занимает один слот на комнату и до четырёх на сервер', async () => {
  const handle = createRoomFileHandler()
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
    const request = new Request('https://nrave.test' + path, { method: part ? 'PUT' : 'POST', body: mp4Header })
    return handle(request, path.match(ROOM_FILE_ROUTE), { bucket, room, session: 'host' })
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
