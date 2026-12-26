import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MediaError, youtubeMetadataLookup } from '../server/media.js'
import { changeSource, newRoom, stagePlayback } from '../server/room-state.js'
import { checkPlaybackMessage } from '../server/room-commands.js'
import { advanceVideoQueue, applyVideoQueueAction, cancelRoomUpload, queueUploadedFile, videoQueueSnapshot, readVideoQueueAction, restoreVideoQueue } from '../server/video-queue.js'
import { saveableQueue } from '../shared/video-queue.js'

const youtubeId = 'M7lc1UVf-VE'
const youtube = { url: 'https://www.youtube.com/watch?v=' + youtubeId, title: 'Сохранённое название', position: 24 }
const file = { url: 'https://media.example/next.mp4', title: 'MP4 · media.example', position: 12 }

test('Видимый участник подтверждает только естественное окончание при скрытом управляющем', () => {
  const room = newRoom('room', 'host', 0)
  room.control = { role: 'guest', version: 2 }
  room.peers = { host: {}, guest: { hidden: true }, 'guest-2': {} }
  const end = { type: 'ended', mediaVersion: 0, controlVersion: 2, observedRevision: 1 }
  assert.equal(checkPlaybackMessage(room, 'guest-2', end), 'accepted')
  assert.equal(checkPlaybackMessage(room, 'guest-2', { ...end, controlVersion: 1 }), 'ignored')
  assert.equal(checkPlaybackMessage(room, 'guest-2', { ...end, type: 'control', action: 'play' }), 'ignored')
  room.peers.guest.hidden = false
  assert.equal(checkPlaybackMessage(room, 'guest-2', end), 'ignored')
  room.peers.guest.hidden = true
  room.peers['guest-2'].issue = 'ad'
  assert.equal(checkPlaybackMessage(room, 'guest-2', end), 'ignored')
  room.peers['guest-2'].issue = null
  room.media = { provider: 'rutube', duration: 60 }
  room.videoQueue = [{ id: 'next', media: { provider: 'file', duration: null }, position: 0 }]
  stagePlayback(room, 'play', 0, 0, 0, 0)
  assert.equal(advanceVideoQueue(room, 1, 100, 60, 'guest-2'), undefined)
  stagePlayback(room, 'pause', 59.9, 1, 200, 0)
  assert.equal(advanceVideoQueue(room, 2, 300, 60, 'guest-2'), undefined)
  assert.equal(room.videoQueue.length, 1)
})

test('Отложенное окончание переживает отмену загрузки, но не перемотку или смену видео', async () => {
  for (const action of ['cancel', 'seek', 'replace']) {
    const room = newRoom('room', 'host', 0)
    room.upload = { id: 'upload' }
    room.videoQueue = await restoreVideoQueue([file, file])
    stagePlayback(room, 'play', 59, 0, 0, 0)
    assert.ok(advanceVideoQueue(room, 1, 1500)?.deferred)
    assert.equal(room.videoQueue.length, 2)
    if (action === 'seek') stagePlayback(room, 'seek', 10, 1, 1550, 0)
    if (action === 'replace') changeSource(room, { media: { provider: 'file', duration: null }, position: 0 }, 1550)
    const result = cancelRoomUpload(room, 1600)
    assert.equal(result.previous.upload.id, 'upload')
    assert.equal(room.videoQueue.length, action === 'cancel' ? 1 : 2)
    assert.equal(Boolean(result.queueChange?.sourceChanged), action === 'cancel')
    assert.equal(advanceVideoQueue(room, 1, 1700), undefined)
  }
})

test('Загруженный файл ожидает своей очереди и не переносится в другую комнату', () => {
  for (const action of ['remove', 'ended', 'duringUpload']) {
    const room = newRoom('room', 'host', 0)
    room.upload = { id: 'next', queued: true }
    const file = { key: 'private-key', id: 'next' }
    const item = { id: 'next-id', file, media: { provider: 'file', url: '/api/rooms/room/file/next', duration: null }, position: 0 }
    stagePlayback(room, 'play', 59, 0, 0, 0)
    if (action === 'duringUpload') assert.ok(advanceVideoQueue(room, 1, 1500)?.deferred)
    queueUploadedFile(room, item, action === 'duringUpload' ? 1600 : 100)
    assert.equal(room.upload, null)
    if (action !== 'duringUpload') {
      assert.equal(room.media.provider, 'demo')
      const snapshot = videoQueueSnapshot(room)
      assert.equal(snapshot.items[0].file, undefined)
      assert.deepEqual(saveableQueue(snapshot.items), [])
      if (action === 'remove') {
        const result = applyVideoQueueAction(room, { action: 'remove', id: item.id }, 200)
        assert.equal(result.files.file, file)
        assert.equal(room.videoQueue.length, 0)
        continue
      }
      advanceVideoQueue(room, 1, 1500)
    }
    assert.equal(room.file, file)
    assert.equal(room.media.url, item.media.url)
    assert.equal(room.videoQueue.length, 0)
  }
})

test('Очередь сохраняет ролик и таймкод при временном сбое YouTube', async () => {
  let youtubeAvailable = false
  const lookup = youtubeMetadataLookup('test-only', async (endpoint) => {
    if (endpoint.searchParams.get('id') !== youtubeId) return Response.json({ items: [] })
    if (!youtubeAvailable) return new Response(null, { status: 503 })
    return Response.json({ items: [{
      id: youtubeId,
      status: { embeddable: true, madeForKids: false },
      snippet: { title: 'Актуальное название', liveBroadcastContent: 'none' },
      contentDetails: { duration: 'PT2M' },
    }] })
  })
  const blocked = { url: 'https://youtu.be/aaaaaaaaaaa', title: 'Недоступный ролик', position: 0 }
  const room = newRoom('test-room', 'host', 0)
  room.videoQueue = await restoreVideoQueue([youtube, file, blocked], lookup)
  assert.deepEqual(saveableQueue(room.videoQueue), [youtube, file])

  const play = { action: 'play', id: room.videoQueue[0].id }
  await assert.rejects(readVideoQueueAction(play, lookup, room), { status: 503 })
  assert.deepEqual(saveableQueue(room.videoQueue), [youtube, file])
  assert.equal(room.media.provider, 'demo')

  youtubeAvailable = true
  const command = await readVideoQueueAction(play, lookup, room)
  assert.equal(applyVideoQueueAction(room, command, 1000, 200).sourceChanged, true)
  assert.equal(room.media.id, youtubeId)
  assert.equal(room.media.title, 'Актуальное название')
  assert.equal(room.media.duration, 120)
  assert.equal(room.start.position, youtube.position)
  assert.deepEqual(saveableQueue(room.videoQueue), [file])
})

test('Автопереход сохраняет непроверенный YouTube в очереди и защищён от запоздалой проверки', async () => {
  const room = newRoom('test-room', 'host', 0)
  room.videoQueue = await restoreVideoQueue([youtube, file], async () => {
    throw new MediaError('YouTube временно недоступен', 503)
  })
  const [unverified] = room.videoQueue
  const metadata = Promise.withResolvers()
  const pendingCommand = readVideoQueueAction({ action: 'play', id: unverified.id }, () => metadata.promise, room)

  stagePlayback(room, 'play', 59, room.active.revision, 0, 100)
  assert.equal(advanceVideoQueue(room, room.pending[0].revision, 1200)?.sourceChanged, true)
  assert.equal(room.media.url, file.url)
  assert.deepEqual(saveableQueue(room.videoQueue), [youtube])

  metadata.resolve({ title: youtube.title, duration: 120 })
  const command = await pendingCommand
  assert.throws(() => applyVideoQueueAction(room, command, 1500, 200), { status: 409 })
  assert.equal(room.media.url, file.url)
  assert.deepEqual(saveableQueue(room.videoQueue), [youtube])
})
