import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { startServer } from '../server/index.js'
import { createLocalFileBucket } from '../server/local-files.js'
import { CONTROLLER_GRACE, newRoom, restoreHostControl } from '../server/room-state.js'
import { openRoomStorage, videoFilename } from '../server/room-storage.js'
import { createRoomService } from '../server/rooms.js'
import { roomHeaders, watchConnection } from './room-client.js'

async function temporaryDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), 'nrave-storage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('Остановка сервера не ждёт первого запроса в заранее открытом соединении', { timeout: 5000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(app.origin).port) })
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  await app.close()
})

test('Открытые вкладки принимают снимок с равными и меньшими версиями без перезагрузки', { timeout: 60_000 }, async (t) => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'nrave-reconnect-'))
  let app = await startServer({ port: 0, dataDirectory })
  const origin = app.origin
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(async () => {
    await browser.close()
    await app?.close()
    await rm(dataDirectory, { recursive: true, force: true })
  })
  const host = await browser.newPage()
  const guest = await browser.newPage()
  const pages = [host, guest]
  const connected = (page) => page.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  for (const page of pages) {
    page.setDefaultTimeout(10_000)
    watchConnection(page)
    await page.route('https://media.example/**', async (route) =>
      route.fulfill({ response: await route.fetch({ url: origin + '/demo.webm' }) }))
  }
  let replay
  await guest.routeWebSocket(/\/socket$/, (client) => {
    const server = client.connectToServer()
    server.onMessage((data) => {
      const message = JSON.parse(data)
      if (!replay && message.type === 'resumed') {
        replay = () => {
          client.send(JSON.stringify(message.timeline))
          client.send(JSON.stringify({ type: 'video-queue', queue: message.queue }))
        }
      }
      client.send(data)
    })
  })
  await host.goto(origin)
  await host.locator('#create-room').click()
  await connected(host)
  const id = new URL(host.url()).pathname.split('/')[2]
  const path = join(dataDirectory, 'nrave-rooms-v1', id + '.json')
  const post = async (action, data = {}) => {
    const result = await host.request.post(origin + '/api/rooms/' + id + '/' + action, { data, headers: roomHeaders(host, origin) })
    assert.ok(result.ok(), action + ' ' + result.status())
    return result.json()
  }
  const { token } = await post('invite')
  await guest.goto(host.url() + '#invite=' + token)
  await connected(guest)
  const original = await readFile(path, 'utf8')
  await post('source', { url: 'https://media.example/later.webm' })
  await post('queue', { action: 'add', url: 'https://media.example/next.webm' })
  await guest.waitForFunction(() => document.querySelector('#queue-items').children.length === 1)
  // Older updates within the same connection must still be rejected.
  replay()
  await host.locator('#chat-input').fill('Новое сообщение')
  await host.locator('#chat-send').click()
  await guest.getByText('Новое сообщение').waitFor()
  assert.match(await guest.locator('#queue-items').textContent(), /next\.webm/)
  await host.locator('#chat-input').fill('Черновик')
  const waitForVideo = (name, count) => Promise.all(pages.map((page) => page.waitForFunction(({ name, count }) => {
    const video = document.querySelector('#room-video')
    return video?.currentSrc && new URL(video.currentSrc).pathname.endsWith(name) && video.paused && video.readyState >= 3
      && document.querySelector('#queue-items').children.length === count
  }, { name, count })))
  await waitForVideo('later.webm', 1)
  const restart = async (snapshot) => {
    await app.close()
    app = null
    await Promise.all(pages.map((page) => page.locator('#connection[data-state="reconnecting"]').waitFor({ state: 'attached' })))
    await writeFile(path, snapshot)
    app = await startServer({ port: Number(new URL(origin).port), dataDirectory })
    await Promise.all(pages.map(connected))
  }
  // Keep the same counters on a different branch of the room's history.
  await post('invite')
  const equal = JSON.parse(await readFile(path, 'utf8'))
  equal.media.url = 'https://media.example/earlier.webm'
  equal.videoQueue[0].media.url = 'https://media.example/before.webm'
  equal.chat.messages[0].id = '1'.repeat(24)
  equal.chat.messages[0].text = 'Восстановленное сообщение'
  await restart(JSON.stringify(equal))
  await waitForVideo('earlier.webm', 1)
  for (const page of pages) {
    assert.match(await page.locator('#queue-items').textContent(), /before\.webm/)
    await page.getByText('Восстановленное сообщение').waitFor()
  }
  await restart(original)
  await waitForVideo('demo.webm', 0)
  assert.equal(await host.locator('#chat-input').inputValue(), 'Черновик')
  assert.equal(await host.getByText('Восстановленное сообщение').count(), 0)
  assert.deepEqual(await host.evaluate((id) => JSON.parse(localStorage.getItem('nrave-saved-queue:' + id)), id), [])
  await host.locator('#room-video').evaluate((video) => video.play())
  await guest.waitForFunction(() => document.querySelector('#room-video')?.currentTime > 0.5)
  await post('close')
})

test('Повреждённые снимки изолируются вместе с видео до исходного срока очистки', async (t) => {
  const root = await temporaryDirectory(t)
  const store = await openRoomStorage(root)
  const now = Date.now()
  const add = (letter) => {
    const room = newRoom(letter.repeat(16), letter.repeat(43), now)
    store.rooms.set(room.id, room)
    return room
  }
  const good = add('a')
  const broken = add('b')
  const invalid = add('c')
  broken.expiresAt = now + 60_000
  const key = 'room-video/' + broken.expiresAt + '/' + broken.id + '/' + crypto.randomUUID()
  const id = '1'.repeat(32)
  const title = 'Тест.webm'
  broken.file = { id, key, size: 8, type: 'video/webm', title }
  broken.media = { provider: 'file', url: '/api/rooms/' + broken.id + '/file/' + id, fileSize: 8, duration: null, title }
  await writeFile(join(store.directory, videoFilename(key)), '12345678')
  await store.flush()
  const snapshot = (room) => join(store.directory, room.id + '.json')
  const damaged = '{"text":"скрытый текст","url":"https://media.example/test"'
  await writeFile(snapshot(broken), damaged)
  const malformed = JSON.parse(await readFile(snapshot(invalid), 'utf8'))
  malformed.chat.messages = null
  await writeFile(snapshot(invalid), JSON.stringify(malformed))
  const warnings = t.mock.method(console, 'warn', () => {})
  const recovered = await openRoomStorage(root)
  assert.deepEqual([...recovered.rooms.keys()], [good.id])
  assert.equal(recovered.files.size, 0)
  const logs = JSON.stringify(warnings.mock.calls.map((call) => call.arguments))
  assert.match(logs, /2/)
  assert.doesNotMatch(logs, /скрытый текст|media\.example|bbbbbbbbbbbbbbbb/)
  const contents = async () => Promise.all((await readdir(store.directory)).map((name) => readFile(join(store.directory, name), 'utf8')))
  const before = await contents()
  assert.ok(before.includes(damaged) && before.includes('12345678'))
  const again = await openRoomStorage(root)
  const bucket = createLocalFileBucket(12, again)
  assert.equal(await bucket.createMultipartUpload('test', 3), null)
  await again.flush(broken.expiresAt + 1)
  const after = await contents()
  assert.ok(!after.includes(damaged) && !after.includes('12345678'))
  assert.ok(after.some((value) => value.includes(invalid.id)))
  assert.ok(await bucket.createMultipartUpload('test', 3))
  await bucket.close()
  assert.deepEqual([...(await openRoomStorage(root)).rooms.keys()], [good.id])
})

test('Недоступный каталог данных явно останавливает запуск сервера', async (t) => {
  const root = await temporaryDirectory(t)
  const dataDirectory = join(root, 'unavailable')
  await writeFile(dataDirectory, 'file')
  await assert.rejects(startServer({ port: 0, dataDirectory }), /NRAVE_DATA_DIR/)
})

test('Старая комната без ведущего сохраняет срок автоматической паузы', () => {
  for (const pauseAt of [null, 1500]) {
    const room = newRoom('test', 'host', 0)
    room.control = { role: 'guest', version: 1 }
    room.pauseAt = pauseAt
    restoreHostControl(room, 1000)
    assert.deepEqual(room.control, { role: 'host', version: 2 })
    assert.equal(room.pauseAt, pauseAt ?? 1000 + CONTROLLER_GRACE)
  }
})

test('Снимки прошлого формата открываются, пропавшее видео заменяется демороликом, просроченные данные удаляются', async (t) => {
  const root = await temporaryDirectory(t)
  const store = await openRoomStorage(root)
  const now = Date.now()
  const alive = newRoom('a'.repeat(16), 'host', now)
  const expired = newRoom('b'.repeat(16), 'host', now)
  expired.expiresAt = now - 1
  const id = '2'.repeat(32)
  const key = 'room-video/' + alive.expiresAt + '/' + alive.id + '/' + crypto.randomUUID()
  alive.guests = { guest: 'old-guest' }
  alive.control = { role: 'guest', version: 3 }
  alive.videoEditors = ['guest']
  alive.file = { id, key, size: 4, title: 'Test.mp4', type: 'video/mp4' }
  alive.media = { provider: 'file', fileSize: 4, title: 'Test.mp4', duration: null, url: '/api/rooms/' + alive.id + '/file/' + id }
  const saveLegacy = (room) => writeFile(join(store.directory, room.id + '.json'), JSON.stringify(room))
  await Promise.all([saveLegacy(alive), saveLegacy(expired)])
  const recovered = await openRoomStorage(root)
  const room = recovered.rooms.get(alive.id)
  assert.deepEqual(room.control, { role: 'host', version: 4 })
  assert.deepEqual(room.videoEditors, ['guest'])
  assert.equal(room.media.provider, 'demo')
  assert.equal(room.mediaVersion, 1)
  assert.equal(room.creationId, undefined)
  assert.equal(room.file, null)
  assert.deepEqual(await readdir(store.directory), [alive.id + '.json'])
  await recovered.flush()
  await recovered.remove(alive.id)
  assert.deepEqual(await readdir(store.directory), [])
})

test('Повреждение старого снимка без срока не продлевает хранение видео другой комнаты', async (t) => {
  const root = await temporaryDirectory(t)
  const store = await openRoomStorage(root)
  const room = newRoom('a'.repeat(16), 'host', Date.now())
  room.expiresAt = Date.now() - 1
  const key = 'room-video/' + room.expiresAt + '/' + room.id + '/' + crypto.randomUUID()
  const id = '3'.repeat(32)
  room.file = { id, key, size: 4, type: 'video/mp4', title: 'Test.mp4' }
  room.media = { provider: 'file', fileSize: 4, title: 'Test.mp4', duration: null, url: '/api/rooms/' + room.id + '/file/' + id }
  await writeFile(join(store.directory, room.id + '.json'), JSON.stringify(room))
  await writeFile(join(store.directory, videoFilename(key)), 'past')
  await writeFile(join(store.directory, 'b'.repeat(16) + '.json'), '{')
  await writeFile(join(store.directory, 'nrave-video-' + crypto.randomUUID()), 'unknown')
  const recovered = await openRoomStorage(root)
  assert.equal(recovered.isolatedBytes, 7)
  assert.equal((await readdir(store.directory)).length, 2)
  await recovered.flush(Date.now() + 24 * 60 * 60 * 1000)
  assert.deepEqual(await readdir(store.directory), [])
})

test('При заполнении сервер учитывает пустые комнаты и освобождает только просроченные', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const rooms = new Map()
  for (let i = 0; i < 100; i++) {
    const id = String(i).padStart(16, '0')
    rooms.set(id, newRoom(id, 'host', Date.now()))
  }
  const [active, inactive] = rooms.values()
  active.peers.host = { socket: { readyState: 1, ping() {} }, pongAt: performance.now() }
  const reports = []
  const storage = { rooms, async save() {}, async flush() {}, async remove() {} }
  const service = createRoomService(() => true, null, null, storage, (report) => reports.push(report))
  t.after(service.close)
  const create = async () => {
    const request = Readable.from([Buffer.from('{}')])
    request.headers = { cookie: 'nrave_session=' + 'x'.repeat(43) }
    request.method = 'POST'
    let status
    await service.handleApi(request, { writeHead(code) { status = code }, end() {} }, '/api/rooms')
    return status
  }
  assert.equal(await create(), 503)
  inactive.expiresAt = Date.now() - 1
  assert.equal(await create(), 201)
  assert.ok(!rooms.has(inactive.id) && rooms.has(active.id))
  t.mock.timers.tick(60_000)
  assert.deepEqual(reports, [{ rooms: { active: 1, empty: 99, limit: 100, rejected: 1 } }])
  t.mock.timers.tick(60_000)
  assert.equal(reports[1].rooms.rejected, 0)
})
