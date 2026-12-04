import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MediaError, youtubeMetadataLookup } from '../server/media.js'
import { newRoom, stagePlayback } from '../server/room-state.js'
import { advanceVideoQueue, applyVideoQueueAction, readVideoQueueAction, restoreVideoQueue } from '../server/video-queue.js'
import { saveableQueue } from '../shared/video-queue.js'

const youtubeId = 'M7lc1UVf-VE'
const youtube = { url: 'https://www.youtube.com/watch?v=' + youtubeId, title: 'Сохранённое название', position: 24 }
const file = { url: 'https://media.example/next.mp4', title: 'MP4 · media.example', position: 12 }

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
