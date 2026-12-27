import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, firefox, devices, webkit } from 'playwright'
import { startServer } from '../server/index.js'
import { parseMediaLink, publicVideoTitle, selectMedia, youtubeMetadataLookup } from '../server/media.js'
import { checkControlCommand, checkPlaybackMessage, parseRoomCommand, roomMessageTooLarge } from '../server/room-commands.js'
import {
  addChatMessage, changeSource, chatUpdatesSince, emptyChat, joinRoom, newRoom, observeRutubePlayback, presence,
  roomProfiles, stagePlayback, updateChatReaction, updateChatTyping, updatePeerVisibility, updateRoomProfile,
} from '../server/room-state.js'
import { advanceVideoQueue } from '../server/video-queue.js'
import siteWorker from '../server/worker.js'
import { positionAt } from '../shared/playback.js'
import { DEFAULT_PROFILE_COLOR } from '../shared/room-profile.js'
import { UPLOAD_PART_BYTES } from '../shared/uploads.js'
import { roomHeaders, watchConnection } from './room-client.js'

const MAX_GAP_SECONDS = 1
const VIDEO = '#room-video'
const SAMPLE_YOUTUBE_ID = 'M7lc1UVf-VE'
const SAMPLE_RUTUBE_ID = 'aaf9fbe99fd8400d6096ef5cc1af404c'
const LIVE_SOURCES = {
  mp4: { link: process.env.NRAVE_TEST_MP4_URL ?? 'https://media.w3.org/2010/05/sintel/trailer.mp4', provider: 'file' },
  webm: { link: process.env.NRAVE_TEST_WEBM_URL ?? 'https://media.w3.org/2010/05/sintel/trailer.webm', provider: 'file' },
  youtube: { link: `https://youtu.be/${SAMPLE_YOUTUBE_ID}`, provider: 'youtube' },
  'youtube-buffered': { link: `https://youtu.be/${SAMPLE_YOUTUBE_ID}`, provider: 'youtube', buffered: true },
  vk: { link: process.env.NRAVE_TEST_VK_URL, provider: 'vk' },
  'vk-sdk': { link: 'https://vkvideo.ru/video-10_20', provider: 'vk', fixture: true },
  rutube: { link: process.env.NRAVE_TEST_RUTUBE_URL ?? `https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`, provider: 'rutube' },
}

test('Профиль ограничивает формат аватара и сохраняет совместимость со старыми никами', () => {
  const room = newRoom('test-room', 'host', 0)
  room.nicknames = { host: 'Сохранённый ник' }
  assert.equal(presence(room).members[0].nickname, 'Сохранённый ник')
  const profile = parseRoomCommand(JSON.stringify({ type: 'profile', nickname: 'Новый ник', color: 'mint', avatar: 'data:image/svg+xml,<svg/>' }))
  assert.ok(updateRoomProfile(room, 'host', profile))
  assert.deepEqual(roomProfiles(room).styles, { host: { color: 'mint', avatar: '' } })
  assert.equal(presence(room).members[0].nickname, 'Новый ник')
  assert.equal(updateRoomProfile(room, 'host', profile), false)
  assert.ok(updateRoomProfile(room, 'host', { ...profile, color: DEFAULT_PROFILE_COLOR, avatar: 'data:image/jpeg;base64,/9j/' + 'a'.repeat(7200) }))
  assert.deepEqual(roomProfiles(room).styles, {})
})

test('Проверка команд учитывает формат, права, версии и повторы', () => {
  const room = newRoom('test-room', 'host', 0)
  const seek = { type: 'control', action: 'seek', id: 1, position: 15, mediaVersion: 0, controlVersion: 0 }
  assert.deepEqual(parseRoomCommand(JSON.stringify(seek)), seek)
  assert.equal(parseRoomCommand('{"type":"transfer-control","role":"guest"}'), null)
  room.videoEditors = ['guest']
  assert.equal(parseRoomCommand('{'), null)
  assert.equal(parseRoomCommand('{"type":"resume","id":"1","clientTime":0}'), null)
  assert.equal(parseRoomCommand('{"type":"visibility","hidden":"false"}'), null)
  assert.equal(parseRoomCommand('{"type":"unknown"}'), null)
  assert.equal(roomMessageTooLarge('я'.repeat(4096)), false)
  assert.equal(roomMessageTooLarge('я'.repeat(4097)), true)
  assert.equal(checkPlaybackMessage(room, 'host', seek), 'accepted')
  assert.equal(checkPlaybackMessage(room, 'guest', seek), 'ignored')
  assert.equal(checkPlaybackMessage(room, 'host', { ...seek, mediaVersion: 1 }), 'stale')
  assert.equal(checkPlaybackMessage(room, 'host', { ...seek, controlVersion: 1 }), 'ignored')
  assert.equal(checkPlaybackMessage(room, 'guest', { type: 'prepared', mediaVersion: 0 }), 'ignored')
  assert.equal(checkControlCommand(room, 'host', { ...seek, position: undefined }, undefined, 0), null)

  let state
  for (let id = 1; id <= 12; id += 1) {
    const command = checkControlCommand(room, 'host', { ...seek, id }, state, 0)
    assert.ok(command?.allowed)
    state = command.state
  }
  assert.equal(checkControlCommand(room, 'host', seek, state, 999), null)
  assert.equal(checkControlCommand(room, 'host', { ...seek, id: 13 }, state, 999).limited, true)
  assert.equal(checkControlCommand(room, 'host', { ...seek, id: 13 }, state, 1000).state.count, 1)
})

test('Очередь ждёт видимые плееры, включая загружающиеся, и пропускает свёрнутые вкладки', () => {
  const room = newRoom('test-room', 'host', 0)
  room.peers = { host: { ready: true }, guest: { ready: true }, 'guest-2': { ready: false }, 'guest-3': null }
  room.videoQueue = [{ id: 'next', ...parseMediaLink('https://media.example/next.mp4') }]
  updatePeerVisibility(room, 'guest', true, 0)
  assert.equal(room.peers.guest.ready, false)
  assert.equal(checkPlaybackMessage(room, 'guest', { type: 'ready', mediaVersion: 0, ready: true }), 'ignored')
  stagePlayback(room, 'play', 59, room.active.revision, 0, 100)
  advanceVideoQueue(room, room.pending[0].revision, 1200)
  assert.deepEqual(room.start.waiting, ['host', 'guest-2'])
  updatePeerVisibility(room, 'guest', false, 1300)
  assert.deepEqual(room.start.waiting, ['host', 'guest-2'])
  updatePeerVisibility(room, 'guest-2', true, 1400)
  assert.deepEqual(room.start.waiting, ['host'])
})

test('Часы RUTUBE идут без подтверждения из свёрнутой вкладки управляющего', () => {
  const room = newRoom('test-room', 'host', 0)
  const source = parseMediaLink(`https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`)
  room.peers = { host: { ready: true }, guest: { ready: true } }
  changeSource(room, source, 0)
  stagePlayback(room, 'play', undefined, undefined, 0, 200)
  assert.equal(positionAt(room.pending[0], 1000, null), 0)
  updatePeerVisibility(room, 'host', true, 1000)
  assert.equal(positionAt(room.pending[0], 3000, null), 2)
  changeSource(room, source, 3000)
  stagePlayback(room, 'play', undefined, undefined, 3000, 200)
  assert.equal(positionAt(room.pending[0], 5200, null), 2)
  updatePeerVisibility(room, 'host', false, 5200)
  assert.equal(positionAt(room.pending[0], 6200, null), 3)
})

test('Часы RUTUBE учитывают фактическую позицию ведущего и сохраняют новые команды', () => {
  const room = newRoom('test-room', 'host', 0)
  const { media } = parseMediaLink(`https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`)
  room.peers = { host: { ready: true, rtt: 100 }, guest: { ready: true, rtt: 100 } }
  changeSource(room, { media, position: 484 }, 0)
  stagePlayback(room, 'play', undefined, undefined, 0, 200)
  assert.equal(positionAt(room.pending[0], 4000, null), 484)
  const sample = { position: 484, revision: 2, controlVersion: 0, moving: true }
  assert.equal(observeRutubePlayback(room, 'guest', sample, 4000), false)
  assert.equal(observeRutubePlayback(room, 'host', { ...sample, revision: 1 }, 4000), false)
  observeRutubePlayback(room, 'host', sample, 4000)
  assert.equal(room.active.advancing, true)
  observeRutubePlayback(room, 'host', { ...sample, position: 484.8 }, 4800)
  assert.equal(room.active.advancing, true)
  assert.ok(Math.abs(positionAt(room.active, 4800, null) - 484.8) < 0.1)
  observeRutubePlayback(room, 'host', { ...sample, position: 485, moving: false }, 5100)
  assert.equal(room.active.playing, true)
  assert.equal(positionAt(room.active, 6000, null), 485)
  stagePlayback(room, 'seek', 1580, undefined, 6000, 200)
  assert.equal(observeRutubePlayback(room, 'host', { ...sample, position: 485 }, 6050), false)
  assert.equal(room.pending[0].position, 1580)
})

test('Окончание RUTUBE подтверждает переход после финальной паузы', () => {
  const room = newRoom('test-room', 'host', 0)
  const current = parseMediaLink(`https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`)
  const next = parseMediaLink('https://rutube.ru/video/9f304dd5eed9f5cf5793da2a6549d267/')
  changeSource(room, { ...current, media: { ...current.media, duration: 10 } }, 0)
  room.videoQueue = [{ id: 'next', ...next }]
  stagePlayback(room, 'play', 0, room.active.revision, 0, 100)
  const playingRevision = room.pending[0].revision
  stagePlayback(room, 'pause', 9.65, playingRevision, 8500, 200)

  assert.equal(advanceVideoQueue(room, playingRevision - 1, 8600, 9.65), undefined)
  assert.equal(advanceVideoQueue(room, playingRevision, 8600, 8), undefined)
  assert.equal(room.videoQueue.length, 1)

  assert.equal(advanceVideoQueue(room, playingRevision, 8600, 9.65)?.sourceChanged, true)
  assert.equal(room.media.id, next.media.id)
  assert.equal(room.videoQueue.length, 0)
  assert.ok(room.start)
  assert.equal(advanceVideoQueue(room, playingRevision, 8601, 9.65), undefined)
})

test('Распознавание ссылок и проверка метаданных', async () => {
  const youtube = parseMediaLink('https://youtu.be/M7lc1UVf-VE?t=1m4s')
  assert.equal(youtube.media.id, SAMPLE_YOUTUBE_ID)
  assert.equal(youtube.position, 64)
  const vk = parseMediaLink('https://vk.ru/video_embed.php?oid=-123&amp;id=456&amp;hash=example&amp;hd=2')
  assert.equal(vk.media.embedUrl, 'https://vk.ru/video_embed.php?oid=-123&id=456&hash=example&hd=2&js_api=1')
  const rutube = parseMediaLink(`https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/?t=12`)
  assert.equal(rutube.media.provider, 'rutube')
  assert.equal(rutube.position, 12)
  assert.equal(rutube.media.embedUrl, `https://rutube.ru/play/embed/${SAMPLE_RUTUBE_ID}?t=12`)
  const rutubeEmbed = parseMediaLink(`https://rutube.ru/play/embed/${SAMPLE_RUTUBE_ID}/?p=test-only&amp;t=8&amp;autoplay=true`)
  assert.equal(rutubeEmbed.media.url, `https://rutube.ru/video/private/${SAMPLE_RUTUBE_ID}/?p=test-only`)
  assert.equal(rutubeEmbed.media.embedUrl, `https://rutube.ru/play/embed/${SAMPLE_RUTUBE_ID}/?p=test-only&t=8`)
  assert.equal(parseMediaLink(`https://rutube.ru/shorts/${SAMPLE_RUTUBE_ID}/`).media.provider, 'rutube')
  assert.throws(() => parseMediaLink(`https://rutube.ru/video/private/${SAMPLE_RUTUBE_ID}/`), /полная ссылка/)
  assert.throws(() => parseMediaLink(`https://rutube.ru.example/video/${SAMPLE_RUTUBE_ID}/`), /прямые ссылки/)
  const file = parseMediaLink('https://media.example/a/clip.MP4?token=example#t=2.5')
  assert.equal(file.position, 2.5)
  assert.equal(file.media.url, 'https://media.example/a/clip.MP4?token=example')
  assert.throws(() => parseMediaLink('https://youtube.com.example/watch?v=M7lc1UVf-VE'), /прямые ссылки/)
  assert.throws(() => parseMediaLink('http://media.example/video.mp4'), /HTTPS/)
  await assert.rejects(youtubeMetadataLookup('')(SAMPLE_YOUTUBE_ID), /нужен ключ/)
})

test('Названия VK Видео и RUTUBE получаются по проверенным адресам', async () => {
  const vk = 'https://vkvideo.ru/video-10_20'
  const rutube = `https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`
  const rutubePrivate = `https://rutube.ru/video/private/${SAMPLE_RUTUBE_ID}/?p=test-only`
  const lookup = (media) => publicVideoTitle(media, async (endpoint, options) => {
    assert.equal(options.redirect, 'error')
    if (endpoint.hostname === 'api.vk.com') {
      assert.equal(endpoint.pathname, '/method/video.getOembed')
      assert.equal(endpoint.searchParams.get('url'), vk)
      return Response.json({ response: { title: '  Анна Каренина\n 2020  ' } })
    }
    assert.equal(endpoint.origin, 'https://rutube.ru')
    if (media.url === rutubePrivate) {
      assert.equal(endpoint.pathname, `/api/play/options/${SAMPLE_RUTUBE_ID}/`)
      assert.equal(endpoint.searchParams.get('p'), 'test-only')
    } else {
      assert.equal(endpoint.pathname, `/api/video/${SAMPLE_RUTUBE_ID}/`)
      assert.equal(endpoint.search, '')
    }
    return Response.json({ title: 'Название ролика RUTUBE' })
  })
  const selected = await selectMedia({ url: vk })
  assert.equal(selected.media.title, 'VK Видео')
  assert.equal(await lookup(selected.media), 'Анна Каренина 2020')
  const embed = await selectMedia({ url: 'https://vkvideo.ru/video_ext.php?oid=-10&id=20&hash=test-only&t=4' })
  assert.equal(await lookup(embed.media), 'Анна Каренина 2020')
  assert.equal(embed.position, 4)
  assert.equal(await lookup(parseMediaLink(rutube).media), 'Название ролика RUTUBE')
  assert.equal(await lookup(parseMediaLink(rutubePrivate).media), 'Название ролика RUTUBE')
  assert.equal(await publicVideoTitle(selected.media, async () => new Response(null, { status: 503 })), '')
})

test('VK Видео и RUTUBE открываются до получения названия и обновляются из кеша', { timeout: 35_000 }, async (t) => {
  const vk = 'https://vkvideo.ru/video-10_20'
  const rutube = `https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`
  const vkReady = Promise.withResolvers()
  const rutubeReady = Promise.withResolvers()
  const requests = []
  const app = await startServer({
    port: 0,
    async videoTitleRequest(url) {
      requests.push(url.hostname)
      if (url.hostname === 'api.vk.com') {
        await vkReady.promise
        return Response.json({ response: { title: 'Название VK' } })
      }
      assert.equal(url.hostname, 'rutube.ru')
      await rutubeReady.promise
      return Response.json({ title: 'Название RUTUBE' })
    },
  })
  t.after(async () => {
    vkReady.resolve()
    rutubeReady.resolve()
    await app.close()
  })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const host = await browser.newPage()
  watchConnection(host)
  await host.route(/https:\/\/(?:vkvideo\.ru|rutube\.ru)\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Тестовый плеер</title>' }))
  await host.goto(app.origin)
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  await host.waitForURL(/\/r\/[A-Za-z0-9_-]{16}$/)
  await host.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected')
  const id = new URL(host.url()).pathname.split('/').at(-1)
  const post = async (operation, data) => {
    const result = await host.request.post(`${app.origin}/api/rooms/${id}/${operation}`, {
      data, headers: roomHeaders(host, app.origin), timeout: 5000,
    })
    assert.equal(result.status(), 200)
  }
  const waitForTitle = (title) => host.waitForFunction((expected) =>
    document.getElementById('media-title')?.textContent === expected, title)

  await post('source', { url: vk })
  await waitForTitle('VK Видео')
  await post('queue', { action: 'add', url: vk })
  assert.deepEqual(requests, ['api.vk.com'])
  await post('source', { url: rutube })
  await waitForTitle('RUTUBE')
  const frame = await host.locator('#player-stage iframe').elementHandle()
  const tools = host.locator('.frame-fit, #room-menu-toggle')
  const opacity = () => tools.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).opacity))
  const toggle = host.locator('#room-menu-toggle')
  assert.equal((await toggle.boundingBox()).y, 54)
  await toggle.hover()
  await host.mouse.move(300, 300, { steps: 12 })
  await host.waitForTimeout(700)
  assert.deepEqual(await opacity(), ['1', '1'])
  await host.waitForFunction(() => getComputedStyle(document.querySelector('.frame-fit')).opacity === '0', null, { timeout: 1500 })
  assert.deepEqual(await opacity(), ['0', '0'])
  for (const x of [10, host.viewportSize().width / 2, host.viewportSize().width - 10]) {
    await host.mouse.move(x, 2)
    assert.deepEqual(await opacity(), ['1', '1'])
    await host.mouse.move(x, 250)
    await host.waitForFunction(() => getComputedStyle(document.querySelector('.frame-fit')).opacity === '0', null, { timeout: 2000 })
  }
  await host.mouse.move(host.viewportSize().width - 2, 70)
  assert.deepEqual(await opacity(), ['1', '1'])
  const queue = await openVideoQueue(host)
  await queue.getByRole('button', { name: 'Убрать из очереди Видео 1', exact: true }).click()

  vkReady.resolve()
  await queue.getByText('Название VK', { exact: true }).waitFor()
  assert.ok(await queue.getByRole('group', { name: 'Подтверждение удаления' }).isVisible())
  assert.equal(await host.locator('#media-title').textContent(), 'RUTUBE')
  rutubeReady.resolve()
  await waitForTitle('Название RUTUBE')
  assert.ok(await frame.evaluate((element) => element.isConnected && element.title === 'Название RUTUBE'))
  await (await frame.contentFrame()).evaluate(() => {
    parent.postMessage({ type: 'player:error', data: { type: 'blocked_by_copyright' } }, '*')
  })
  const sourceLink = host.locator('#player-source')
  await sourceLink.waitFor()
  assert.equal(await sourceLink.getAttribute('href'), rutube)
  assert.equal(await host.locator('#player-action').isVisible(), false)

  await post('source', { url: vk })
  await waitForTitle('Название VK')
  await sourceLink.waitFor({ state: 'hidden' })
  assert.deepEqual(requests, ['api.vk.com', 'rutube.ru'])
})

async function trackMedia(page) {
  await page.addInitScript(() => {
    window.mediaEvents = []
    for (const name of ['playing', 'pause', 'seeked']) {
      document.addEventListener(name, (event) => {
        if (event.target instanceof HTMLVideoElement) {
          // A queued playing event can arrive after the host paused to wait for a shared start.
          if (name === 'playing' && event.target.paused) return
          window.mediaEvents.push({
            name, at: performance.timeOrigin + performance.now(), position: event.target.currentTime,
          })
        }
      }, true)
    }
  })
}

async function delayRoomMessages(page, delayMs, downMs = delayMs) {
  let connection
  await page.routeWebSocket(/\/api\/rooms\/[^/]+\/socket$/, (client) => {
    const server = client.connectToServer()
    const wire = { client, server, blocked: false, skipType: null, skipOutgoing: null }
    connection = wire
    async function forward(message, destination, latency) {
      await wait(latency)
      if (wire.blocked) return
      try { await destination.send(message) } catch { /* A closed test connection cannot receive in-flight frames. */ }
    }
    client.onMessage((message) => {
      if (wire.skipOutgoing && typeof message === 'string' && JSON.parse(message).type === wire.skipOutgoing) {
        wire.skipOutgoing = null
        return
      }
      return forward(message, server, delayMs)
    })
    server.onMessage(async (message) => {
      if (wire.skipType && typeof message === 'string' && JSON.parse(message).type === wire.skipType) {
        wire.skipType = null
        return
      }
      await forward(message, client, downMs)
    })
  })
  return {
    disconnect() {
      assert.ok(connection, 'Соединение участника открыто')
      const { client, server } = connection
      connection.blocked = true
      return Promise.all([client.close({ code: 1012 }), server.close({ code: 1012 })])
    },
    blackout() { connection.blocked = true },
    dropNext(type) { connection.skipType = type },
    dropNextOutgoing(type) { connection.skipOutgoing = type },
  }
}

test('Заставка объединяет вход и загрузку, а при обрыве оставляет кадр на месте', { timeout: 25000 }, async (t) => {
  const app = await startServer({ port: 0 })
  t.after(() => app.close())
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1024, height: 550 } })
  const wire = await delayRoomMessages(page, 5)
  const join = Promise.withResolvers()
  const media = Promise.withResolvers()
  await page.route('**/join', async route => { await join.promise; await route.continue() })
  await page.route('**/demo.webm*', async route => { await media.promise; await route.continue() })
  await page.goto(app.origin)
  await page.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  const loading = page.locator('#connection')
  await loading.waitFor({ state: 'attached' })
  await wait(200)
  assert.equal(await loading.isVisible(), false)
  await loading.waitFor()
  assert.equal(await loading.innerText(), 'Подключаемся к комнате')
  join.resolve()
  await page.locator('#connection[data-state="connected"]').waitFor()
  assert.equal(await loading.innerText(), 'Загружаем видео')
  assert.equal(await page.locator('#player-message').isVisible(), false)
  media.resolve()
  await loading.waitFor({ state: 'hidden' })
  const video = page.locator('#room-video')
  const frame = await video.boundingBox()
  await wire.disconnect()
  await page.getByText('Восстанавливаем связь', { exact: true }).waitFor()
  assert.deepEqual(await video.boundingBox(), frame)
  await page.getByRole('button', { name: 'Подключиться снова' }).click()
  await page.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
  await page.locator('#player-message').waitFor({ state: 'hidden' })
})

async function clearMediaEvents(pages) {
  await Promise.all(pages.map((page) => page.evaluate(() => { window.mediaEvents.length = 0 })))
}

async function eventGap(pages, name, minPosition = 0, after) {
  const occurred = await Promise.all(pages.map(async (page) => {
    const event = await page.waitForFunction(({ name, minPosition, after }) => {
      const afterIndex = after ? window.mediaEvents.findIndex((item) => item.name === after) : -1
      if (after && afterIndex === -1) return false
      return window.mediaEvents.find((item, index) => index > afterIndex && item.name === name && item.position >= minPosition)
    }, { name, minPosition, after }, { timeout: after ? 16_000 : 5000 })
    return event.jsonValue()
  }))
  const seconds = Math.abs(occurred[0].at - occurred[1].at) / 1000
  assert.ok(seconds <= MAX_GAP_SECONDS, `${name}: разница ${seconds.toFixed(3)} с`)
  return seconds
}

async function positions(pages, selector = VIDEO) {
  return Promise.all(pages.map((page) => page.locator(selector).first().evaluate((video) => ({
    position: video.currentTime, paused: video.paused,
  }))))
}

async function sampleGap(pages, { paused, samples = 1, selector = VIDEO } = {}) {
  let max = 0
  for (let sample = 0; sample < samples; sample += 1) {
    const [host, guest] = await positions(pages, selector)
    assert.equal(host.paused, paused, 'Режим плеера ведущего')
    assert.equal(guest.paused, paused, 'Режим плеера гостя')
    const seconds = Math.abs(host.position - guest.position)
    assert.ok(seconds <= MAX_GAP_SECONDS, `Разница позиций ${seconds.toFixed(3)} с (${host.position.toFixed(3)} и ${guest.position.toFixed(3)} с)`)
    max = Math.max(max, seconds)
    if (sample + 1 < samples) await wait(110)
  }
  return max
}

async function networkTrace(browser) {
  const page = await browser.newPage()
  try {
    const response = await page.goto('https://www.cloudflare.com/cdn-cgi/trace', { timeout: 15_000 })
    assert.ok(response?.ok(), 'HTTPS-проверка выхода из браузера')
    const trace = await page.locator('body').innerText()
    const ip = trace.match(/^ip=(.+)$/m)?.[1]
    const edge = trace.match(/^colo=(\w+)$/m)?.[1]
    assert.ok(ip && edge, 'Адрес выхода и узел Cloudflare определены')
    return { ip, edge }
  } finally {
    await page.close()
  }
}

function playVideo(context, selector = VIDEO) {
  return context.locator(selector).first().evaluate(async (video) => {
    try { await video.play() } catch (error) { if (error.name !== 'AbortError') throw error }
  })
}

function pauseVideo(context, selector = VIDEO) {
  return context.locator(selector).first().evaluate((video) => video.pause())
}

function seekTo(context, position, selector = VIDEO) {
  return context.locator(selector).first().evaluate((video, time) => { video.currentTime = time }, position)
}

async function copyInvite(host, { blocked = false } = {}) {
  await host.locator('#invite-room').waitFor({state:'attached'})
  await revealGlassMenu(host)
  const copy = host.locator('#invite-room')
  await copy.waitFor({ state: 'visible' })
  assert.equal(await copy.getAttribute('title'), 'Скопировать приглашение')
  await host.evaluate((blocked) => {
    delete window.testInviteLink
    const capture = (text) => {
      if (blocked) throw new DOMException('Clipboard permission denied', 'NotAllowedError')
      window.testInviteLink = text
    }
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        async write([item]) { capture(await (await item.getType('text/plain')).text()) },
        async writeText(value) { capture(value) },
      },
    })
  }, blocked)
  await copy.click()
  const fallback = host.getByLabel('Ссылка-приглашение')
  let inviteUrl
  if (blocked) {
    await fallback.waitFor({ state: 'visible' })
    inviteUrl = await fallback.inputValue()
    await host.getByRole('button', { name: 'Закрыть приглашение' }).click()
  } else {
    await host.waitForFunction(() => window.testInviteLink && !document.querySelector('#invite-room').disabled)
    assert.equal(await host.getByText('Ссылка скопирована', { exact: true }).count(), 0)
    inviteUrl = await host.evaluate(() => window.testInviteLink)
    assert.equal(await fallback.isHidden(), true)
  }
  assert.match(inviteUrl, /\/r\/[A-Za-z0-9_-]{16}#invite=[A-Za-z0-9_-]{32}$/)
  return inviteUrl
}

async function openRoom(host, guest, origin, waitForVideo = true, resume = false) {
  watchConnection(host)
  await host.goto(origin)
  await host.locator(resume ? '#resume-room' : '#create-room').click()
  const inviteUrl = await copyInvite(host)
  await guest.goto(inviteUrl)
  const timeout = origin.startsWith('https:') ? 20_000 : 10_000
  await Promise.all([host, guest].map((page) => page.waitForFunction((waitForVideo) =>
    document.querySelector('#member-count')?.textContent === '2 / 2'
      && document.querySelector('#connection')?.dataset.state === 'connected'
      && (!waitForVideo || document.querySelector('#peer-status')?.dataset.state === 'ready'),
  waitForVideo, { timeout }).catch(async (error) => {
    const status = await page.evaluate(() => ({
      connection: document.querySelector('#connection')?.dataset.state,
      members: document.querySelector('#member-count')?.textContent,
      peer: document.querySelector('#peer-status')?.title,
      page: document.title,
    })).catch(() => null)
    throw new Error('Тайм-аут входа в комнату ' + JSON.stringify(status), { cause: error })
  })))
  assert.equal(new URL(guest.url()).hash, '', 'Удалён токен из адресной строки')
  assert.equal(await guest.locator('.player-panel .controls').count(), 0)
  return inviteUrl
}

async function revealGlassMenu(page) {
  if (await page.locator('.glass-room #room-menu[data-open=false]').count()) await page.click('#room-menu-toggle')
}

async function openManagement(page) {
  await openRoomMenuInPlace(page)
  if (await page.locator('.glass-room').count()) await page.click('#show-participants')
}

async function openRoomMenuInPlace(page) {
  const toggle = page.getByRole('button', { name: 'Действия комнаты' })
  const measureLayout = () => page.evaluate(() => ['.room-header', '#player-stage', '#chat-panel'].map((selector) =>
    document.querySelector(selector).getBoundingClientRect().toJSON()))
  const before = await measureLayout()
  await toggle.click()
  await page.waitForFunction(() => {
    const panel = document.querySelector('#room-menu-panel')
    const list = document.querySelector('.room-menu-list')
    const brand = document.querySelector('.room-header .brand').getBoundingClientRect()
    const toggle = document.querySelector('#room-menu-toggle')
    const button = toggle.getBoundingClientRect()
    const listBox = list.getBoundingClientRect()
    const items = Array.from(list.children).filter((item) => !item.hidden).map((item) => item.getBoundingClientRect())
    if (toggle.closest('.glass-room')) return !panel.inert && listBox.top >= button.bottom && listBox.right <= innerWidth + 1
      && items.every((item, i) => item.width > 200 && (!i || item.top >= items[i-1].bottom))
    const placed = toggle.closest('.player-panel')
      ? listBox.top >= button.bottom && listBox.left >= 0 && listBox.right <= innerWidth + 1
      : listBox.left >= brand.right && listBox.right <= button.left && Math.abs(listBox.top - button.top) < 1
    return !panel.inert && panel.clientWidth >= list.offsetWidth && placed
      && items.length >= 2 && items.every((item) => Math.abs(item.top - items[0].top) < 1 && item.width >= 40)
  }, undefined, { timeout: 5000 })
  assert.deepEqual(await measureLayout(), before, 'Шапка, видео и чат остаются на месте')
  return toggle
}

async function openVideoLinks(page) {
  const picker = page.getByRole('region', { name: 'Видео и очередь', exact: true })
  if (!await picker.isVisible()) await revealGlassMenu(page)
  if (!await picker.isVisible()) await page.getByRole('button', { name: 'Видео', exact: true }).click()
  return picker
}

async function openVideoQueue(page) {
  const picker = await openVideoLinks(page)
  const queue = picker.getByRole('region', { name: 'Очередь', exact: true })
  if (!await queue.isVisible()) await picker.getByRole('button', { name: 'Очередь видео', exact: true }).click()
  return queue
}

function closeTestRoom(t, host, guest, origin) {
  watchConnection(host)
  t.after(async () => {
    const match = host.url().match(/\/r\/([A-Za-z0-9_-]{16})\/?$/)
    if (match) await host.request.post(`${origin}/api/rooms/${match[1]}/close`, { headers: roomHeaders(host, origin) }).catch(() => {})
    await Promise.all([host.close(), guest?.close()])
  })
}

async function runScenario(t, hostBrowser, guestBrowser, origin, options) {
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  closeTestRoom(t, host, guest, origin)
  const pages = [host, guest]
  const errors = []
  await Promise.all(pages.map(async (page) => {
    page.on('pageerror', (error) => errors.push(error.message))
    await trackMedia(page)
  }))
  const network = options.delayMs ? await delayRoomMessages(guest, options.delayMs) : null

  const socket = host.waitForEvent('websocket', { predicate: (connection) => connection.url().includes('/api/rooms/') })
  const inviteUrl = await openRoom(host, guest, origin)
  assert.equal(new URL((await socket).url()).protocol, origin.startsWith('https:') ? 'wss:' : 'ws:')
  const eventGaps = []
  const positionGaps = []
  for (let round = 0; round < 3; round += 1) {
    await clearMediaEvents(pages)
    await playVideo(host)
    eventGaps.push(await eventGap(pages, 'playing'))
    positionGaps.push(await sampleGap(pages, { paused: false, samples: 9 }))

    await clearMediaEvents(pages)
    const playingSeek = 22 + round * 2
    await seekTo(host, playingSeek)
    eventGaps.push(await eventGap(pages, 'seeked', playingSeek - 0.03))
    positionGaps.push(await sampleGap(pages, { paused: false, samples: 4 }))

    await clearMediaEvents(pages)
    await pauseVideo(host)
    eventGaps.push(await eventGap(pages, 'pause'))
    positionGaps.push(await sampleGap(pages, { paused: true }))

    await clearMediaEvents(pages)
    const pausedSeek = 38 + round * 2
    await seekTo(host, pausedSeek)
    eventGaps.push(await eventGap(pages, 'seeked', pausedSeek - 0.03))
    positionGaps.push(await sampleGap(pages, { paused: true }))
    for (const { position } of await positions(pages)) {
      assert.ok(Math.abs(position - pausedSeek) < 0.1, `Позиция после перемотки ${position.toFixed(3)} с`)
    }
  }

  await clearMediaEvents(pages)
  await playVideo(host)
  eventGaps.push(await eventGap(pages, 'playing'))
  await guest.reload()
  await guest.waitForFunction(() => {
    const video = document.querySelector('#room-video')
    return video && !video.paused && video.currentTime >= 42
  }, undefined, { timeout: 5000 })
  positionGaps.push(await sampleGap(pages, { paused: false, samples: 6 }))

  if (network) {
    await network.disconnect()
    await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'reconnecting')
    await guest.waitForFunction(() =>
      document.querySelector('#connection')?.dataset.state === 'connected'
        && document.querySelector('#room-video')?.paused === false,
    undefined, { timeout: 5000 })
    positionGaps.push(await sampleGap(pages, { paused: false, samples: 6 }))
  }

  const third = await guestBrowser.newPage()
  t.after(() => third.close())
  await third.goto(inviteUrl.split('#')[0])
  const alert = await third.getByRole('alert').textContent()
  assert.match(alert, /действующее приглашение/)
  assert.deepEqual(errors, [], 'Ошибки JavaScript в браузерах')

  const sampleCount = 3 * 15 + (network ? 12 : 6)
  t.diagnostic(`Максимум по позициям ${(Math.max(...positionGaps) * 1000).toFixed(0)} мс. Число замеров ${sampleCount}.`)
  t.diagnostic(`Максимум между событиями плееров ${(Math.max(...eventGaps) * 1000).toFixed(0)} мс (${eventGaps.length} команд).`)
}

function setHidden(page, hidden) {
  return page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

function waitForPosition(page, position, paused) {
  return page.waitForFunction(({ position, paused }) => {
    const video = document.querySelector('#room-video')
    return document.querySelector('#connection')?.dataset.state === 'connected'
      && video && video.paused === paused && video.currentTime >= position - 0.05 && !video.seeking
  }, { position, paused }, { timeout: 8500 })
}

function chatMessage(page, text) {
  return page.locator('#chat-messages .message-text').and(page.getByText(text, { exact: true }))
}

function chatRow(page, text) {
  return page.locator('#chat-messages li').filter({ has: page.locator('.message-text').and(page.getByText(text, { exact: true })) })
}

function savedQueue(page) {
  return page.evaluate(() => {
    const room = localStorage.getItem('nrave-saved-queue-room')
    return JSON.parse(localStorage.getItem(`nrave-saved-queue:${room}`) ?? '[]')
  })
}

async function assertMessageFooter(row, reactionCount = 0) {
  assert.ok(await row.evaluate((message, reactionCount) => {
    const bubble = message.querySelector('.message-bubble')
    if (bubble?.querySelector('time')) return false
    const text = bubble?.querySelector('.message-text')
    if (!text) return false
    const frame = bubble.getBoundingClientRect()
    const textBottom = text.getBoundingClientRect().bottom
    const chips = Array.from(bubble.querySelectorAll('.message-reactions button'))
    return chips.length === reactionCount && chips.every((chip) => {
        const box = chip.getBoundingClientRect()
        return !chip.parentElement.closest('button') && box.top >= textBottom && box.left > frame.left
          && box.right <= frame.right && box.bottom <= frame.bottom
      })
  }, reactionCount), 'Реакции помещаются в сообщении и не перекрывают текст')
}

async function sendChat(page, text, shortcut = false) {
  const input = page.getByRole('textbox', { name: 'Сообщение' })
  await input.fill(text)
  if (shortcut) await input.press('Enter')
  else await page.getByRole('button', { name: 'Отправить', exact: true }).click()
}

test('Свайп отвечает в чате, а очередь и профили возвращаются в новой комнате', { timeout: 85_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const desktop = await firefox.launch()
  const mobile = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const host = await desktop.newPage()
  const guest = await mobile.newPage({ ...devices['iPhone 12'] })
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([desktop.close(), mobile.close(), app.close?.()]))
  await openRoom(host, guest, app.origin, false)

  async function setProfile(page, nickname, withAvatar = false) {
    const menu = await openRoomMenuInPlace(page)
    const desktop = await page.locator('.glass-room').count()
    const tab = desktop && page.context().waitForEvent('page')
    await page.getByRole('button', { name: 'Настройки', exact: true }).click()
    if (tab) page = await tab
    const panel = page.locator('#room-settings')
    await panel.waitFor()
    const bounds = await panel.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width)
    await page.getByRole('textbox', { name: 'Никнейм', exact: true }).fill(nickname)
    if (withAvatar) {
      await panel.locator('label[data-profile-color="mint"] span').click()
      await panel.locator('#room-avatar-file').setInputFiles({
        name: 'avatar.png', mimeType: 'image/png', buffer: await readFile(new URL('../public/nrave-icon-192.png', import.meta.url)),
      })
      await panel.locator('.room-avatar img').waitFor()
    }
    await panel.getByRole('button', { name: 'Сохранить', exact: true }).click()
    if (tab) {
      await page.getByText('Настройки сохранены').waitFor()
      await page.close()
    } else {
      await panel.waitFor({ state: 'hidden' })
      await menu.click()
    }
  }
  await setProfile(host, 'Лунный киноман', true)
  await setProfile(guest, 'Тихий зритель 🍿')
  const hostHeading = host.getByRole('heading', { name: 'Тихий зритель 🍿', exact: true })
  await hostHeading.waitFor({ state: 'attached' })
  if (await host.locator('.chat-launcher').isVisible()) await host.hover('.chat-launcher')
  assert.ok(await guest.locator('.chat-heading').isHidden())

  const message = 'Классный кадр?'
  await sendChat(host, message)
  await sendChat(host, 'А следующий?')
  const incomingRow = chatRow(guest, message)
  const incoming = incomingRow.locator('.message-bubble')
  await chatMessage(guest, 'А следующий?').waitFor()
  const author = incomingRow.locator('.message-author')
  const avatar = incomingRow.locator('.room-avatar img')
  await author.filter({ hasText: 'Лунный киноман' }).waitFor({ state: 'attached' })
  assert.ok(await author.isHidden())
  assert.equal(await avatar.evaluate((image) => image.decode().then(() => image.naturalWidth)), 80)
  assert.equal(await incomingRow.getAttribute('data-profile-color'), 'mint')
  assert.ok(await chatRow(guest, 'А следующий?').locator('.message-author').isHidden())
  assert.ok(await chatRow(guest, 'А следующий?').locator('.room-avatar').isHidden())
  assert.equal(await chatRow(host, message).locator('.message-author, .room-avatar').count(), 0)
  await setProfile(host, 'Северный зритель')
  await author.filter({ hasText: 'Северный зритель' }).waitFor({ state: 'attached' })
  assert.ok(await author.isHidden())
  const touch = await guest.context().newCDPSession(guest)
  async function swipe(bubble, dx, dy, startX) {
    const box = await bubble.boundingBox()
    const x = startX ?? box.x + Math.min(24, box.width / 2)
    const y = box.y + Math.min(16, box.height / 2)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (const fraction of [0.45, 1]) await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x: x + dx * fraction, y: y + dy * fraction }],
    })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  const logBox = await guest.locator('#chat-log').boundingBox()
  const incomingBox = await incoming.boundingBox()
  const blankX = logBox.x + logBox.width - 32
  assert.ok(blankX - 65 > incomingBox.x + incomingBox.width, 'Жест целиком проходит за пузырём')
  await swipe(incoming, 4, -54, blankX)
  assert.ok(await guest.locator('#chat-reply').isHidden())
  await swipe(incoming, 65, 4)
  await guest.locator('#chat-reply').waitFor({ state: 'visible' })
  assert.equal(await guest.locator('#chat-reply-text').textContent(), message)
  await guest.getByRole('button', { name: 'Отменить ответ', exact: true }).click()
  await swipe(incoming, -65, 4, blankX)
  await guest.locator('#chat-reply').waitFor({ state: 'visible', timeout: 5000 })
  assert.equal(await guest.locator('#chat-reply-text').textContent(), message)
  assert.ok(await guest.locator('#chat-input').evaluate((field) => field === document.activeElement))
  const answer = 'Да, классный кадр'
  await sendChat(guest, answer, true)
  await chatRow(host, answer).locator('.message-quote').waitFor()
  assert.equal(await chatRow(host, answer).locator('.message-quote').textContent(), message)
  assert.equal(await chatRow(guest, answer).locator('.message-author').count(), 0)
  await guest.locator('#chat-reply').waitFor({ state: 'hidden' })
  await swipe(chatRow(guest, answer).locator('.message-bubble'), -65, 4)
  await guest.locator('#chat-reply').waitFor({ state: 'visible' })
  assert.equal(await guest.locator('#chat-reply-text').textContent(), answer)
  await guest.getByRole('button', { name: 'Отменить ответ', exact: true }).click()
  await touch.detach()

  const sources = ['https://nrave-queue.test/first.mp4', 'https://nrave-queue.test/second.webm']
  await openVideoLinks(host)
  for (const [index, url] of sources.entries()) {
    await host.getByLabel('Ссылка на видео', { exact: true }).fill(`${url}#t=${12 + index}`)
    await host.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
    await host.waitForFunction((count) => document.querySelector('#queue-count').textContent === String(count), index + 1)
  }
  const oldRoom = host.url()
  await openManagement(host)
  await host.getByRole('button', { name: 'Закрыть комнату', exact: true }).click()
  await host.getByRole('dialog', { name: 'Закрыть комнату?' }).getByRole('button', { name: 'Закрыть комнату', exact: true }).click()
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).waitFor()

  await host.evaluate(() => localStorage.setItem('nrave-watch-bookmark', JSON.stringify({
    kind: 'link', title: 'Просмотр', url: 'https://nrave-queue.test/previous.mp4', position: 5,
  })))
  await openRoom(host, guest, app.origin, false, true)
  assert.notEqual(host.url(), oldRoom)
  await hostHeading.waitFor({ state: 'attached' })
  if (await host.locator('.chat-launcher').isVisible()) await host.hover('.chat-launcher')
  await sendChat(host, message)
  await author.filter({ hasText: 'Северный зритель' }).waitFor({ state: 'attached' })
  assert.ok(await author.isHidden())
  assert.equal(await avatar.evaluate((image) => image.decode().then(() => image.naturalWidth)), 80)
  assert.equal(await incomingRow.getAttribute('data-profile-color'), 'mint')
  for (const page of [host, guest]) {
    await openVideoQueue(page)
    await page.locator('#queue-items li').nth(1).waitFor()
    assert.deepEqual(await page.locator('#queue-items strong').allTextContents(), ['first.mp4', 'second.webm'])
  }
  const saved = await savedQueue(host)
  assert.deepEqual(saved.map(({ url, position }) => ({ url, position })), sources.map((url, index) => ({ url, position: 12 + index })))
})

test('Очередь восстанавливается после закрытия другой комнаты и вкладки', { timeout: 60_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const context = await browser.newContext()
  const rooms = []
  t.after(async () => {
    for (const room of rooms) {
      await context.request.post(`${app.origin}/api/rooms/${room}/close`, { headers: { Origin: app.origin } }).catch(() => {})
    }
    await browser.close()
    await app.close?.()
  })

  async function createRoom(resume = false) {
    const page = await context.newPage()
    await page.goto(app.origin)
    await page.locator(resume ? '#resume-room' : '#create-room').click()
    await page.waitForURL(/\/r\/[A-Za-z0-9_-]{16}$/)
    rooms.push(new URL(page.url()).pathname.split('/')[2])
    await page.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected')
    return page
  }

  const earlier = await createRoom()
  const first = await createRoom()
  const url = 'https://nrave-queue.test/first.mp4'
  await openVideoLinks(first)
  await first.getByLabel('Ссылка на видео', { exact: true }).fill(`${url}#t=12`)
  await first.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
  await first.locator('#queue-count').waitFor({ state: 'visible' })

  await openManagement(earlier)
  await earlier.getByRole('button', { name: 'Закрыть комнату', exact: true }).click()
  const confirmation = earlier.getByRole('dialog', { name: 'Закрыть комнату?' })
  await confirmation.getByRole('button', { name: 'Закрыть комнату', exact: true }).click()
  await earlier.getByRole('button', { name: 'Создать комнату', exact: true }).waitFor()
  await first.evaluate(() => localStorage.setItem('nrave-watch-bookmark', JSON.stringify({
    kind: 'link', title: 'Просмотр', url: 'https://nrave-queue.test/previous.mp4', position: 5,
  })))
  await first.close()

  const next = await createRoom(true)
  await openVideoQueue(next)
  await next.locator('#queue-items').getByText('first.mp4', { exact: true }).waitFor()
  const saved = await savedQueue(next)
  assert.deepEqual(saved.map(({ url, position }) => ({ url, position })), [{ url, position: 12 }])
  await next.getByRole('button', { name: 'Убрать из очереди first.mp4', exact: true }).click()
  await next.getByRole('button', { name: 'Убрать', exact: true }).click()
  await next.locator('#queue-empty').waitFor()
  await next.close()

  const last = await createRoom()
  await openVideoQueue(last)
  await last.locator('#queue-empty').waitFor()
  assert.equal(await last.locator('#queue-items li').count(), 0)
  assert.equal(new Set(rooms).size, 4)
})

test('Чат разрешает отвечать на свои и чужие сообщения из текущей истории', () => {
  const now = Date.UTC(2026, 10, 29, 10, 55)
  const room = newRoom('test-room', 'test-host', now)
  room.peers.host = { ready: true }
  const first = addChatMessage(room, 'host', { id: 'a'.repeat(24), epoch: 0, text: 'Начало чата' }, now).update.entry
  assert.equal(first.sentAt, now)
  const draft = { id: 'b'.repeat(24), epoch: 0, text: 'Ответ', replyTo: first.sequence }
  const selfReply = addChatMessage(room, 'host', draft, now).update.entry
  assert.deepEqual(selfReply.reply, { sequence: first.sequence, role: 'host', text: first.text })
  assert.equal(addChatMessage(room, 'guest', { ...draft, replyTo: selfReply.sequence + 1 }, now).response.type, 'chat-error')
  const originalReply = addChatMessage(room, 'guest', draft, now + 1000).update.entry
  assert.deepEqual(originalReply.reply, { sequence: first.sequence, role: 'host', text: first.text })
  const retry = addChatMessage(room, 'guest', draft, now + 3000).response.entry
  assert.deepEqual(retry, originalReply)
  assert.equal(updateChatTyping(room, 'host', { epoch: 0, typing: true }, now), true)
  assert.ok(presence(room, now + 1000).members.find(({ role }) => role === 'host').typingFor > 0)
  room.chat = emptyChat(1)
  assert.equal(presence(room, now + 1000).members.find(({ role }) => role === 'host').typingFor, 0)
  assert.equal(addChatMessage(room, 'guest', draft, now + 1000).response.type, 'chat-error')
})

test('Приглашение заполняет семь гостевых мест, а занятые места привязаны к сессии', () => {
  const now = Date.now()
  const room = newRoom('room', 'host-session', now)
  room.invite = { hash: 'shared-invite', expiresAt: now + 1000 }
  assert.equal(joinRoom(room, 'new', null, now).status, 403)
  for (let guest = 1; guest <= 7; guest += 1) {
    const session = `guest-session-${guest}`
    const result = joinRoom(room, session, 'shared-invite', now)
    assert.deepEqual(result, { role: guest === 1 ? 'guest' : `guest-${guest}`, joined: true })
    assert.deepEqual(joinRoom(room, session, null, now + 2000), { role: result.role })
  }
  assert.equal(joinRoom(room, 'new', 'shared-invite', now).status, 409)
  assert.equal(joinRoom(room, 'new', 'shared-invite', now + 2000).status, 410)
  assert.equal(presence(room, now).members.length, 8)
})

test('Две комнаты работают одновременно, а три гостя входят по одному приглашению', { timeout: 65_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => Promise.all([browser.close(), app.close()]))
  const hostContext = await browser.newContext()
  const host = await hostContext.newPage()
  const first = await browser.newPage()
  const second = await browser.newPage()
  const third = await browser.newPage()
  const otherHost = await hostContext.newPage()
  const otherGuest = await browser.newPage()
  const group = [host, first, second, third]

  const invite = await openRoom(host, first, app.origin)
  await third.goto(invite.split('#')[0])
  assert.match(await third.locator('#room-error').textContent(), /действующее приглашение/)
  await Promise.all([second.goto(invite), third.goto(invite)])
  await Promise.all(group.map((page) => page.waitForFunction(() => document.querySelector('#member-count')?.textContent === '4 / 4'
    && document.querySelector('#connection')?.dataset.state === 'connected'
    && document.querySelector('#room-video')?.readyState >= 3, undefined, { timeout: 12_000 })))
  await openRoom(otherHost, otherGuest, app.origin)
  assert.notEqual(host.url(), otherHost.url())

  const message = 'Сообщение от третьего гостя'
  await sendChat(third, message)
  await Promise.all(group.map((page) => chatMessage(page, message).waitFor()))
  const guestName = await chatRow(host, message).locator('.message-author').textContent()
  assert.ok(guestName)
  assert.ok(await chatRow(host, message).locator('.message-author').isVisible())
  assert.equal(await chatRow(third, message).getAttribute('class').then((name) => name.split(' ')[0]), 'message-own')
  assert.equal(await chatMessage(otherGuest, message).count(), 0)

  for (const guest of group.slice(1)) {
    if (await guest.locator('.chat-launcher').isVisible()) await guest.hover('.chat-launcher')
    await chatMessage(guest, message).click({ button: 'right' })
    await guest.locator('#chat-actions').getByRole('button', { name: 'Лайк', exact: true }).click()
  }
  await chatRow(host, message).getByRole('button', { name: 'Лайк · 3', exact: true }).waitFor()

  await chatMessage(third, message).click({ button: 'right' })
  await third.getByRole('button', { name: 'Ответить', exact: true }).click()
  const reply = 'Дополняю своё сообщение'
  await sendChat(third, reply)
  await chatRow(first, reply).locator('.message-quote').waitFor()
  assert.equal(await chatRow(first, reply).locator('.message-quote').textContent(), message)

  await playVideo(host)
  await Promise.all(group.map((page) => waitForPosition(page, 0.1, false)))
  assert.equal(await otherGuest.locator(VIDEO).evaluate((video) => video.paused), true)
  await pauseVideo(host)
  await Promise.all(group.map((page) => page.waitForFunction(() => document.querySelector('#room-video')?.paused)))
  await seekTo(host, 18)
  await Promise.all(group.map((page) => waitForPosition(page, 18, true)))
  assert.equal(await otherGuest.locator(VIDEO).evaluate((video) => Math.round(video.currentTime)), 0)

  assert.equal(await otherGuest.locator('#member-count').textContent(), '2 / 2')
})

test('Реакции доходят до обеих сторон и восстанавливаются сохранённым снимком', () => {
  const now = Date.now()
  const room = newRoom('test-room', 'test-host', now)
  const message = addChatMessage(room, 'host', { id: 'a'.repeat(24), epoch: 0, text: 'Начало чата' }, now).update.entry
  const change = { epoch: 0, sequence: message.sequence, reaction: 'heart' }
  const cursor = { epoch: 0, sequence: message.sequence, reactionRevision: 0 }
  assert.deepEqual(updateChatReaction(room, 'guest', change).reactions, { guest: 'heart' })
  assert.equal(updateChatReaction(room, 'guest', change), null, 'Повтор кадра сохраняет выбранную реакцию')
  assert.equal(updateChatReaction(room, 'host', { ...change, reaction: 'unlisted' }), null)
  assert.deepEqual(updateChatReaction(room, 'host', { ...change, reaction: 'like' }).reactions, { guest: 'heart', host: 'like' })
  assert.deepEqual(updateChatReaction(room, 'guest', { ...change, reaction: null }).reactions, { host: 'like' })
  const [update] = chatUpdatesSince(room, cursor)
  assert.equal(update.type, 'chat-snapshot')
  assert.equal(update.chat.reactionRevision, 3)
  assert.deepEqual(update.chat.messages[0].reactions, { host: 'like' })
  room.chat = emptyChat(1)
  assert.equal(updateChatReaction(room, 'guest', change), null)
})

test('Прежняя главная ведёт на Render, а ссылка комнаты открывается', async () => {
  const origin = 'https://nrave.epic-mouse-9960.chatgpt.site'
  const page = await siteWorker.fetch(new Request(origin))
  assert.equal(page.status, 307)
  assert.equal(page.headers.get('Location'), 'https://nrave.onrender.com/')
  assert.equal(page.headers.get('Cache-Control'), 'no-store')
  const create = await siteWorker.fetch(new Request(`${origin}/api/rooms`, { method: 'POST' }))
  assert.equal(create.status, 409)
  const room = await siteWorker.fetch(new Request(origin + '/r/' + 'a'.repeat(16)), {
    ASSETS: { fetch: (request) => new Response(new URL(request.url).pathname) },
  })
  assert.equal(room.status, 200)
  assert.equal(await room.text(), '/')
  const oldSearch = await siteWorker.fetch(new Request(origin + '/api/rooms/' + 'a'.repeat(16) + '/search', {
    method: 'POST', headers: { Origin: origin, Cookie: 'nrave_session=' + 'a'.repeat(43) },
  }), {})
  assert.equal(oldSearch.status, 404)
})

test('NRAVE отдаёт манифест и значки для установки с домашнего экрана', { timeout: 25_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  t.after(() => app.close?.())

  for (const path of ['/', '/r/' + 'a'.repeat(16)]) {
    const page = await fetch(app.origin + path)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest"/)
    assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png"/)
  }

  const response = await fetch(app.origin + '/manifest.webmanifest')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type'), /^application\/manifest\+json\b/)
  const manifest = await response.json()
  assert.equal(manifest.name, 'NRAVE')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  assert.deepEqual(new Set(manifest.icons.map(({ sizes }) => sizes)), new Set(['192x192', '512x512']))

  const icons = [...manifest.icons, { src: '/apple-touch-icon.png', sizes: '180x180' }]
  for (const { src, sizes } of icons) {
    const icon = await fetch(new URL(src, app.origin))
    assert.equal(icon.status, 200)
    assert.equal(icon.headers.get('Content-Type'), 'image/png')
    const bytes = Buffer.from(await icon.arrayBuffer())
    assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a')
    assert.equal(`${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`, sizes)
  }
})

test('Гость входит в комнату по ссылке с главной', { timeout: 35_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const host = await browser.newPage()
  const guest = await browser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([browser.close(), app.close()]))
  await Promise.all([host.goto(app.origin), guest.goto(app.origin)])
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  const invite = await copyInvite(host)

  await guest.getByRole('button', { name: 'Войти по ссылке' }).click()
  const form = guest.getByRole('form', { name: 'Войти по ссылке в комнату' })
  const input = form.getByRole('textbox', { name: 'Войти по ссылке в комнату' })
  const alert = form.getByRole('alert')
  assert.equal(await guest.locator('.room-tv').count(), 0)
  await input.fill('https://example.test/r/' + 'a'.repeat(16))
  await form.getByRole('button', { name: 'Войти', exact: true }).click()
  await alert.waitFor({ state: 'visible' })
  assert.equal(new URL(guest.url()).pathname, '/')
  assert.equal(await input.getAttribute('aria-invalid'), 'true')

  await input.fill(invite)
  await alert.waitFor({ state: 'hidden' })
  await input.press('Enter')
  await guest.waitForFunction(() => document.querySelector('#member-count')?.textContent === '2 / 2'
    && document.querySelector('#connection')?.dataset.state === 'connected')
  assert.equal(new URL(guest.url()).pathname, new URL(invite).pathname)
  assert.equal(new URL(guest.url()).hash, '')
})

test('Диалог закрытия комнаты поддерживает отмену и повтор после ошибки', { timeout: 35_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const host = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  const guest = await browser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([browser.close(), app.close()]))
  await openRoom(host, guest, app.origin, false)
  assert.equal(await guest.locator('#close-room-dialog').count(), 0)

  const menu = host.getByRole('button', { name: 'Действия комнаты' })
  const dialog = host.getByRole('dialog', { name: 'Закрыть комнату?' })
  const cancel = dialog.getByRole('button', { name: 'Отмена', exact: true })
  const confirm = dialog.getByRole('button', { name: 'Закрыть комнату', exact: true })
  async function openConfirmation() {
    await openManagement(host)
    await host.locator('#close-room').click()
    await dialog.waitFor()
    assert.ok(await cancel.evaluate((button) => button === document.activeElement))
  }

  let closeAttempts = 0
  const failFirstAttempt = Promise.withResolvers()
  await host.route('**/api/rooms/*/close', async (route) => {
    if (++closeAttempts === 1) {
      await failFirstAttempt.promise
      await route.fulfill({ status: 503, json: { error: 'Временная ошибка закрытия комнаты.' } })
    } else await route.continue()
  })
  try {
    await openConfirmation()
    const desktop = await dialog.boundingBox()
    assert.ok(desktop && desktop.width === 316 && Math.abs(desktop.y + desktop.height / 2 - 360) < 1)
    assert.equal(await confirm.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgb(255, 202, 100)')
    await cancel.click()
    await dialog.waitFor({ state: 'hidden' })
    assert.ok(await menu.evaluate((button) => button === document.activeElement))

    await host.setViewportSize({ width: 393, height: 852 })
    await host.locator('.player-panel .room-tools').waitFor()
    await openConfirmation()
    const mobile = await dialog.boundingBox()
    assert.ok(mobile && mobile.width === 284 && Math.abs(mobile.y + mobile.height - 842) < 1)
    await host.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(closeAttempts, 0)

    await openConfirmation()
    await confirm.click()
    assert.ok(await confirm.isDisabled() && await cancel.isDisabled())
    await host.keyboard.press('Escape')
    assert.ok(await dialog.isVisible())
  } finally {
    failFirstAttempt.resolve()
  }

  await dialog.getByRole('alert').filter({ hasText: 'Временная ошибка закрытия комнаты.' }).waitFor()
  assert.equal(await guest.locator('#connection').getAttribute('data-state'), 'connected')
  await confirm.click()
  await Promise.all([
    host.getByRole('button', { name: 'Создать комнату', exact: true }).waitFor(),
    guest.getByText('Комната закрыта.', { exact: true }).waitFor(),
  ])
  assert.equal(closeAttempts, 2)
})

test('Главная и конфиденциальность загружаются через отдельные входы', { timeout: 25_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const scripts = []
  page.context().on('request', (request) => {
    if (request.resourceType() === 'script') scripts.push(new URL(request.url()).pathname)
  })
  await page.goto(app.origin)
  await page.getByRole('button', { name: 'Создать комнату', exact: true }).waitFor()
  assert.ok(scripts.some((path) => /^\/assets\/home-/.test(path)))
  assert.ok(scripts.every((path) => !/^\/assets\/(room|privacy)-/.test(path)))
  const header = page.getByRole('banner')
  assert.equal(await header.getByRole('link').count(), 1)
  assert.equal(await page.locator('a[href="/privacy"]').count(), 0)

  await page.goto(app.origin + '/privacy')
  await page.getByRole('heading', { name: 'Конфиденциальность и условия' }).waitFor()
  assert.ok(scripts.some((path) => /^\/assets\/privacy-/.test(path)))
})

test('На главной зимний фон с туманом и кнопки создания и входа в один ряд', { timeout: 25_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const mediaRequests = []
  page.on('request', (request) => {
    if (request.resourceType() === 'media') mediaRequests.push(request.url())
  })

  await page.goto(app.origin)
  await page.getByRole('heading', { name: 'Смотрим вместе?' }).waitFor()
  assert.equal(await page.getByText('До 8 человек').count(), 0)
  assert.ok(await page.locator('.home-page').evaluate(node => getComputedStyle(node).backgroundImage.includes('home-winter')))
  const mist = page.locator('.home-mist')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.ok(await mist.evaluate(node => getComputedStyle(node, '::before').animationIterationCount === 'infinite'))
  const firs = page.locator('.home-crown').first()
  const clouds = page.locator('.home-clouds')
  assert.equal(await firs.evaluate(node => getComputedStyle(node).animationName), 'fir-sway')
  assert.equal(await clouds.evaluate(node => getComputedStyle(node, '::before').animationName), 'cloud-drift')
  const snow = page.locator('.home-snow')
  assert.equal(await snow.evaluate(node => getComputedStyle(node).pointerEvents), 'none')
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.home-snow')
    return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(Boolean)
  })
  await page.locator('#toggle-join').click()
  await page.locator('#join-link').waitFor()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.home-snow')
    const { x, y, width, height } = document.querySelector('.home-actions').getBoundingClientRect()
    return !canvas.getContext('2d').getImageData(x, y, width, height).data.some(Boolean)
  })
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.home-page:not([data-motion])').waitFor()
  assert.equal(await mist.evaluate(node => getComputedStyle(node, '::before').animationName), 'none')
  assert.equal(await firs.evaluate(node => getComputedStyle(node).animationName), 'none')
  assert.equal(await clouds.evaluate(node => getComputedStyle(node, '::before').animationName), 'none')
  assert.equal(await page.locator('video, audio, footer').count(), 0)
  assert.deepEqual(mediaRequests, [])
  assert.ok(await page.locator('#home-resume').isHidden())
  const create = await page.locator('#create-room').boundingBox()
  const join = await page.locator('#toggle-join').boundingBox()
  assert.ok(create && join && create.y === join.y && create.x + create.width < join.x)
  await page.locator('#toggle-join').click()
  assert.ok(await page.locator('#join-link').evaluate(input => input === document.activeElement))
  await page.keyboard.press('Escape')
  assert.ok(await page.locator('#join-form').isHidden())
})

test('Чат догоняет сообщения без перезагрузки комнаты', { timeout: 95_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const hostBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const proxy = process.env.NRAVE_TEST_GUEST_PROXY
  const guestBrowser = await firefox.launch(proxy ? { proxy: { server: proxy } } : {})
  const host = await hostBrowser.newPage({ timezoneId: 'Europe/Moscow' })
  const guest = await guestBrowser.newPage({ timezoneId: 'Asia/Yekaterinburg' })
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close(), app.close?.()]))
  if (proxy) {
    const [first, second] = await Promise.all([networkTrace(hostBrowser), networkTrace(guestBrowser)])
    assert.ok(first.ip !== second.ip, 'У участников разные выходы в интернет')
  }
  const wire = await delayRoomMessages(guest, 130, 170)
  for (const page of [host, guest]) await page.addInitScript(() => localStorage.setItem('nrave-chat-delay', '0'))
  await openRoom(host, guest, app.origin, false)
  let navigations = 0
  for (const page of [host, guest]) {
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1 })
  }

  const missed = 'Сообщение после пропущенного обновления'
  wire.dropNext('chat-entry')
  await sendChat(host, missed)
  await chatMessage(host, missed).waitFor({ timeout: 6500 })
  await chatMessage(guest, missed).waitFor({ timeout: 6500 })
  assert.equal(await chatMessage(guest, missed).count(), 1)
  const hostName = await guest.locator('#chat-title').textContent()
  assert.match(hostName, /^\S+ \S+$/u)
  assert.equal(await chatRow(host, missed).locator('.message-content').getAttribute('aria-label'), `${hostName}: ${missed}`)
  assert.equal(await chatRow(host, missed).locator('.message-content').textContent(), missed)
  assert.ok(await chatRow(host, missed).evaluate((row) => row.classList.contains('message-own')))
  assert.ok(await chatRow(guest, missed).evaluate((row) => row.classList.contains('message-peer')))
  await assertMessageFooter(chatRow(guest, missed))
  await assertMessageFooter(chatRow(host, missed))

  const background = 'Сообщение в свёрнутую вкладку'
  await setHidden(guest, true)
  await sendChat(host, background)
  await chatMessage(guest, background).waitFor({ timeout: 6500 })
  await setHidden(guest, false)
  await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected')

  const input = guest.getByRole('textbox', { name: 'Сообщение' })
  const peerTyping = host.locator('#chat-typing')
  const hostInput = host.getByRole('textbox', { name: 'Сообщение' })
  await hostInput.focus()
  assert.equal(await hostInput.evaluate((field) => getComputedStyle(field).outlineStyle), 'none')
  await input.fill('О')
  assert.equal(await input.evaluate((field) => getComputedStyle(field).outlineStyle), 'none')
  await peerTyping.waitFor({ state: 'visible', timeout: 2500 })
  assert.equal(await peerTyping.textContent(), 'Печатает…')
  assert.equal(await guest.locator('#chat-typing').isHidden(), true)
  assert.ok(await peerTyping.evaluate((indicator) => {
    const position = indicator.getBoundingClientRect()
    const log = document.querySelector('#chat-log').getBoundingClientRect()
    const composer = document.querySelector('#chat-form').getBoundingClientRect()
    return position.top >= log.bottom - 1 && position.bottom <= composer.top + 1
  }), 'Индикатор виден под сообщениями и над вводом')
  assert.equal(await host.locator('.chat-presence').getAttribute('data-state'), 'ready')
  assert.ok(await host.locator('#room-menu-toggle').isVisible())
  await input.fill('')
  await peerTyping.waitFor({ state: 'hidden', timeout: 2500 })
  await input.fill('О')
  await peerTyping.waitFor({ state: 'visible', timeout: 2500 })
  await peerTyping.waitFor({ state: 'hidden', timeout: 6500 })

  const guestMenu = guest.locator('#chat-actions')
  const hostMenu = host.locator('#chat-actions')
  const chip = (page, id) => chatRow(page, missed).locator(`.message-reactions [data-reaction="${id}"]`)
  await chatMessage(guest, missed).click({ button: 'right' })
  await guestMenu.waitFor({ state: 'visible' })
  assert.equal(await guestMenu.getByRole('button').count(), 7)
  wire.dropNext('chat-reaction')
  await guestMenu.getByRole('button', { name: 'Сердце', exact: true }).click()
  await chip(host, 'heart').waitFor({ timeout: 6500 })
  await chip(guest, 'heart').waitFor({ timeout: 6500 })
  await assertMessageFooter(chatRow(host, missed), 1)
  await assertMessageFooter(chatRow(guest, missed), 1)
  assert.equal(await chip(guest, 'heart').getAttribute('aria-pressed'), 'true')
  await chatMessage(host, missed).click({ button: 'right' })
  await hostMenu.waitFor({ state: 'visible' })
  assert.equal(await hostMenu.getByRole('button').count(), 7)
  assert.ok(await hostMenu.getByRole('button', { name: 'Ответить', exact: true }).isVisible())
  await hostMenu.getByRole('button', { name: 'Сердце', exact: true }).click()
  await guest.waitForFunction(() => Array.from(document.querySelectorAll('[data-reaction="heart"]')).some((el) => el.textContent.includes('2')))
  await chip(guest, 'heart').click()
  await guest.waitForFunction(() => document.querySelector('[data-reaction="heart"]')?.getAttribute('aria-pressed') === 'false')
  await chatMessage(guest, missed).click({ button: 'right' })
  await guestMenu.getByRole('button', { name: 'Какашка', exact: true }).click()
  await chip(host, 'poop').waitFor({ timeout: 6500 })

  await chatMessage(guest, missed).click({ button: 'right' })
  await guest.getByRole('button', { name: 'Ответить', exact: true }).click()
  const replyPreview = guest.locator('#chat-reply')
  await replyPreview.waitFor({ state: 'visible' })
  assert.equal(await guest.locator('#chat-reply-text').textContent(), missed)
  await guest.getByRole('button', { name: 'Отменить ответ' }).click()
  await replyPreview.waitFor({ state: 'hidden' })
  await chatMessage(guest, missed).click({ button: 'right' })
  await guest.getByRole('button', { name: 'Ответить', exact: true }).click()

  const reply = 'Ответ после повторной отправки'
  wire.dropNextOutgoing('chat-send')
  await input.fill(reply)
  await peerTyping.waitFor({ state: 'visible', timeout: 2500 })
  await input.press('Enter')
  await peerTyping.waitFor({ state: 'hidden', timeout: 2500 })
  await chatMessage(host, reply).waitFor({ timeout: 6500 })
  await chatMessage(guest, reply).waitFor({ timeout: 6500 })
  assert.equal(await chatMessage(host, reply).count(), 1)
  assert.equal(await input.inputValue(), '')
  assert.equal(await replyPreview.isHidden(), true)
  for (const page of [host, guest]) {
    const quote = chatRow(page, reply).locator('.message-quote')
    assert.equal(await quote.textContent(), missed)
  }
  const guestName = await host.locator('#chat-title').textContent()
  assert.match(guestName, /^\S+ \S+$/u)
  assert.notEqual(guestName, hostName)
  assert.equal(await chatRow(guest, reply).locator('.message-content').getAttribute('aria-label'), `${guestName}: ${reply}`)
  assert.equal(navigations, 0, 'Сообщения восстанавливаются в открытой странице')

  await guest.reload()
  await guest.getByRole('heading', { name: hostName, exact: true }).waitFor()
  assert.equal(await chatMessage(guest, missed).textContent(), missed)
  assert.equal(await chatRow(guest, reply).locator('.message-quote span').textContent(), missed)
  assert.equal(await chip(guest, 'heart').getAttribute('aria-pressed'), 'false')
  assert.equal(await chip(guest, 'poop').getAttribute('aria-pressed'), 'true')
  await assertMessageFooter(chatRow(guest, missed), 2)
  assert.equal(await guest.locator('.message-arriving').count(), 0, 'История появляется сразу после открытия комнаты')

  for (const index of [1, 2, 3]) {
    const message = `Сообщение ${index}. ${'Строка для проверки прокрутки чата. '.repeat(13).trim()}`
    await sendChat(host, message)
    await chatMessage(guest, message).waitFor({ timeout: 6500 })
  }
  assert.equal(await guest.locator('#chat-scrollbar, .chat-scroll-thumb').count(), 0)
  assert.equal(await guest.locator('#chat-log').evaluate((log) => getComputedStyle(log).scrollbarWidth), 'none')
  assert.equal(await host.locator('#chat-send').textContent(), '')
  assert.equal(await host.locator('#chat-send .chat-send-icon').isVisible(), true)
  const log = guest.locator('#chat-log')
  await log.hover()
  assert.ok(await log.evaluate(el => el.scrollHeight > el.clientHeight))
  await guest.mouse.wheel(0, -10000)
  await guest.waitForFunction(() => document.querySelector('#chat-log').scrollTop === 0, undefined, { timeout: 5000 })
  const scrollStart = await log.evaluate((element) => {
    window.testChatScrollSteps = []
    element.addEventListener('scroll', () => window.testChatScrollSteps.push(element.scrollTop))
    return element.scrollTop
  })
  await guest.mouse.wheel(0, 90)
  await guest.waitForFunction((target) => document.querySelector('#chat-log').scrollTop >= target - 1, scrollStart + 90)
  const steps = await guest.evaluate(() => window.testChatScrollSteps)
  assert.ok(new Set(steps.filter((step) => step > scrollStart + 2 && step < scrollStart + 88)).size >= 2,
    `Прокрутка проходит через промежуточные позиции: ${steps.join(', ')}`)
  await guest.mouse.wheel(0, -120)
  await guest.waitForFunction(() => document.querySelector('#chat-log').scrollTop === 0)
  const newMessage = 'Новое сообщение ниже'
  await sendChat(host, newMessage)
  await chatMessage(guest, newMessage).waitFor()
  assert.equal(await log.evaluate((element) => element.scrollTop), 0, 'Новое сообщение не сбивает чтение истории')
  assert.equal(await chatRow(guest, newMessage).locator('.message-bubble').evaluate((bubble) => getComputedStyle(bubble).animationName), 'message-enter')
  await guest.getByRole('button', { name: 'Новые сообщения' }).click()
  await guest.waitForFunction(() => {
    const log = document.querySelector('#chat-log')
    return log.scrollHeight - log.scrollTop - log.clientHeight < 4
  })

  await guest.emulateMedia({ reducedMotion: 'reduce' })
  const stationary = 'Сообщение плавно появляется на месте'
  await sendChat(host, stationary)
  await chatMessage(guest, stationary).waitFor()
  const stationaryAppearance = await chatRow(guest, stationary).locator('.message-bubble').evaluate((bubble) => {
    const style = getComputedStyle(bubble)
    return { animation: style.animationName, transform: style.transform }
  })
  assert.deepEqual(stationaryAppearance, { animation: 'message-fade', transform: 'none' })

  await input.fill('Вот  кадр')
  await input.evaluate((field) => field.setSelectionRange(4, 4))
  await guest.getByRole('button', { name: 'Эмодзи', exact: true }).click()
  const picker = guest.getByRole('group', { name: 'Эмодзи для сообщения' })
  await picker.getByRole('button', { name: 'Огонь', exact: true }).click()
  assert.equal(await input.inputValue(), 'Вот 🔥 кадр')
  await picker.waitFor({ state: 'hidden' })
  await input.press('Enter')
  await chatMessage(host, 'Вот 🔥 кадр').waitFor()
})

test('Новая сборка подхватывается после паузы и завершения работы с черновиком', { timeout: 60_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const host = await browser.newPage()
  const guest = await browser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([browser.close(), app.close()]))
  await openRoom(host, guest, app.origin)
  const roomUrl = guest.url()
  const current = await guest.request.get(roomUrl)
  assert.equal(current.headers()['cache-control'], 'no-store')
  const html = await current.text()
  const newer = html.replace(/(src="\/assets\/[^"?]+\.js)"/, '$1?test-release=next"')
  assert.notEqual(newer, html)
  await guest.route(roomUrl, (route) => {
    if (route.request().isNavigationRequest()) return route.continue()
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: newer })
  })
  const checkBuild = () => guest.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  let navigations = 0
  const socketErrors = []
  guest.on('framenavigated', (frame) => { if (frame === guest.mainFrame()) navigations += 1 })
  guest.on('websocket', (socket) => socket.on('socketerror', (error) => socketErrors.push(error)))

  await playVideo(host)
  await waitForPosition(guest, 0.2, false)
  const fetchBuild = guest.waitForResponse((response) => response.url() === roomUrl && response.request().resourceType() === 'fetch')
  await checkBuild()
  await fetchBuild
  await wait(200)
  assert.equal(navigations, 0, 'Вкладка продолжает показ видео')

  const draft = guest.getByRole('textbox', { name: 'Сообщение' })
  await draft.fill('Черновик для проверки')
  await pauseVideo(host)
  await waitForPosition(guest, 0.2, true)
  await checkBuild()
  await wait(200)
  assert.equal(await draft.inputValue(), 'Черновик для проверки')
  assert.equal(navigations, 0)

  await draft.clear()
  const refreshed = guest.waitForEvent('framenavigated', { predicate: (frame) => frame === guest.mainFrame() })
  await checkBuild()
  await refreshed
  // Keep interception stable while Chromium requests the new entry script.
  await guest.waitForLoadState('load', { timeout: 12_000 })
  await guest.unroute(roomUrl)
  await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected', undefined, { timeout: 9000 }).catch(async (error) => {
    const state = await guest.evaluate(() => ({ title: document.title, room: document.querySelector('#room-error')?.textContent,
      connection: document.querySelector('#connection')?.dataset.state, ready: document.readyState, script: document.querySelector('script[type="module"]')?.getAttribute('src') }))
    throw new Error(`Комната после обновления. ${JSON.stringify({ state, socketErrors })}`, { cause: error })
  })
  assert.equal(guest.url(), roomUrl)
  assert.equal(navigations, 1)
})

async function dropVideo(page, payload, action = 'Открыть сейчас') {
  const picker = await openVideoLinks(page)
  await picker.locator('#media-url').drop({ files: [payload] })
  await picker.getByText(payload.name, { exact: true }).waitFor()
  await picker.getByRole('button', { name: action, exact: true }).click()
}

test('Ссылка из меню «Видео» открывает видео в комнате на двоих', { timeout: 65_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({
    port: 0,
    youtubeApiKey: 'test-only',
    youtubeRequest: sampleYoutubeMetadata,
  })
  const desktop = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const onPhone = process.env.NRAVE_MOBILE_TESTS === '1'
  const second = await (onPhone ? webkit : firefox).launch()
  const host = await desktop.newPage()
  const guest = await second.newPage(onPhone ? devices['iPhone 12'] : {})
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([desktop.close(), second.close(), app.close?.()]))
  await openRoom(host, guest, app.origin, false)
  assert.ok(await host.locator('#media-url').isHidden())
  const menu = await openVideoLinks(host)
  assert.equal(await host.getByRole('button', { name: 'Поиск по названию в NRAVE', exact: true }).count(), 0)
  assert.equal(await menu.locator('input[type=file], a[download]').count(), 0)
  assert.equal(await menu.getByRole('button').count(), 2)
  assert.ok(await menu.getByRole('button', { name: 'Очередь видео' }).isVisible())
  assert.ok(await menu.getByRole('button', { name: 'Открыть видео' }).isVisible())
  assert.ok(await menu.evaluate(panel => panel.querySelector('#queue-toggle').getBoundingClientRect().top
    > panel.querySelector('#media-form').getBoundingClientRect().bottom))

  for (const [label, provider, link] of [
    ['YouTube', 'youtube', `https://youtu.be/${SAMPLE_YOUTUBE_ID}`],
    ['RUTUBE', 'rutube', `https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`],
    ['VK Видео', 'vk', 'https://m.vkvideo.ru/video-219793647_456241996'],
  ]) {
    const picker = await openVideoLinks(host)
    await picker.getByLabel('Ссылка на видео', { exact: true }).fill(link)
    assert.equal(await picker.locator('#media-provider').textContent(), label)
    const [opened] = await Promise.all([
      host.waitForResponse((response) => response.url().endsWith('/source')),
      picker.getByRole('button', { name: 'Открыть видео', exact: true }).click(),
    ])
    assert.equal(opened.request().postDataJSON().url, link)
    assert.ok(opened.ok(), `${label}: ${await opened.text()}`)
    await picker.waitFor({ state: 'hidden' })
    await Promise.all([host, guest].map((page) => page.locator(`#player-stage[data-provider="${provider}"]`).waitFor()))
    t.diagnostic(`${label}: ссылка из меню открылась у обоих участников.`)
  }

  const guestMenu = await openVideoLinks(guest)
  const box = await guestMenu.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= guest.viewportSize().width)
  await guest.getByLabel('Предложить видео', { exact: true }).fill('https://vkvideo.ru/video-10_20')
  await guest.getByRole('button', { name: 'Отправить ведущему', exact: true }).click()
  await openVideoQueue(host)
  await host.getByText('Гость предложил видео', { exact: true }).waitFor()
})

test('Ссылки в меню «Видео» и общая очередь в двух браузерах', { timeout: 85_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const hostBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const guestBrowser = await firefox.launch()
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  const pages = [host, guest]
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close(), app.close?.()]))

  const webm = await readFile(new URL('../public/demo.webm', import.meta.url))
  const mp4 = await readFile(new URL('../public/demo.mp4', import.meta.url))
  for (const page of pages) await page.route('https://nrave-queue.test/**', (route) => {
    const webmLink = route.request().url().endsWith('.webm')
    return route.fulfill({ body: webmLink ? webm : mp4, contentType: webmLink ? 'video/webm' : 'video/mp4' })
  })
  await openRoom(host, guest, app.origin)
  await openVideoLinks(host)
  const url = host.getByLabel('Ссылка на видео', { exact: true })
  const list = (page) => page.locator('#queue-items li')
  const first = 'первый.webm'
  const second = 'второй.mp4'
  const removed = 'убрать.webm'
  const clip = (name) => 'https://nrave-queue.test/' + encodeURIComponent(name)
  for (const [link, label] of [
    [`https://youtu.be/${SAMPLE_YOUTUBE_ID}`, 'YouTube'],
    ['https://vkvideo.ru/video-10_20', 'VK Видео'],
    [`https://rutube.ru/video/${SAMPLE_RUTUBE_ID}/`, 'RUTUBE'],
    [clip(first), 'WebM'],
    [clip(second), 'MP4'],
  ]) {
    await url.fill(link)
    assert.equal(await host.locator('#media-provider').textContent(), label)
  }

  const room = new URL(host.url()).pathname.split('/')[2]
  const unauthorized = await guest.request.post(`${app.origin}/api/rooms/${room}/queue`, {
    headers: { Origin: app.origin }, data: { action: 'add', url: clip(first) },
  })
  assert.equal(unauthorized.status(), 403)
  await url.fill(clip(first))
  await host.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
  assert.equal(await host.locator('#room-queue').isHidden(), true)
  await openVideoQueue(guest)
  await list(guest).first().getByText(first, { exact: true }).waitFor()
  await url.fill(clip(second))
  await host.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
  assert.equal(await host.locator('#room-queue').isHidden(), true)
  await openVideoQueue(host)
  assert.equal(await host.locator('#room-queue input').count(), 0)
  assert.equal(await host.locator('#media-links').count(), 0)
  for (const page of pages) await list(page).nth(1).getByText(second, { exact: true }).waitFor()
  await openVideoLinks(guest)
  await guest.getByLabel('Предложить видео', { exact: true }).fill(clip(removed))
  await guest.getByRole('button', { name: 'Отправить ведущему', exact: true }).click()
  await host.getByRole('button', { name: 'В очередь', exact: true }).click()
  await openVideoQueue(guest)
  await list(guest).nth(2).getByText(removed, { exact: true }).waitFor()
  assert.equal(await host.locator('#player-stage').getAttribute('data-provider'), 'demo')
  const remove = host.getByRole('button', { name: `Убрать из очереди ${removed}` })
  const confirm = host.getByRole('group', { name: 'Подтверждение удаления' })
  await remove.click()
  assert.ok(await confirm.isVisible())
  assert.equal(await list(guest).count(), 3)
  await host.keyboard.press('Escape')
  assert.ok(await confirm.isHidden())
  assert.equal(await remove.getAttribute('aria-expanded'), 'false')
  assert.ok(await remove.evaluate((button) => button === document.activeElement))
  await remove.click()
  await confirm.getByRole('button', { name: 'Отмена', exact: true }).click()
  assert.ok(await confirm.isHidden())
  assert.equal(await list(guest).count(), 3)
  await remove.click()
  await confirm.getByRole('button', { name: 'Убрать', exact: true }).click()
  await list(guest).filter({ hasText: removed }).waitFor({ state: 'detached' })
  await guest.reload()
  await openVideoQueue(guest)
  await list(guest).nth(1).getByText(second, { exact: true }).waitFor()
  assert.match(await list(guest).first().textContent(), /^первый\.webm/u)

  await seekTo(host, 57.5)
  await Promise.all(pages.map((page) => waitForPosition(page, 57.5, true)))
  await playVideo(host)
  const waitForClip = (page, name) => page.waitForFunction((url) => {
    const video = document.querySelector('#room-video')
    return video?.currentSrc === url && !video.paused && video.currentTime > 0.1
  }, clip(name), { timeout: 30_000 })
  await Promise.all(pages.map((page) => waitForClip(page, first)))
  const gap = await sampleGap(pages, { paused: false, samples: 5 })
  assert.ok(gap <= MAX_GAP_SECONDS, `Расхождение после перехода: ${Math.round(gap * 1000)} мс`)
  t.diagnostic(`Расхождение после перехода: ${Math.round(gap * 1000)} мс`)
  await list(guest).first().getByText(second, { exact: true }).waitFor()
  await openVideoQueue(host)
  await host.getByRole('button', { name: 'Пропустить текущее видео', exact: true }).click()
  await Promise.all(pages.map((page) => waitForClip(page, second)))
  await guest.getByText('Очередь пуста', { exact: true }).waitFor()
  await openVideoLinks(host)
  await url.fill(clip(first))
  await host.getByRole('button', { name: 'Открыть видео', exact: true }).click()
  await Promise.all(pages.map((page) => page.waitForFunction((url) => {
    const video = document.querySelector('#room-video')
    return video?.currentSrc === url && video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
  }, clip(first))))
  assert.equal(await host.locator('#media-provider').textContent(), 'WebM')
})

async function waitForUploadedVideo(pages, fileName) {
  await Promise.all(pages.map((page) => page.waitForFunction(({ fileName, selector }) => {
    const video = document.querySelector(selector)
    return document.querySelector('#media-title')?.textContent === fileName
      && video?.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      && document.querySelector('#peer-status')?.dataset.state === 'ready'
  }, { fileName, selector: VIDEO }, { timeout: 35_000 }).catch(async (error) => {
    const feedback = await page.locator('#media-feedback.error-text').textContent({ timeout: 1000 }).catch(() => '')
    throw feedback ? new Error(feedback) : error
  })))
}

test('Свёрнутая вкладка не задерживает запуск у остальных и догоняет видео при возврате', { timeout: 65_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => Promise.all([browser.close(), app.close()]))
  const host = await browser.newPage()
  const guest = await browser.newPage()
  const third = await browser.newPage()
  const wire = await delayRoomMessages(third, 0)
  const invite = await openRoom(host, guest, app.origin)
  await third.goto(invite)
  const pages = [host, guest, third]
  await Promise.all(pages.map((page) => page.waitForFunction(() => document.querySelector('#member-count')?.textContent === '3 / 3'
    && document.querySelector('#connection')?.dataset.state === 'connected')))
  const name = 'Общий просмотр.webm'
  await dropVideo(host, { name, mimeType: 'video/webm', buffer: await readFile(new URL('../public/demo.webm', import.meta.url)) })
  await waitForUploadedVideo(pages, name)

  await setHidden(third, true)
  await host.waitForFunction(() => document.querySelector('#peer-status')?.dataset.state === 'waiting')
  await playVideo(host)
  await Promise.all([host, guest].map((page) => waitForPosition(page, 0.5, false)))
  assert.equal((await positions([third]))[0].paused, true)
  await seekTo(host, 16)
  await waitForPosition(guest, 16, false)
  await setHidden(third, false)
  await waitForPosition(third, 16, false)
  const gap = await sampleGap([host, third], { paused: false, samples: 5 })
  t.diagnostic(`После возврата расхождение до ${Math.round(gap * 1000)} мс.`)

  await pauseVideo(host)
  await Promise.all(pages.map((page) => waitForPosition(page, 16, true)))
  await waitForUploadedVideo(pages, name)
  // Keep the visible guest in the start barrier until the tab goes into the background.
  wire.dropNextOutgoing('prepared')
  await playVideo(host)
  await third.getByText('Готовим синхронный запуск…', { exact: true }).waitFor({ timeout: 4000 })
  await setHidden(third, true)
  await Promise.all([host, guest].map((page) => waitForPosition(page, 17, false)))
  await pauseVideo(host)
  await waitForPosition(guest, 17, true)
  await seekTo(host, 25)
  await waitForPosition(guest, 25, true)
  await setHidden(third, false)
  await waitForPosition(third, 25, true)
  await sampleGap([host, third], { paused: true })

  await waitForUploadedVideo(pages, name)
  wire.dropNextOutgoing('prepared')
  await playVideo(host)
  await host.getByRole('button', { name: 'Начать без ожидающих' }).click({ timeout: 4000 })
  await Promise.all(pages.map((page) => waitForPosition(page, 25.5, false)))
  await sampleGap([host, third], { paused: false })
})

test('Перетаскивание файла в очередь не прерывает просмотр у гостей', { timeout: 70_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => Promise.all([browser.close(), app.close()]))
  const host = await browser.newPage()
  const guest = await browser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  await openRoom(host, guest, app.origin)
  const menu = await openVideoLinks(host)
  const input = menu.locator('#media-url')
  const payload = { name: 'Эпизод.webm', mimeType: 'video/webm', buffer: await readFile(new URL('../public/demo.webm', import.meta.url)) }
  await input.drop({ files: [{ ...payload, name: 'текст.txt', buffer: Buffer.from('text') }] })
  await menu.getByText('Подойдут файлы MP4 и WebM.').waitFor()
  await input.drop({ files: [payload] })
  await menu.getByRole('button', { name: 'Отменить выбор файла' }).click()
  assert.ok(await input.isVisible())
  const previous = await guest.locator(VIDEO).evaluate(video => video.currentSrc)
  await dropVideo(host, payload, 'В очередь')
  await openVideoQueue(guest)
  await guest.locator('#queue-items strong').waitFor()
  assert.equal(await guest.locator('#queue-items strong').textContent(), payload.name)
  assert.equal(await guest.locator(VIDEO).evaluate(video => video.currentSrc), previous)
  await openVideoQueue(host)
  await host.locator('#queue-skip').click()
  await waitForUploadedVideo([host, guest], payload.name)
  assert.equal(await guest.locator('#queue-items li').count(), 0)
  assert.equal(await host.locator(VIDEO).evaluate(v => v.currentSrc), await guest.locator(VIDEO).evaluate(v => v.currentSrc))
})

test('Локальный файл доступен только двум участникам и воспроизводится синхронно', { timeout: 150_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  if (app.close) t.after(app.close)
  const proxy = process.env.NRAVE_TEST_GUEST_PROXY
  const hostBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const guestBrowser = await firefox.launch(proxy ? { proxy: { server: proxy } } : {})
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close()]))
  if (proxy) {
    const [first, second] = await Promise.all([networkTrace(hostBrowser), networkTrace(guestBrowser)])
    assert.ok(first.ip !== second.ip, 'Для участников используются разные выходы в интернет')
    t.diagnostic(`Два интернет-выхода, узлы Cloudflare ${first.edge} и ${second.edge}.`)
  }
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  const pages = [host, guest]
  await Promise.all(pages.map(trackMedia))
  await openRoom(host, guest, app.origin, false)
  const room = new URL(host.url()).pathname.split('/')[2]
  const api = `${app.origin}/api/rooms/${room}`
  const headers = { Origin: app.origin }
  assert.equal(await guest.locator('#media-toolbar input[type=file]').count(), 0)
  const asGuest = await guest.request.post(api + '/uploads', { headers, data: {} })
  assert.equal(asGuest.status(), 403)

  const mp4 = await readFile(new URL('../public/demo.mp4', import.meta.url))
  // A valid MP4 padding box makes the fixture use more than one upload part.
  const padding = Buffer.alloc(UPLOAD_PART_BYTES)
  padding.writeUInt32BE(padding.length, 0)
  padding.write('free', 4, 'ascii')
  padding[padding.length - 1] = 41
  const media = Buffer.concat([mp4, padding])
  const parts = new Set()
  host.on('response', (response) => {
    if (response.request().method() === 'PUT' && response.ok() && response.url().startsWith(api + '/uploads/')) {
      parts.add(response.url().split('/').at(-1))
    }
  })
  const mp4Name = 'Видео с компьютера.mp4'
  await dropVideo(host, { name: mp4Name, mimeType: 'video/mp4', buffer: media })
  await waitForUploadedVideo(pages, mp4Name)
  assert.deepEqual([...parts], ['1', '2'])
  const file = await host.locator(VIDEO).evaluate((video) => video.currentSrc)
  assert.ok(file.startsWith(api + '/file/'))
  assert.equal(await guest.locator(VIDEO).evaluate((video) => video.currentSrc), file)
  const withoutSession = await fetch(file, { method: 'HEAD' })
  assert.equal(withoutSession.status, 404)

  const start = UPLOAD_PART_BYTES - 6
  const end = UPLOAD_PART_BYTES + 8
  const range = await guest.request.get(file, { headers: { Range: `bytes=${start}-${end}` } })
  assert.equal(range.status(), 206)
  assert.equal(range.headers()['content-range'], `bytes ${start}-${end}/${media.length}`)
  assert.match(range.headers()['cache-control'], /private/)
  assert.deepEqual(await range.body(), media.subarray(start, end + 1))

  await clearMediaEvents(pages)
  await playVideo(host)
  const play = await eventGap(pages, 'playing')
  const playing = await sampleGap(pages, { paused: false, samples: 8 })
  await clearMediaEvents(pages)
  await seekTo(host, 21)
  const seek = await eventGap(pages, 'seeked', 20.9)
  const moved = await sampleGap(pages, { paused: false, samples: 5 })
  await clearMediaEvents(pages)
  await pauseVideo(host)
  const pause = await eventGap(pages, 'pause')
  const paused = await sampleGap(pages, { paused: true })
  await guest.reload()
  await waitForUploadedVideo(pages, mp4Name)
  const reloaded = await sampleGap(pages, { paused: true })

  const webm = await readFile(new URL('../public/demo.webm', import.meta.url))
  await dropVideo(host, { name: 'Следующее видео.webm', mimeType: 'video/webm', buffer: webm })
  await waitForUploadedVideo(pages, 'Следующее видео.webm')
  assert.equal((await host.request.head(file)).status(), 404)
  const newFile = await host.locator(VIDEO).evaluate((video) => video.currentSrc)
  await clearMediaEvents(pages)
  await playVideo(host)
  const webmPlay = await eventGap(pages, 'playing')
  const webmPositions = await sampleGap(pages, { paused: false, samples: 5 })
  assert.equal((await host.request.post(api + '/close', { headers: roomHeaders(host, app.origin) })).status(), 200)
  assert.equal((await guest.request.head(newFile)).status(), 404)
  const ms = (value) => Math.round(value * 1000)
  t.diagnostic(`MP4. Запуск ${ms(play)} мс, пауза ${ms(pause)} мс, перемотка ${ms(seek)} мс. Запуск WebM ${ms(webmPlay)} мс.`)
  t.diagnostic(`Расхождение позиций до ${ms(Math.max(playing, moved, paused, reloaded, webmPositions))} мс. После перезагрузки ${ms(reloaded)} мс.`)
})

async function recoveryScenario(t, hostBrowser, guestBrowser, origin) {
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  closeTestRoom(t, host, guest, origin)
  const pages = [host, guest]
  await Promise.all(pages.map(trackMedia))
  const wire = await delayRoomMessages(guest, 130, 170)
  const oldInvite = await openRoom(host, guest, origin)
  const gaps = []

  const first = 'Привет <b>издалека</b>'
  await sendChat(host, first)
  await chatMessage(guest, first).waitFor()
  assert.equal(await guest.locator('#chat-messages b').count(), 0)

  await playVideo(host)
  await eventGap(pages, 'playing')
  await setHidden(guest, true)
  await guest.waitForFunction(() => document.querySelector('#room-video')?.paused)
  await seekTo(host, 16)
  await waitForPosition(host, 16, false)
  await setHidden(guest, false)
  await waitForPosition(guest, 16, false)
  const foregroundGap = await sampleGap(pages, { paused: false, samples: 8 })
  gaps.push(foregroundGap)

  await setHidden(guest, true)
  await pauseVideo(host)
  await waitForPosition(host, 16, true)
  await seekTo(host, 25)
  await waitForPosition(host, 25, true)
  await setHidden(guest, false)
  await waitForPosition(guest, 25, true)
  const pausedGap = await sampleGap(pages, { paused: true, samples: 4 })
  gaps.push(pausedGap)

  await playVideo(host)
  await Promise.all(pages.map((page) => waitForPosition(page, 25, false)))
  const reply = 'Это сообщение уже дошло'
  wire.dropNext('chat-entry')
  await sendChat(guest, reply, true)
  await chatMessage(host, reply).waitFor()
  await wire.disconnect()
  await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'reconnecting')
  await waitForPosition(guest, 25, false)
  await chatMessage(guest, reply).waitFor()
  assert.equal(await guest.getByRole('textbox', { name: 'Сообщение' }).inputValue(), '')
  assert.equal(await chatMessage(host, reply).count(), 1)
  const reconnectGap = await sampleGap(pages, { paused: false, samples: 8 })
  gaps.push(reconnectGap)

  const draft = 'Черновик во время обрыва'
  await guest.getByRole('textbox', { name: 'Сообщение' }).fill(draft)
  await setHidden(guest, true)
  wire.blackout()
  await seekTo(host, 34)
  await waitForPosition(host, 34, false)
  await setHidden(guest, false)
  await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'resuming')
  assert.equal(await guest.getByRole('button', { name: 'Отправить', exact: true }).isEnabled(), false)
  await waitForPosition(guest, 34, false)
  assert.equal(await guest.getByRole('textbox', { name: 'Сообщение' }).inputValue(), draft)
  await guest.getByRole('button', { name: 'Отправить', exact: true }).click()
  await chatMessage(host, draft).waitFor()
  const blackoutGap = await sampleGap(pages, { paused: false, samples: 8 })
  gaps.push(blackoutGap)

  assert.equal(await copyInvite(host), oldInvite)
  await openManagement(host)
  await host.locator('#revoke-invite').click()
  await host.locator('#confirm-participant-action').click()
  await host.locator('#participant-notice').waitFor()
  await host.locator('#dismiss-participants').click()
  const newUrl = await copyInvite(host)
  assert.notEqual(newUrl, oldInvite)
  assert.equal(new URL(newUrl).pathname, new URL(oldInvite).pathname)

  const newcomer = await guestBrowser.newPage()
  t.after(() => newcomer.close())
  await newcomer.goto(oldInvite)
  assert.match(await newcomer.locator('#room-error').textContent(), /действующее приглашение/)
  await newcomer.goto(origin)
  await delayRoomMessages(newcomer, 130, 170)
  await newcomer.addInitScript(() => {
    const prototype = HTMLMediaElement.prototype
    const time = Object.getOwnPropertyDescriptor(prototype, 'currentTime')
    const seeking = Object.getOwnPropertyDescriptor(prototype, 'seeking')
    let pending = null
    let delayed = false
    Object.defineProperty(prototype, 'seeking', {
      ...seeking,
      get() { return this === pending || seeking.get.call(this) },
    })
    Object.defineProperty(prototype, 'currentTime', {
      ...time,
      set(position) {
        if (!delayed && this.id === 'room-video' && position > 1) {
          delayed = true
          pending = this
          window.setTimeout(() => {
            pending = null
            time.set.call(this, position)
          }, 1400)
        } else time.set.call(this, position)
      },
    })
  })
  const beforeJoin = (await positions([host]))[0].position
  await newcomer.goto(newUrl)
  await waitForPosition(newcomer, beforeJoin, false)
  assert.equal(await newcomer.getByRole('button', { name: 'Смотреть вместе' }).count(), 0)
  await Promise.all([first, reply, draft].map((message) => chatMessage(newcomer, message).waitFor()))
  const newGuestGap = await sampleGap([host, newcomer], { paused: false, samples: 8 })
  gaps.push(newGuestGap)
  await sendChat(newcomer, 'Я в комнате')
  await Promise.all(pages.map((page) => chatMessage(page, 'Я в комнате').waitFor()))

  const milliseconds = (seconds) => Math.round(seconds * 1000)
  t.diagnostic(`300 мс RTT. Возврат ${milliseconds(foregroundGap)} мс, на паузе ${milliseconds(pausedGap)} мс, обрыв ${milliseconds(reconnectGap)} мс, зависший сокет ${milliseconds(blackoutGap)} мс, новый гость ${milliseconds(newGuestGap)} мс.`)
  t.diagnostic(`Максимум с момента восстановления ${milliseconds(Math.max(...gaps))} мс.`)
}

async function openSource(host, guest, source) {
  let submit
  if (source.link.endsWith('/trailer.mp4')) {
    await openVideoLinks(guest)
    await guest.getByLabel('Предложить видео').fill(source.link)
    await guest.getByRole('button', { name: 'Отправить ведущему' }).click()
    await openVideoQueue(host)
    submit = host.getByRole('button', { name: 'Открыть', exact: true })
  } else {
    await openVideoLinks(host)
    await host.getByLabel('Ссылка на видео').fill(source.link)
    submit = host.getByRole('button', { name: 'Открыть видео' })
  }
  const [response] = await Promise.all([
    host.waitForResponse((response) => response.request().method() === 'POST'
      && /\/api\/rooms\/[A-Za-z0-9_-]{16}\/source$/.test(new URL(response.url()).pathname)),
    submit.click(),
  ])
  if (!response.ok()) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error ?? `Выбор видео завершился с HTTP ${response.status()}.`)
  }
}

async function readyForSource(page, provider) {
  const stage = page.locator(`#player-stage[data-provider="${provider}"]`)
  await stage.waitFor({ state: 'visible', timeout: 15_000 }).catch(async (error) => {
    const text = await page.locator('#media-feedback, #media-link-feedback').allTextContents()
    throw new Error(text.find(Boolean) || error.message)
  })
  if (provider === 'youtube') await page.getByRole('button', { name: 'Подключить YouTube' }).click()
  await page.waitForFunction((provider) => {
    return document.querySelector('#player-stage')?.dataset.provider === provider
      && document.querySelector('#peer-status')?.dataset.state === 'ready'
  }, provider, { timeout: provider === 'rutube' ? 45_000 : 25_000 }).catch(async (error) => {
    const text = await page.locator('#player-message-text').textContent()
    throw new Error(text || error.message)
  })
  if (provider === 'file') return page
  const iframe = await stage.locator('iframe').elementHandle()
  return iframe.contentFrame()
}

async function liveSourceScenario(t, hostBrowser, guestBrowser, origin, source) {
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  closeTestRoom(t, host, guest, origin)
  const pages = [host, guest]
  await Promise.all(pages.map(trackMedia))
  if (source.fixture) await Promise.all(pages.map((page) => useVkFixture(page, origin)))
  await openRoom(host, guest, origin, false)
  const ready = Promise.all(pages.map((page) => readyForSource(page, source.provider)))
  const [contexts] = await Promise.all([ready, openSource(host, guest, source)])
  const selector = source.provider === 'file' ? VIDEO : source.provider === 'youtube' ? 'video.html5-main-video' : 'video'
  const longSeek = source.provider === 'youtube' && !source.buffered
  const playingSeek = longSeek ? 120 : 8
  const pausedSeek = longSeek ? 180 : 12
  const jump = time => source.provider === 'youtube'
    ? host.evaluate(t => window.YT.get(document.querySelector('#player-stage iframe').id).seekTo(t, true), time)
    : seekTo(contexts[0], time, selector)
  const gaps = []
  const play = source.provider === 'youtube'
    ? () => contexts[0].locator('.ytmCuedOverlayPlayButton:visible, .ytp-large-play-button:visible, .ytp-play-button:visible').first().click({ timeout: 12_000 })
    : () => playVideo(contexts[0], selector)

  await clearMediaEvents(contexts)
  await play()
  if (source.provider === 'rutube') {
    await eventGap(contexts, 'playing')
    const guestMuted = await contexts[1].locator('video').first().evaluate(video => video.muted)
    await contexts[0].locator('video').first().evaluate((video) => { video.muted = true })
    assert.equal(await contexts[1].locator('video').first().evaluate(video => video.muted), guestMuted)
    await contexts[0].locator('video').first().evaluate((video) => { video.muted = false })
  }
  const playGap = await eventGap(contexts, 'playing', 0, source.provider === 'youtube' ? 'pause' : undefined)
  gaps.push(await sampleGap(contexts, { paused: false, samples: 12, selector }))
  if (source.fixture) {
    await contexts[1].locator(selector).first().evaluate((video) => video.pause())
    await contexts[1].waitForFunction((selector) => document.querySelector(selector)?.paused === false, selector, { timeout: 5000 })
    gaps.push(await sampleGap(contexts, { paused: false, samples: 4, selector }))
  }

  await clearMediaEvents(contexts)
  await jump(playingSeek)
  const playingSeekGap = await eventGap(contexts, 'seeked', playingSeek - MAX_GAP_SECONDS)
  gaps.push(await sampleGap(contexts, { paused: false, samples: 8, selector }))

  await clearMediaEvents(contexts)
  if (source.provider === 'youtube') await host.evaluate(() => window.YT.get(document.querySelector('#player-stage iframe').id).pauseVideo())
  else await pauseVideo(contexts[0], selector)
  const pauseGap = await eventGap(contexts, 'pause')
  gaps.push(await sampleGap(contexts, { paused: true, selector }))

  await clearMediaEvents(contexts)
  await jump(pausedSeek)
  const pausedSeekGap = await eventGap(contexts, 'seeked', pausedSeek - MAX_GAP_SECONDS)
  gaps.push(await sampleGap(contexts, { paused: true, samples: 4, selector }))
  for (const { position } of await positions(contexts, selector)) {
    assert.ok(Math.abs(position - pausedSeek) <= MAX_GAP_SECONDS, `Перемотка дошла до позиции ${position.toFixed(3)} с`)
  }
  const afterPause = pausedSeek + 0.2
  const videoPlaying = (context) => context.waitForFunction(({ selector, afterPause }) => {
    const video = document.querySelector(selector)
    return video && !video.paused && !video.seeking && video.currentTime >= afterPause
  }, { selector, afterPause }, { timeout: 8500 })
  await setHidden(guest, true)
  await host.waitForFunction(() => document.querySelector('#peer-status')?.dataset.state === 'waiting')
  if (source.provider === 'youtube') await host.evaluate(() => window.YT.get(document.querySelector('#player-stage iframe').id).playVideo())
  else await play()
  await videoPlaying(contexts[0])
  await setHidden(guest, false)
  await videoPlaying(contexts[1])
  await videoPlaying(contexts[0])
  const recoveredGap = await sampleGap(contexts, { paused: false, samples: 6, selector })
  const ms = (seconds) => Math.round(seconds * 1000)
  t.diagnostic(`Запуск ${ms(playGap)} мс, пауза ${ms(pauseGap)} мс, перемотка при просмотре ${ms(playingSeekGap)} мс и на паузе ${ms(pausedSeekGap)} мс.`)
  t.diagnostic(`Расхождение позиций до ${ms(Math.max(...gaps))} мс, после возврата во вкладку до ${ms(recoveredGap)} мс.`)
}

function serveTestWebm(route, video) {
  const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/)
  if (!range) return route.fulfill({ contentType: 'video/webm', body: video, headers: { 'Accept-Ranges': 'bytes' } })
  const first = Number(range[1])
  const last = range[2] ? Math.min(video.length - 1, Number(range[2])) : video.length - 1
  if (first > last) return route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${video.length}` } })
  return route.fulfill({
    status: 206, contentType: 'video/webm', body: video.subarray(first, last + 1),
    headers: { 'Content-Range': `bytes ${first}-${last}/${video.length}`, 'Accept-Ranges': 'bytes' },
  })
}

async function useVkFixture(page, origin) {
  const video = await readFile(new URL('../public/demo.webm', import.meta.url))
  await page.route('https://vkvideo.ru/nrave-test.webm', (route) => serveTestWebm(route, video))
  await page.route('https://vkvideo.ru/video_ext.php?*', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><video src="/nrave-test.webm" muted preload="auto"></video>
      <script>
        const origin = ${JSON.stringify(origin)}
        const video = document.querySelector('video')
        const send = event => parent.postMessage({event, state: video.ended ? 'ended' : video.paused ? 'paused' : 'playing', time: video.currentTime, duration: video.duration}, origin)
        addEventListener('message', ({source, origin: sender, data}) => {
          if (source !== parent || sender !== origin) return
          if (data.method === 'init') {
            if (video.readyState > 0) send('inited')
            else video.addEventListener('loadedmetadata', () => send('inited'), {once:true})
          } else if (data.method === 'play') video.play()
          else if (data.method === 'pause') video.pause()
          else if (data.method === 'seek') video.currentTime = data.time
          else if (data.method === 'mute') video.muted = true
          else if (data.method === 'unmute') video.muted = false
        })
        for (const [event, message] of Object.entries({playing:'resumed',pause:'paused',seeked:'seeked',timeupdate:'timeupdate',ended:'ended'})) video.addEventListener(event, () => send(message))
      </script>`,
  }))
}

function sampleYoutubeMetadata(endpoint, options) {
  assert.equal(endpoint.origin, 'https://www.googleapis.com')
  assert.equal(endpoint.searchParams.get('id'), SAMPLE_YOUTUBE_ID)
  assert.equal(options.headers['X-Goog-Api-Key'], 'test-only')
  // Playback uses the real public IFrame API example. Only the credentialed Data API reply is a test fixture.
  return Response.json({ items: [{
    id: SAMPLE_YOUTUBE_ID, status: { embeddable: true, madeForKids: false },
    contentDetails: { duration: 'PT22M24S' }, snippet: { title: 'YouTube IFrame API example', liveBroadcastContent: 'none' },
  }] })
}

test('RUTUBE запускается с таймкода, сохраняет синхронизацию после входа и рекламы', { timeout: 60_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const [chrome, gecko] = await Promise.all([chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE }), firefox.launch()])
  const [host, guest] = await Promise.all([chrome.newPage(), gecko.newPage()])
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([chrome.close(), gecko.close(), app.close?.()]))
  const pages = [host, guest]
  const requests = []
  host.on('websocket', (socket) => {
    socket.on('framesent', ({ payload }) => {
      const message = JSON.parse(payload.toString())
      if (message.type === 'control') requests.push(`${message.action} ${message.position ?? ''}`)
    })
  })
  await guest.addInitScript(() => {
    if (window !== window.parent) return
    const timeout = window.setTimeout.bind(window)
    window.setTimeout = (callback, delay, ...args) => timeout(callback, delay === 18_000 ? 100 : delay, ...args)
  })
  await Promise.all(pages.map((page) => page.route(`https://rutube.ru/play/embed/${SAMPLE_RUTUBE_ID}**`, (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><script>
      const origin = ${JSON.stringify(app.origin)}
      const videoId = ${JSON.stringify(SAMPLE_RUTUBE_ID)}
      const duration = 6166
      const start = Number(new URL(location.href).searchParams.get('t'))
      const roundsPausedSeek = ${page === guest}
      const reportsMetadata = ${page === host}
      let position = start + (roundsPausedSeek ? 0.48 : 0)
      let startedAt = 0, playing = false, seeks = 0, muted = false
      let deferPlay = false, pendingPlay = false
      let staleNextSeek = false, ignoreNextSeek = false
      let waitForSeek = false
      let deferSeek = false, seeking = false
      let seekDelay = 0
      let falsePauseUntil = 0
      let falseSeekAck = false
      let prerollOnPlay = roundsPausedSeek && start === 708
      let contentReady = false, playBeforeReady = false
      const commands = []
      const time = () => position + (playing ? (performance.now() - startedAt) / 1000 : 0)
      const send = (type, data) => parent.postMessage(JSON.stringify({ type, data }), origin)
      const stamp = () => send('player:currentTime', reportsMetadata ? { time: time(), duration, videoId } : { time: time() })
      const change = state => send('player:changeState', { state })
      const setPlaying = value => {
        position = time()
        startedAt = performance.now()
        playing = value
        stamp()
        change(value ? 'playing' : 'pause')
      }
      window.rutube = {
        finishLoading(stale = false) {
          staleNextSeek = stale
          if (stale) position = 0
          send('player:ready', { videoId })
          stamp()
          setTimeout(() => {
            contentReady = true
            send('player:canPlay', { videoId })
          }, 300)
        },
        get playing() { return playing },
        get seeks() { return seeks },
        get muted() { return muted },
        commands,
        setMuted(value) { muted = value; send('player:volumeChange', { muted }) },
        get pendingPlay() { return pendingPlay },
        get seeking() { return seeking },
        get playBeforeReady() { return playBeforeReady },
        time,
        deferNextPlay: () => { deferPlay = true },
        deferNextSeek: () => { deferSeek = true },
        delaySeeks: value => { seekDelay = value },
        falselyAcknowledgePause: (ms = 1000) => { falsePauseUntil = performance.now() + ms },
        falselyAcknowledgeSeek: () => { falseSeekAck = true },
        ignoreSeek: () => { ignoreNextSeek = true },
        stopUntilSeekIsRetried() {
          position = time()
          playing = false
          waitForSeek = ignoreNextSeek = true
        },
        buffer(start, end) {
          send('player:buffering', { range: [{ start, end }] })
        },
        play: () => setPlaying(true),
        pause: () => setPlaying(false),
        pauseSilently() {
          position = time()
          playing = false
        },
        seekFromPlayer(target, reportsAdvert = false) {
          if (reportsAdvert) change('advert')
          change('seeking')
          if (!reportsAdvert) change('seeked')
          position = target
          startedAt = performance.now()
          stamp()
          if (reportsAdvert) change('seeked')
        },
        announceAd: () => change('advert'),
        pauseOnAnnouncement() {
          position = time()
          playing = false
          change('advert')
          change('pause')
        },
        startAd() {
          position = time()
          playing = false
          send('player:rollState', { state: 'play' })
          send('player:currentTime', { time: 7, duration: 15, videoId: 'advert' })
        },
        finishAd(resume = true) {
          send('player:rollState', { state: 'complete' })
          if (resume) setPlaying(true)
        },
        failAd() { send('player:adError', { videoId }) },
      }
      addEventListener('message', ({ source, origin: sender, data }) => {
        if (source !== parent || sender !== origin) return
        const command = JSON.parse(data)
        commands.push(command.type)
        if (command.type === 'player:play') {
          if (waitForSeek) return
          if (!contentReady) playBeforeReady = true
          if (prerollOnPlay) {
            prerollOnPlay = false
            window.rutube.startAd()
            return
          }
          if (deferPlay) pendingPlay = true
          else setPlaying(true)
        }
        if (command.type === 'player:pause') {
          if (performance.now() < falsePauseUntil) {
            change('pause')
            return
          }
          pendingPlay = deferPlay = false
          if (playing) setPlaying(false)
        }
        if (command.type === 'player:mute') muted = true
        if (command.type === 'player:unMute') muted = false
        if (command.type === 'player:setCurrentTime') {
          if (falseSeekAck) {
            change('seeking')
            send('player:currentTime', { time: command.data.time, duration, videoId })
            change('seeked')
            return
          }
          if (ignoreNextSeek) {
            ignoreNextSeek = false
            return
          }
          waitForSeek = false
          if (staleNextSeek) {
            staleNextSeek = false
            change('seeking')
            setTimeout(() => {
              position = 0.128
              stamp()
              change('seeked')
              setTimeout(() => {
                position = command.data.time
                stamp()
                change('seeked')
                send('player:canPlay', { videoId })
              }, 180)
            }, 1120)
            return
          }
          const seek = () => {
            position = command.data.time
            if (roundsPausedSeek && !playing && position === start) position += 0.48
            startedAt = performance.now()
            const delay = deferSeek ? 900 : 80
            if (playing && !deferSeek) change('advert')
            deferSeek = false
            seeking = true
            change('seeking')
            setTimeout(() => {
              seeking = false
              stamp()
              change('seeked')
              seeks += 1
            }, delay)
          }
          if (seekDelay) setTimeout(seek, seekDelay)
          else seek()
        }
      })
      setInterval(() => { if (playing) stamp() }, 250)
    </script>`,
  }))))
  await openRoom(host, guest, app.origin, false)
  await openSource(host, guest, { link: 'https://rutube.ru/video/' + SAMPLE_RUTUBE_ID + '/?t=708' })
  const warning = guest.getByText('Плеер RUTUBE пока не ответил.', { exact: false })
  await warning.waitFor({ state: 'visible', timeout: 12_000 })
  async function loadPlayerAt(page, time, stale = false, elapsedSeconds = 0) {
    const selector = '#player-stage[data-provider="rutube"] iframe'
    const allowedStarts = Array.from({ length: elapsedSeconds + 1 }, (_, index) => `${selector}[src*="t=${time + index}&"]`)
    const iframe = await page.locator(stale ? selector : allowedStarts.join(', ')).elementHandle({ timeout: 6500 })
    const start = Number(new URL(await iframe.getAttribute('src')).searchParams.get('t'))
    if (stale) assert.ok(start >= time, 'Вкладка открывает RUTUBE на текущем таймкоде комнаты')
    else assert.ok(start >= time && start <= time + elapsedSeconds)
    const frame = await iframe.contentFrame()
    await frame.waitForFunction(() => window.rutube)
    await frame.evaluate((stale) => window.rutube.finishLoading(stale), stale)
    return frame
  }
  const frames = await Promise.all(pages.map((page) => loadPlayerAt(page, 708)))
  let hostFrame = frames[0]
  const guestFrame = frames[1]
  const play = () => hostFrame.evaluate(() => window.rutube.play())
  const pause = () => hostFrame.evaluate(() => window.rutube.pause())
  const seek = (time) => hostFrame.evaluate((position) => window.rutube.seekFromPlayer(position), time)
  async function waitForSharedPlayback(watching = frames) {
    await Promise.all(watching.map((frame) => frame.waitForFunction(() => window.rutube.playing, undefined, { timeout: 4000 })))
      .catch(async (error) => {
        const notice = await host.locator('#player-message-text').textContent()
        const state = await Promise.all(watching.map((frame) => frame.evaluate(() => ({
          playing: window.rutube.playing, time: window.rutube.time(), commands: window.rutube.commands.slice(-6),
        })).catch(() => null)))
        throw new Error(`${notice || error.message} ${JSON.stringify({ requests: requests.slice(-6), players: state })}`, { cause: error })
      })
  }
  const adNotice = guest.getByText('Идёт реклама. После неё плеер вернётся к общей позиции.')

  await adNotice.waitFor({ state: 'visible', timeout: 2000 })
  await host.locator('#player-stage[inert]').waitFor({ state: 'attached' })
  await setHidden(guest, true)
  await host.locator('#player-stage[inert]').waitFor({ state: 'detached', timeout: 4000 })
  await setHidden(guest, false)
  await host.locator('#player-stage[inert]').waitFor({ state: 'attached', timeout: 4000 })
  assert.equal(await guestFrame.evaluate(() => window.rutube.playBeforeReady), false)
  assert.equal(requests.length, 0, 'Первый рекламный блок гостя начинается до нажатия Play ведущим')
  assert.equal(await hostFrame.evaluate(() => window.rutube.playing), false)
  await guestFrame.evaluate(() => window.rutube.finishAd())
  await Promise.all(pages.map((page) => readyForSource(page, 'rutube')))
  await host.locator('#player-stage[inert]').waitFor({ state: 'detached' })
  assert.equal(await guestFrame.evaluate(() => window.rutube.playing), false)
  await play()
  await waitForSharedPlayback()
  for (const frame of frames) {
    await frame.waitForFunction(() => window.rutube.playing && window.rutube.time() >= 708, undefined, { timeout: 3000 })
  }
  const [hostTime, guestTime] = await Promise.all(frames.map((frame) => frame.evaluate(() => window.rutube.time())))
  assert.ok(Math.abs(hostTime - guestTime) < MAX_GAP_SECONDS)
  assert.equal(await hostFrame.evaluate(() => window.rutube.muted), false)
  await hostFrame.evaluate(() => window.rutube.setMuted(true))
  assert.equal(await guestFrame.evaluate(() => window.rutube.muted), false)
  await pause()
  await Promise.all(frames.map((frame) => frame.waitForFunction(() => !window.rutube.playing)))

  await guestFrame.evaluate(() => window.rutube.announceAd())
  await adNotice.waitFor({ state: 'visible' })
  await seek(730)
  await guestFrame.waitForFunction(() => !window.rutube.playing && window.rutube.time() === 730,
    undefined, { timeout: 4000 })
  await adNotice.waitFor({ state: 'hidden' })
  await play()
  await waitForSharedPlayback()
  await guestFrame.evaluate(() => window.rutube.falselyAcknowledgePause())
  await pause()
  await guestFrame.waitForFunction(() => !window.rutube.playing, undefined, { timeout: 4000 })
  await play()
  await waitForSharedPlayback()
  await guestFrame.evaluate(() => window.rutube.deferNextSeek())
  await seek(820)
  await guestFrame.waitForFunction(() => window.rutube.seeking, undefined, { timeout: 2000 })
  await pause()
  await guestFrame.waitForFunction(() => !window.rutube.playing && Math.abs(window.rutube.time() - 820) < 1,
    undefined, { timeout: 4000 })
  await play()
  await waitForSharedPlayback()
  await hostFrame.waitForFunction(() => window.rutube.playing, undefined, { timeout: 3000 })
  await hostFrame.evaluate(() => window.rutube.pauseOnAnnouncement())
  await guestFrame.waitForFunction(() => !window.rutube.playing, undefined, { timeout: 4000 })

  await guestFrame.evaluate(() => window.rutube.deferNextPlay())
  await play()
  await guestFrame.waitForFunction(() => window.rutube.pendingPlay, undefined, { timeout: 3000 })
  await pause()
  await guestFrame.waitForFunction(() => !window.rutube.pendingPlay && !window.rutube.playing, undefined, { timeout: 3000 })

  await play()
  await waitForSharedPlayback()
  await seek(519)
  await Promise.all(frames.map((frame) => frame.waitForFunction(
    () => window.rutube.time() >= 519 && window.rutube.time() < 522 && !window.rutube.seeking,
    undefined, { timeout: 4000 })))
  await guestFrame.evaluate(() => window.rutube.stopUntilSeekIsRetried())
  await hostFrame.evaluate(() => {
    window.rutube.buffer(1060, 1100)
    window.rutube.seekFromPlayer(1060, true)
  })
  await guestFrame.waitForFunction(() => window.rutube.playing && window.rutube.time() >= 1060,
    undefined, { timeout: 7500 }).catch(async (error) => {
    const times = await Promise.all(frames.map((frame) => frame.evaluate(() => window.rutube.time())))
    throw new Error(`Перемотка 08:39 → 17:40: ведущий ${times[0].toFixed(2)}, гость ${times[1].toFixed(2)}`, { cause: error })
  })
  const longSeekTimes = await Promise.all(frames.map((frame) => frame.evaluate(() => window.rutube.time())))
  assert.ok(Math.abs(longSeekTimes[0] - longSeekTimes[1]) < MAX_GAP_SECONDS)
  await seek(740)
  await guestFrame.waitForFunction(() => window.rutube.time() >= 740)
  await host.reload({ waitUntil: 'domcontentloaded' })
  hostFrame = frames[0] = await loadPlayerAt(host, 740, true)
  await waitForSharedPlayback()
  await hostFrame.waitForFunction(() => window.rutube.playing && window.rutube.time() >= 740 && window.rutube.time() < 748,
    undefined, { timeout: 4000 })
  assert.ok(await guestFrame.evaluate(() => window.rutube.time() >= 740 && window.rutube.time() < 748),
    'Событие загрузки ведущего не меняет позицию комнаты')
  const seeksBeforeNative = await guestFrame.evaluate(() => window.rutube.seeks)
  await hostFrame.evaluate(() => window.rutube.seekFromPlayer(780))
  await guestFrame.waitForFunction((seeks) => window.rutube.time() >= 780 && window.rutube.seeks > seeks,
    seeksBeforeNative, { timeout: 3000 })
  const seeksBeforeStall = await guestFrame.evaluate(() => {
    window.rutube.buffer(780, 781)
    window.rutube.pauseSilently()
    return window.rutube.seeks
  })
  await guestFrame.waitForFunction(() => window.rutube.playing, undefined, { timeout: 5500 })
  await wait(1000)
  assert.equal(await guestFrame.evaluate(() => window.rutube.seeks), seeksBeforeStall, 'Догоняющая перемотка ждёт буфера')
  await guestFrame.waitForFunction((seeks) => window.rutube.seeks > seeks, seeksBeforeStall, { timeout: 3500 })
  const recoveredTimes = await Promise.all(frames.map((frame) => frame.evaluate(() => window.rutube.time())))
  assert.ok(Math.abs(recoveredTimes[0] - recoveredTimes[1]) < MAX_GAP_SECONDS, 'Просмотр догоняет после устаревания буфера')

  await pause()
  await Promise.all(frames.map((frame) => frame.waitForFunction(() => !window.rutube.playing)))
  await guestFrame.evaluate(() => window.rutube.ignoreSeek())
  await seek(744)
  await hostFrame.waitForFunction(() => window.rutube.time() === 744)
  assert.notEqual(Math.floor(await guestFrame.evaluate(() => window.rutube.time())), 744)
  await guestFrame.waitForFunction(() => Math.floor(window.rutube.time()) === 744, undefined, { timeout: 4500 })
  await play()
  await waitForSharedPlayback()
  await hostFrame.evaluate(() => {
    window.rutube.seekFromPlayer(18)
    window.rutube.pause()
  })
  await guestFrame.waitForFunction((maxGap) => !window.rutube.playing && Math.abs(window.rutube.time() - 18) < maxGap,
    MAX_GAP_SECONDS, { timeout: 2000 })
  await adNotice.waitFor({ state: 'hidden' })

  await play()
  await waitForSharedPlayback()
  await guestFrame.evaluate(() => window.rutube.announceAd())
  await adNotice.waitFor({ state: 'visible' })
  await adNotice.waitFor({ state: 'hidden', timeout: 2500 })
  await guestFrame.evaluate(() => window.rutube.startAd())
  await adNotice.waitFor({ state: 'visible' })
  await host.getByText('Смотрит рекламу', { exact: true }).waitFor({ state: 'visible' })
  await host.getByRole('button', { name: 'Подождать', exact: true }).click()
  await host.getByText('Общий просмотр на паузе', { exact: true }).waitFor()
  await hostFrame.waitForFunction(() => !window.rutube.playing, undefined, { timeout: 3000 })
  await seek(27)
  await hostFrame.waitForFunction(() => !window.rutube.playing && Math.abs(window.rutube.time() - 27) < 0.15,
    undefined, { timeout: 3000 })
  await guestFrame.evaluate(() => window.rutube.finishAd(false))
  await guestFrame.waitForFunction(() => !window.rutube.playing && window.rutube.time() === 27, undefined, { timeout: 2000 })
  await adNotice.waitFor({ state: 'hidden' })

  await openVideoLinks(host)
  await host.getByLabel('Ссылка на видео', { exact: true }).fill('https://rutube.ru/video/' + SAMPLE_RUTUBE_ID + '/?t=45')
  await host.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
  await openVideoQueue(host)
  await host.getByRole('button', { name: 'Пропустить текущее видео', exact: true }).click()
  const queuedFrames = await Promise.all(pages.map((page) => loadPlayerAt(page, 45)))
  hostFrame = queuedFrames[0]
  await waitForSharedPlayback(queuedFrames)
  await Promise.all(queuedFrames.map((frame) => frame.waitForFunction(
    () => window.rutube.playing && window.rutube.time() >= 45, undefined, { timeout: 3000 })))
  const initialSeeks = await Promise.all(queuedFrames.map((frame, index) => frame.evaluate((delay) => {
    window.rutube.delaySeeks(delay)
    return window.rutube.seeks
  }, 1160 + index * 120)))
  await seek(1580)
  await Promise.all(queuedFrames.map((frame) => frame.waitForFunction(
    () => window.rutube.time() >= 1580 && !window.rutube.seeking, undefined, { timeout: 5500 })))
  const recoveryDeadline = performance.now() + 4800
  const queuedTimes = () => Promise.all(queuedFrames.map((frame) => frame.evaluate(() => window.rutube.time())))
  let times = await queuedTimes()
  while (Math.abs(times[0] - times[1]) >= MAX_GAP_SECONDS && performance.now() < recoveryDeadline) {
    await wait(100)
    times = await queuedTimes()
  }
  assert.ok(Math.abs(times[0] - times[1]) < MAX_GAP_SECONDS, 'После загрузки ролик догоняет ведущего')
  for (let sample = 0; sample < 10; sample += 1) {
    await wait(650)
    times = await queuedTimes()
    assert.ok(Math.abs(times[0] - times[1]) < MAX_GAP_SECONDS, 'RUTUBE остаётся синхронным при медленной перемотке')
  }
  const finalSeeks = await Promise.all(queuedFrames.map((frame) => frame.evaluate(() => window.rutube.seeks)))
  assert.equal(finalSeeks[0], initialSeeks[0], 'Встроенная перемотка уже выполнена у ведущего')
  assert.ok(finalSeeks[1] <= initialSeeks[1] + 2, 'Гость не повторяет перемотку циклически')

  await host.evaluate(() => {
    const original = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      if (typeof data === 'string' && JSON.parse(data).action === 'seek') {
        WebSocket.prototype.send = original
        window.droppedRutubeSeek = true
        return
      }
      return original.call(this, data)
    }
  })
  await queuedFrames[0].evaluate(() => window.rutube.seekFromPlayer(484))
  await host.waitForFunction(() => window.droppedRutubeSeek, undefined, { timeout: 2500 })
  await queuedFrames[1].waitForFunction(() => window.rutube.time() >= 484 && window.rutube.time() < 492
    && !window.rutube.seeking, undefined, { timeout: 7500 })
  const finalTimes = await Promise.all(queuedFrames.map((frame) => frame.evaluate(() => window.rutube.time())))
  assert.ok(Math.abs(finalTimes[0] - finalTimes[1]) < MAX_GAP_SECONDS,
    `Перемотка по показаниям ведущего: ${finalTimes.map((time) => time.toFixed(2)).join(' и ')}`)

  await queuedFrames[1].evaluate(() => window.rutube.falselyAcknowledgeSeek())
  await seek(2110)
  const recovered = [hostFrame, await loadPlayerAt(guest, 2110, false, 3)]
  await Promise.all(recovered.map((frame) => frame.waitForFunction(
    () => window.rutube.playing && window.rutube.time() >= 2110 && window.rutube.time() < 2116, undefined, { timeout: 4000 })))
  const afterFalseAck = await Promise.all(recovered.map((frame) => frame.evaluate(() => window.rutube.time())))
  assert.ok(Math.abs(afterFalseAck[0] - afterFalseAck[1]) < MAX_GAP_SECONDS,
    'Оба плеера восстанавливаются на выбранном таймкоде после ложного подтверждения перемотки')
  await recovered[0].evaluate(() => window.rutube.pause())
  await recovered[1].waitForFunction(() => !window.rutube.playing, undefined, { timeout: 2500 })
  await recovered[0].evaluate(() => window.rutube.play())
  await recovered[1].waitForFunction(() => window.rutube.playing, undefined, { timeout: 2500 })

  await recovered[1].evaluate(() => window.rutube.falselyAcknowledgePause(Infinity))
  const [, pausedAt] = await Promise.all([
    guest.waitForEvent('framedetached', { predicate: (frame) => frame === recovered[1], timeout: 6500 }),
    recovered[0].evaluate(() => {
      window.rutube.pause()
      return window.rutube.time()
    }),
  ])
  const stoppedGuest = await loadPlayerAt(guest, Math.floor(pausedAt))
  await stoppedGuest.waitForFunction((position) => !window.rutube.playing && Math.abs(window.rutube.time() - position) < 1,
    pausedAt, { timeout: 3000 })
  await play()
  await stoppedGuest.waitForFunction(() => window.rutube.playing, undefined, { timeout: 3000 })
  await stoppedGuest.evaluate(() => window.rutube.startAd())
  await adNotice.waitFor({ state: 'visible', timeout: 3000 })
  await pause()
  await stoppedGuest.evaluate(() => window.rutube.failAd())
  await adNotice.waitFor({ state: 'hidden', timeout: 3000 })
  const pausedTimes = await Promise.all([recovered[0], stoppedGuest].map((frame) => frame.evaluate(() => {
    if (window.rutube.playing) throw new Error('Плеер продолжил воспроизведение после команды паузы')
    return window.rutube.time()
  })))
  assert.ok(Math.abs(pausedTimes[0] - pausedTimes[1]) < MAX_GAP_SECONDS)
})

test('Ожидание загрузки и управление ведущего в двух браузерах', { timeout: 65_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const [chrome, gecko] = await Promise.all([chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE }), firefox.launch()])
  const [host, guest] = await Promise.all([
    chrome.newPage({ viewport: { width: 390, height: 844 } }),
    gecko.newPage(),
  ])
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([chrome.close(), gecko.close(), app.close?.()]))
  const pages = [host, guest]
  await Promise.all(pages.map(trackMedia))
  await openRoom(host, guest, app.origin)
  const roomButton = (page, name) => page.getByRole('button', { name, exact: true })
  assert.equal(await host.locator('.player-panel .controls').count(), 0)

  await playVideo(host)
  const playGap = await eventGap(pages, 'playing')
  const waitForGuest = roomButton(host, 'Подождать')
  await guest.locator(VIDEO).evaluate((video) => {
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => HTMLMediaElement.HAVE_CURRENT_DATA })
    video.dispatchEvent(new Event('waiting'))
  })
  await host.locator('#peer-status[data-state="waiting"][title="Загружает видео"]').waitFor({ state: 'attached' })
  assert.ok(await waitForGuest.isHidden())
  await waitForGuest.waitFor({ state: 'visible', timeout: 5500 })
  assert.ok(await waitForGuest.evaluate((button) => Boolean(button.closest('.player-panel'))))
  assert.equal((await positions([host]))[0].paused, false)
  await clearMediaEvents(pages)
  await waitForGuest.click()
  const waitGap = await eventGap(pages, 'pause')
  const pausedAt = (await positions([host]))[0].position
  await host.getByText('Общий просмотр на паузе', { exact: true }).waitFor()
  await guest.locator(VIDEO).evaluate((video) => {
    delete video.readyState
    video.dispatchEvent(new Event('canplay'))
  })
  await host.getByText('Можно продолжать', { exact: true }).waitFor({ state: 'visible' })
  await Promise.all(pages.map((page) => waitForPosition(page, pausedAt, true)))
  await clearMediaEvents(pages)
  await playVideo(host)
  const resumeGap = await eventGap(pages, 'playing', pausedAt - MAX_GAP_SECONDS)
  await clearMediaEvents(pages)
  await seekTo(host, 21)
  const seekGap = await eventGap(pages, 'seeked', 20)
  await clearMediaEvents(pages)
  await pauseVideo(host)
  const pauseGap = await eventGap(pages, 'pause', 20)
  const positionGap = await sampleGap(pages, { paused: true, samples: 4 })

  await guest.reload()
  await guest.waitForFunction(() => document.querySelector('#connection')?.dataset.state === 'connected'
    && document.querySelector('#member-count')?.textContent === '2 / 2')
  await host.setViewportSize({ width: 1280, height: 720 })
  await host.waitForFunction(() => document.querySelector('#room-screen').getBoundingClientRect().height === innerHeight)
  await host.locator('.chat-heading .chat-watch').waitFor({ state: 'attached' })
  await playVideo(host)
  await Promise.all(pages.map((page) => waitForPosition(page, 21, false)))
  await guest.locator(VIDEO).evaluate((video) => {
    Object.defineProperty(video, 'error', { configurable: true, get: () => ({ code: 3 }) })
    video.dispatchEvent(new Event('waiting'))
  })
  await host.locator('#peer-status[data-state="error"]').waitFor()
  await guest.locator(VIDEO).evaluate((video) => {
    delete video.error
    video.dispatchEvent(new Event('canplay'))
  })
  await host.locator('#peer-status[data-state="ready"]').waitFor({ state: 'attached' })
  t.diagnostic(`Разница событий при управлении ведущим и общей паузе до ${Math.round(Math.max(playGap, waitGap, resumeGap, seekGap, pauseGap) * 1000)} мс. Позиции после паузы разошлись на ${Math.round(positionGap * 1000)} мс.`)
})

test('Продолжить просмотр по ссылке и с повторным выбором файла', { timeout: 75_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const [chrome, gecko] = await Promise.all([chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE }), firefox.launch()])
  const [host, guest] = await Promise.all([
    chrome.newPage({ viewport: { width: 390, height: 844 } }),
    gecko.newPage(),
  ])
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([chrome.close(), gecko.close(), app.close?.()]))
  const pages = [host, guest]
  const webm = await readFile(new URL('../public/demo.webm', import.meta.url))
  const url = 'https://nrave-bookmark.test/Вечер.webm'
  for (const page of pages) {
    await page.route('https://nrave-bookmark.test/**', (route) => serveTestWebm(route, webm))
  }
  await openRoom(host, guest, app.origin)

  const continueButton = host.getByRole('button', { name: /Продолжить с/ })
  const homeFromRoom = async () => {
    const oldRoom = new URL(host.url()).pathname.split('/')[2]
    assert.ok((await host.request.post(`${app.origin}/api/rooms/${oldRoom}/close`, { headers: roomHeaders(host, app.origin) })).ok())
    await host.goto(app.origin, { waitUntil: 'domcontentloaded' })
    return oldRoom
  }
  const joinNewRoom = async (oldRoom, position) => {
    await host.waitForURL((url) => url.pathname.startsWith('/r/') && !url.pathname.endsWith(oldRoom))
    await guest.goto(await copyInvite(host), { waitUntil: 'domcontentloaded' })
    await Promise.all(pages.map((page) => waitForPosition(page, position, true)))
    for (const playback of await positions(pages)) assert.ok(Math.abs(playback.position - position) < 0.1)
  }
  await openSource(host, guest, { link: url })
  await Promise.all(pages.map((page) => readyForSource(page, 'file')))
  await seekTo(host, 21)
  await waitForPosition(host, 21, true)
  await openVideoLinks(host)
  await host.getByLabel('Ссылка на видео', { exact: true }).fill('https://nrave-bookmark.test/next.webm')
  await host.getByRole('button', { name: 'Добавить ссылку в очередь', exact: true }).click()
  await host.waitForFunction(() => document.querySelector('#queue-count').textContent === '1')
  const linkedRoom = await homeFromRoom()
  await continueButton.getByText('00:21', { exact: true }).waitFor()
  await continueButton.click()
  await joinNewRoom(linkedRoom, 21)
  assert.deepEqual((await savedQueue(host)).map(item => item.url), ['https://nrave-bookmark.test/next.webm'])
  assert.equal(await host.locator(VIDEO).evaluate((video) => video.currentSrc), new URL(url).href)

  const name = 'Вечер с компьютера.webm'
  const payload = { name, mimeType: 'video/webm', buffer: webm }
  await dropVideo(host, payload)
  await waitForUploadedVideo(pages, name)
  await seekTo(host, 32)
  await waitForPosition(host, 32, true)
  const fileRoom = await homeFromRoom()
  await continueButton.getByText(name, { exact: true }).waitFor()
  assert.equal(await continueButton.getByText('00:32', { exact: true }).count(), 1)
  const pickForResume = async (file) => {
    const [chooser] = await Promise.all([host.waitForEvent('filechooser'), continueButton.click()])
    await chooser.setFiles(file)
  }
  await pickForResume({ ...payload, name: 'Другой файл.webm' })
  await host.getByText('Выберите тот же файл, который смотрели в прошлый раз.', { exact: true }).waitFor()
  assert.equal(new URL(host.url()).pathname, '/')
  await pickForResume(payload)
  await joinNewRoom(fileRoom, 32)
  assert.deepEqual((await savedQueue(host)).map(item => item.url), ['https://nrave-bookmark.test/next.webm'])
  await waitForUploadedVideo(pages, name)
  assert.match(await host.locator(VIDEO).evaluate((video) => video.currentSrc), /\/file\//)
})

test('Приглашение и синхронизация в двух браузерах', { timeout: process.env.NRAVE_TEST_ORIGIN ? 220_000 : 135_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  if (app.close) t.after(app.close)
  else {
    t.diagnostic(`Адрес проверки ${app.origin}`)
    for (const type of ['mp4', 'webm']) {
      const response = await fetch(`${app.origin}/demo.${type}`, { headers: { Range: 'bytes=0-31' } })
      assert.equal(response.status, 206, `Частичная загрузка ${type} для перемотки`)
      assert.equal(response.headers.get('content-type')?.split(';')[0], `video/${type}`)
      assert.equal((await response.arrayBuffer()).byteLength, 32)
    }
  }
  const chrome = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => chrome.close())
  const proxy = process.env.NRAVE_TEST_GUEST_PROXY
  const gecko = await firefox.launch(proxy ? { proxy: { server: proxy } } : {})
  t.after(() => gecko.close())
  t.diagnostic(`Chromium ${chrome.version()}, Firefox ${gecko.version()}`)
  if (proxy) {
    const [first, second] = await Promise.all([networkTrace(chrome), networkTrace(gecko)])
    assert.ok(first.ip !== second.ip, 'Браузеры выходят в интернет через разные публичные адреса')
    t.diagnostic(`Два разных интернет-выхода. Узлы Cloudflare ${first.edge} и ${second.edge}.`)
  }

  await t.test(target ? 'Соединение через заданный адрес' : 'Локальная связь', (subtest) => runScenario(subtest, chrome, gecko, app.origin, {}))
  await t.test('Дополнительные 150 мс RTT к гостю', (subtest) =>
    runScenario(subtest, gecko, chrome, app.origin, { delayMs: 75 }))
  await t.test('Возврат, обрывы, чат и вход по новому приглашению при 300 мс RTT', (subtest) => recoveryScenario(subtest, chrome, gecko, app.origin))
})

test('При блокировке автозапуска гость продолжает с позиции ведущего по касанию видео', { timeout: 75_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const hostBrowser = await firefox.launch()
  const guestBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage({ ...devices['iPhone 12'] })
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close(), app.close?.()]))
  await guest.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play
    let tappedVideo = false
    document.addEventListener('click', (event) => {
      if (event.isTrusted && event.target instanceof Element && event.target.closest('#player-stage')) tappedVideo = true
    }, { capture: true })
    HTMLMediaElement.prototype.play = function () {
      if (this.id === 'room-video' && !tappedVideo) return Promise.reject(new DOMException('Autoplay is blocked in this test', 'NotAllowedError'))
      return play.call(this)
    }
  })
  await host.goto(app.origin)
  await host.getByRole('button', { name: 'Создать комнату', exact: true }).click()
  const link = await copyInvite(host, { blocked: true })
  await host.waitForFunction(() => document.querySelector('#room-video')?.readyState >= HTMLMediaElement.HAVE_METADATA)
  await seekTo(host, 16)
  await waitForPosition(host, 16, true)
  await playVideo(host)
  await waitForPosition(host, 16.2, false)

  await guest.goto(link)
  const activationNotice = guest.getByText('Нажмите Play в плеере.', { exact: true })
  await activationNotice.waitFor({ timeout: 20_000 })
  await waitForPosition(guest, 16, true)
  assert.equal(await guest.getByRole('button', { name: 'Смотреть вместе' }).count(), 0)
  const video = guest.locator(VIDEO)
  const box = await video.boundingBox()
  await video.tap({ position: { x: 25, y: box.height - 48 } })
  await waitForPosition(guest, 16.2, false)
  await sampleGap([host, guest], { paused: false, samples: 6 })
  await activationNotice.waitFor({ state: 'hidden' })
})

test('Мобильный плеер сохраняет плавность при сверке позиции и буферизации', { timeout: 75_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  if (app.close) t.after(app.close)
  const hostBrowser = await firefox.launch()
  t.after(() => hostBrowser.close())
  const guestBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(() => guestBrowser.close())
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage({ ...devices['iPhone 12'] })
  const pages = [host, guest]
  closeTestRoom(t, host, guest, app.origin)
  await Promise.all(pages.map(trackMedia))
  await openRoom(host, guest, app.origin)
  await playVideo(host)
  let clockShift
  const readyBy = Date.now() + 15_000
  while (Date.now() < readyBy) {
    const [hostPlayback, guestPlayback] = await positions(pages)
    const difference = hostPlayback.position - guestPlayback.position
    if (!hostPlayback.paused && !guestPlayback.paused && hostPlayback.position >= 1 && guestPlayback.position >= 1
      && Math.abs(difference) <= 0.25) {
      clockShift = 0.45 + difference
      break
    }
    await wait(110)
  }
  assert.notEqual(clockShift, undefined, 'Плееры вышли на общую позицию до имитации расхождения')

  await guest.locator(VIDEO).evaluate((video, clockShift) => {
    const prototype = HTMLMediaElement.prototype
    const time = Object.getOwnPropertyDescriptor(prototype, 'currentTime')
    const ready = Object.getOwnPropertyDescriptor(prototype, 'readyState').get
    const buffer = Object.getOwnPropertyDescriptor(prototype, 'buffered').get
    const seeks = []
    // Simulate the mobile playhead clock without seeking or making a media request from the test.
    let clockOffset = clockShift
    let stalledAt = null
    let shortBuffer = false
    Object.defineProperties(video, {
      currentTime: {
        get: () => stalledAt ?? time.get.call(video) + clockOffset,
        set(position) {
          seeks.push({ from: video.currentTime, to: position })
          clockOffset = 0
          time.set.call(video, position)
        },
      },
      readyState: { get: () => stalledAt === null ? ready.call(video) : HTMLMediaElement.HAVE_CURRENT_DATA },
      buffered: { get: () => shortBuffer ? { length: 1, start: () => video.currentTime, end: () => video.currentTime + 0.3 } : buffer.call(video) },
    })
    window.mobilePlayback = {
      seeks,
      stall() {
        stalledAt = video.currentTime
        video.dispatchEvent(new Event('waiting'))
      },
      recover() {
        clockOffset = stalledAt - time.get.call(video)
        stalledAt = null
        shortBuffer = true
      },
      allowFullBuffer() { shortBuffer = false },
    }
  }, clockShift)

  const smallGap = await sampleGap(pages, { paused: false, samples: 15 })
  const guestSeeks = () => guest.evaluate(() => window.mobilePlayback.seeks)
  assert.deepEqual(await guestSeeks(), [], 'Небольшое опережение не вызывает обратную перемотку')
  await clearMediaEvents(pages)
  await guest.evaluate(() => window.dispatchEvent(new Event('focus')))
  await sampleGap(pages, { paused: false, samples: 9 })
  assert.deepEqual(await guestSeeks(), [], 'Сверка в видимой вкладке не перематывает видео')
  assert.equal(await guest.evaluate(() => window.mediaEvents.some(({ name }) => name === 'pause')), false, 'Сверка в видимой вкладке не прерывает видео')

  await guest.evaluate(() => window.mobilePlayback.stall())
  await wait(1700)
  assert.deepEqual(await guestSeeks(), [], 'Буферизация не прерывается новым переходом')
  await guest.evaluate(() => window.mobilePlayback.recover())
  await wait(1000)
  assert.deepEqual(await guestSeeks(), [], 'Плеер не перематывает в ещё не загруженный участок')
  await guest.evaluate(() => window.mobilePlayback.allowFullBuffer())
  await guest.waitForFunction(() => window.mobilePlayback.seeks.length > 0, undefined, { timeout: 8000 })
  await guest.waitForFunction(() => {
    const video = document.querySelector('#room-video')
    return !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
  }, undefined, { timeout: 8000 })
  const recoveredGap = await sampleGap(pages, { paused: false, samples: 15 })
  const seeks = await guestSeeks()
  assert.equal(seeks.length, 1, 'После восстановления буфера достаточно одного перехода')
  assert.ok(seeks[0].to > seeks[0].from, 'Плеер догоняет общую позицию без отката')
  t.diagnostic(`В мобильном профиле. Расхождение ${Math.round(smallGap * 1000)} мс без перемотки, после восстановления ${Math.round(recoveredGap * 1000)} мс.`)
})

test('На широком экране видео и чат используют доступное пространство', { timeout: 60_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const hostBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const guestBrowser = await firefox.launch()
  const host = await hostBrowser.newPage()
  const guest = await guestBrowser.newPage()
  const pages = [host, guest]
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close(), app.close?.()]))
  await host.addInitScript(() => localStorage.setItem('nrave-chat-delay', '10'))
  await openRoom(host, guest, app.origin)

  for (const [width, height] of [[1280, 720], [1916, 899], [1918, 923], [2560, 1440]]) {
    await Promise.all(pages.map(async (page) => {
      await page.setViewportSize({ width, height })
      await page.waitForFunction(({ width, height }) => {
        const box = (selector) => document.querySelector(selector).getBoundingClientRect()
        const player = box('.player-panel')
        const stage = box('#player-stage')
        const video = box('#room-video')
        const chat = box('#chat-panel')
        const composer = box('#chat-form')
        return stage.left === 0 && stage.top === 0 && stage.width === width && stage.height === height
          && chat.left > width / 2 && chat.right <= width && composer.bottom <= chat.bottom
          && chat.top > player.top && chat.bottom < player.bottom
          && Math.abs(video.width - stage.width) < 1 && Math.abs(video.height - stage.height) < 1
          && getComputedStyle(document.querySelector('#room-video')).objectFit === 'cover'
          && height - chat.bottom >= 60
          && stage.bottom <= height && document.querySelector('#room-video').controls
          && !document.querySelector('.player-panel .controls') && document.documentElement.scrollWidth <= width
      }, { width, height }, { timeout: 5000 })
    }))
  }
  assert.equal(await guest.locator('#invite-room').count(), 0)
  const toggle = await openRoomMenuInPlace(host)
  assert.ok(await host.locator('#invite-room').isVisible())
  await toggle.focus()
  await host.keyboard.press('Tab')
  assert.ok(await host.locator('#choose-video').evaluate(el => el === document.activeElement))
  await host.keyboard.press('Escape')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.ok(await toggle.evaluate(el => el === document.activeElement))
  await openVideoQueue(host)
  assert.ok(await host.locator('#room-queue').isVisible())
  await host.mouse.click(120,120)
  const empty = await host.locator('#chat-log').boundingBox()
  assert.ok(await host.evaluate(({x, y}) => document.elementFromPoint(x + 50, y + 10).id === 'room-video', empty))
  await sendChat(guest, 'Стекло')
  await chatMessage(host, 'Стекло').waitFor()
  const opacity = value => host.waitForFunction(v => getComputedStyle(document.querySelector('.chat-history')).opacity === v, value, {timeout:12000})
  await opacity('1')
  const start = Date.now()
  await opacity('0')
  assert.ok(Date.now() - start >= 9500)
  const launcher = host.locator('.chat-launcher')
  await launcher.waitFor({ state: 'visible' })
  const icon = await launcher.boundingBox()
  assert.equal(icon.width, 48)
  assert.equal(await host.locator('#chat-input').evaluate(el => getComputedStyle(el).opacity), '0')
  const composer = await host.locator('#chat-form').boundingBox()
  assert.ok(await host.evaluate(({x, y}) => document.elementFromPoint(x + 100, y + 24).id === 'room-video', composer))
  const badge = launcher.locator('.chat-unread')
  assert.ok(await badge.isHidden())
  await sendChat(guest, 'Новое сообщение')
  await launcher.getByText('1', { exact: true }).waitFor({ timeout: 3000 })
  assert.ok(await launcher.isVisible())
  assert.equal(await badge.innerText(), '1')
  await sendChat(guest, 'Ещё одно сообщение')
  await launcher.getByText('2', { exact: true }).waitFor({ timeout: 3000 })
  const incoming = await chatMessage(host, 'Ещё одно сообщение').boundingBox()
  await host.mouse.move(incoming.x + 5, incoming.y + 5)
  assert.equal(await host.evaluate(({x, y}) => document.elementFromPoint(x + 5, y + 5).id, incoming), 'room-video')
  assert.equal(await host.locator('.chat-history').evaluate(el => getComputedStyle(el).opacity), '0')
  assert.equal(await badge.innerText(), '2')
  await host.mouse.move(icon.x - 6, icon.y + 24)
  await opacity('1')
  await host.waitForFunction(() => getComputedStyle(document.querySelector('#chat-input')).opacity === '1')
  assert.ok(await badge.isHidden())
  await host.mouse.click(icon.x + 24, icon.y + 24)
  assert.equal(await host.evaluate(() => document.activeElement.id), 'chat-input')
  assert.deepEqual(await host.locator('#chat-form').boundingBox(), composer)
})

test('Масштаб видео и перемещение чата сохраняются на ПК', { timeout: 45_000 }, async t => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  t.after(async () => { await browser.close(); await app.close() })
  const page = await browser.newPage({ viewport: { width: 1410, height: 696 } })
  page.setDefaultTimeout(5500)
  await page.addInitScript(() => localStorage.setItem('nrave-chat-delay', '0'))
  await page.goto(app.origin)
  await page.click('#create-room')
  await page.waitForSelector('#room-video')
  const mode = () => page.locator('#room-video').evaluate(video => getComputedStyle(video).objectFit)
  assert.equal(await mode(), 'cover')
  const grip = page.locator('.chat-grip')
  const form = page.locator('#chat-form')
  const drag = async (x, y) => {
    const box = await grip.boundingBox()
    await page.mouse.move(box.x + 10, box.y + 18)
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 8 })
    await page.mouse.up()
    return form.boundingBox()
  }
  await sendChat(page, 'Первое сообщение')
  for (const x of [0, 1409]) {
    for (const y of [695, 0]) {
      const box = await drag(x, y)
      assert.ok(x ? box.x + box.width >= 1400 : box.x <= 10)
      assert.ok(y ? box.y + box.height <= 622 && box.y > 500 : box.y <= 65)
      await page.locator('#chat-send').evaluate(button => {
        const b = button.getBoundingClientRect()
        if (!button.contains(document.elementFromPoint(b.x + b.width/2, b.y + b.height/2))) throw Error('Перекрыта отправка')
      })
    }
  }
  await page.click('#chat-emoji-toggle')
  const picker = await page.locator('#chat-emoji-picker').boundingBox()
  assert.ok(picker.y > (await form.boundingBox()).y && picker.height > 80)
  await page.keyboard.press('Escape')
  await page.click('#room-menu-toggle')
  const popup = page.context().waitForEvent('page')
  await page.click('#room-settings-toggle')
  const settings = await popup
  await settings.click('[data-panel=video]')
  await settings.getByText('Показать целиком', { exact: true }).click()
  await settings.click('#room-settings-save')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('video')).objectFit === 'contain')
  await settings.close()
  await page.reload()
  await page.waitForSelector('#room-video')
  assert.equal(await mode(), 'contain')
  await page.setViewportSize({ width: 850, height: 580 })
  await page.waitForFunction(() => {
    const box = document.querySelector('#chat-form').getBoundingClientRect()
    return box.right <= innerWidth && box.right > innerWidth - 12 && box.top >= 60 && box.top < 75
  })
  await grip.dblclick()
  assert.ok((await form.boundingBox()).y > 400)
  await page.setViewportSize({ width: 390, height: 780 })
  await grip.waitFor({ state: 'hidden' })
  assert.ok(await page.locator('.player-panel #choose-video').isVisible())
})

test('Настройки чата применяются в открытой комнате только у выбравшего их зрителя', { timeout: 60_000 }, async (t) => {
  const target = process.env.NRAVE_TEST_ORIGIN
  const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
  const hostBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const guestBrowser = await firefox.launch()
  const hostContext = await hostBrowser.newContext()
  const host = await hostContext.newPage()
  const guest = await guestBrowser.newPage()
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([hostBrowser.close(), guestBrowser.close(), app.close?.()]))
  await openRoom(host, guest, app.origin)

  const launcher = host.locator('.chat-launcher')
  await launcher.waitFor({ state: 'visible', timeout: 2000 })
  await sendChat(guest, 'Закрытый чат')
  await launcher.getByText('1').waitFor({ timeout: 3000 })
  await launcher.hover()
  await host.hover('#chat-input')
  await host.fill('#chat-input', 'Черновик')
  const text = chatMessage(host, 'Закрытый чат')
  await text.hover()
  await host.mouse.move(30, 50)
  await host.keyboard.type('!')
  assert.equal(await host.inputValue('#chat-input'), 'Черновик!')
  await host.waitForTimeout(2150)
  await host.keyboard.type('!')
  assert.equal(await host.inputValue('#chat-input'), 'Черновик!!')
  await host.keyboard.press('Escape')
  await launcher.waitFor({ state: 'visible', timeout: 1000 })
  await host.mouse.move(500, 300)
  assert.ok(await launcher.isVisible())
  await launcher.hover()
  await host.hover('#chat-input')
  assert.equal(await host.inputValue('#chat-input'), 'Черновик!!')
  await host.fill('#chat-input', '')
  await host.mouse.move(30, 50)
  const video = await host.locator(VIDEO).elementHandle()
  const menu = await openRoomMenuInPlace(host)
  const settingsToggle = host.getByRole('button', { name: 'Настройки', exact: true })
  const profile = hostContext.waitForEvent('page')
  await settingsToggle.click()
  const tab = await profile
  const privacy = tab.getByRole('link', { name: 'Конфиденциальность' })
  assert.equal(await privacy.getAttribute('href'), '/privacy')
  assert.equal(await privacy.getAttribute('target'), '_blank')
  assert.equal(await tab.getByText('Тема', { exact: true }).count(), 0)
  await tab.fill('#room-nickname', 'Киноман')
  await tab.click('[data-panel=chat]')
  const delay = tab.locator('#chat-delay')
  assert.equal(await delay.inputValue(), 'instant')
  assert.deepEqual(await delay.locator('option').evaluateAll(nodes => nodes.map(n => n.value)), ['instant','5','10','15','30','60','0'])
  assert.equal(await tab.locator('.sample-message strong').textContent(), 'Киноман')
  await delay.selectOption('30')
  await tab.click('#settings-cancel')
  assert.equal(await delay.inputValue(), 'instant')
  assert.notEqual(await tab.locator('#room-nickname').inputValue(), 'Киноман')
  await host.mouse.move(30, 50)
  await delay.selectOption('5')
  await tab.click('#room-settings-save')
  await host.waitForSelector('.chat-launcher', { timeout: 8000 })
  await delay.selectOption('0')
  await tab.click('#room-settings-save')
  assert.equal(await tab.locator('#settings-feedback').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(22, 98, 63)')
  await host.waitForSelector('.chat-launcher', { state: 'hidden', timeout: 3000 })
  assert.ok(await tab.locator('#sample-toggle').isHidden())
  await tab.reload()
  await tab.click('[data-panel=chat]')
  assert.equal(await delay.inputValue(), '0')
  assert.equal(await guest.evaluate(() => localStorage.getItem('nrave-chat-delay')), null)
  await tab.close()
  await host.waitForTimeout(10600)
  assert.ok(await host.locator('.chat-launcher').isHidden())
  assert.ok(await video.evaluate(player => player.isConnected))
  assert.equal(await menu.getAttribute('aria-expanded'), 'false')
})

test('Обои чата видны только выбравшему их участнику и сохраняются после перезагрузки', { timeout: 45_000 }, async (t) => {
  const app = await startServer({ port: 0 })
  const browser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
  const [host, guest] = await Promise.all([browser.newPage({viewport:{width:680,height:900}}), browser.newPage({ ...devices['Pixel 7'] })])
  closeTestRoom(t, host, guest, app.origin)
  t.after(() => Promise.all([browser.close(), app.close()]))
  await openRoom(host, guest, app.origin, false)

  const wallpaper = (page) => page.locator('.chat-history').getAttribute('data-wallpaper')
  async function openWallpapers(page) {
    await page.getByRole('button', { name: 'Действия комнаты', exact: true }).click()
    await page.getByRole('button', { name: 'Настройки', exact: true }).click()
    await page.getByRole('button', { name: 'Обои чата', exact: true }).click()
    const picker = page.getByRole('region', { name: 'Обои чата', exact: true })
    await picker.waitFor()
    return picker
  }

  const hostPicker = await openWallpapers(host)
  assert.ok(await hostPicker.getByRole('radio', { name: 'Без обоев' }).isChecked())
  await hostPicker.getByText('Орбита', { exact: true }).click()
  assert.equal(await wallpaper(host), 'orbit')
  assert.equal(await wallpaper(guest), null)
  const tiles = await hostPicker.locator('.chat-wallpaper-sample').evaluateAll(async (samples) => Promise.all(samples.map(async (sample) => {
    const { backgroundImage, backgroundSize } = getComputedStyle(sample)
    const url = backgroundImage.match(/url\("([^"]+)"\)/)?.[1]
    const image = new Image()
    image.src = url
    await image.decode()
    return [image.naturalWidth, image.naturalHeight, backgroundSize]
  })))
  assert.deepEqual(tiles, Array.from({ length: 4 }, () => [736, 736, '203px 203px, cover']))

  await hostPicker.getByRole('button', { name: 'К настройкам оформления' }).click()
  assert.ok(await host.getByRole('radiogroup', { name: 'Цвет ника' }).isVisible())
  const wallpaperToggle = host.getByRole('button', { name: 'Обои чата', exact: true })
  assert.ok(await wallpaperToggle.evaluate((button) => button === document.activeElement))
  assert.equal(await wallpaperToggle.locator('#chat-wallpaper-current').textContent(), 'Орбита')
  await wallpaperToggle.click()
  assert.ok(await hostPicker.getByRole('radio', { name: 'Орбита' }).isChecked())
  await host.keyboard.press('Escape')
  assert.ok(await hostPicker.isHidden())
  assert.ok(await host.locator('#room-menu-toggle').evaluate((button) => button === document.activeElement))

  const guestPicker = await openWallpapers(guest)
  await guestPicker.getByText('Ночной лес', { exact: true }).click()
  assert.equal(await wallpaper(guest), 'forest')
  assert.equal(await wallpaper(host), 'orbit')

  await host.reload()
  await host.locator('#room-menu-toggle').waitFor()
  assert.equal(await wallpaper(host), 'orbit')
  await openWallpapers(host)
  await hostPicker.getByText('Без обоев', { exact: true }).click()
  assert.equal(await wallpaper(host), null)
  assert.equal(await wallpaper(guest), 'forest')
  await host.reload()
  await host.locator('#room-menu-toggle').waitFor()
  assert.equal(await wallpaper(host), null)
})

if (process.env.NRAVE_MOBILE_TESTS === '1') {
  test('Двойной тап ставит любимую реакцию в мобильных браузерах', { timeout: 75_000 }, async (t) => {
    const app = await startServer({ port: 0 })
    t.after(app.close)
    const profiles = [
      { name: 'iPhone 16', engine: webkit, options: {} },
      { name: 'Pixel 7', engine: chromium, options: { executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE } },
    ]
    for (const { name, engine, options } of profiles) {
      await t.test(name, async (subtest) => {
        const browser = await engine.launch(options)
        subtest.after(() => browser.close())
        const host = await browser.newPage()
        const guest = await browser.newPage({ ...devices[name] })
        await openRoom(host, guest, app.origin, false)

        async function doubleTap(text) {
          const message = chatMessage(guest, text)
          await message.scrollIntoViewIfNeeded()
          await message.evaluate((element) => Promise.allSettled(element.closest('li').getAnimations().map((animation) => animation.finished)))
          const box = await message.boundingBox()
          assert.ok(box)
          const x = box.x + box.width / 2
          const y = box.y + box.height / 2
          await guest.touchscreen.tap(x, y)
          await guest.touchscreen.tap(x, y)
        }

        const first = 'Реакция по умолчанию'
        await sendChat(host, first)
        await doubleTap(first)
        await chatRow(host, first).locator('[data-reaction="heart"]').waitFor({ timeout: 5000 })
        assert.ok(await guest.locator('#chat-actions').isHidden())

        const practice = 'Ещё одна обычная реакция'
        await sendChat(host, practice)
        for (const text of [first, practice]) {
          await chatMessage(guest, text).tap()
          const menu = guest.locator('#chat-actions')
          await menu.getByRole('button', { name: 'Смех', exact: true }).tap()
          await chatRow(host, text).locator('[data-reaction="laugh"]').waitFor()
        }

        await guest.reload()
        await guest.locator('#connection[data-state="connected"]').waitFor({ state: 'attached' })
        const next = 'Двойной тап после перезагрузки'
        await sendChat(host, next)
        await doubleTap(next)
        await chatRow(host, next).locator('[data-reaction="laugh"]').waitFor({ timeout: 5000 })
        assert.ok(await guest.locator('#chat-actions').isHidden())

        const own = 'Сообщение гостя для моего ответа'
        await sendChat(guest, own)
        await chatMessage(guest, own).tap()
        await guest.getByRole('button', { name: 'Ответить', exact: true }).tap()
        assert.equal(await guest.locator('#chat-reply-text').textContent(), own)
        const reply = 'Отвечаю на своё сообщение с телефона'
        await sendChat(guest, reply)
        const quote = chatRow(host, reply).locator('.message-quote')
        await quote.waitFor()
        assert.equal(await quote.textContent(), own)
      })
    }
  })

  test('Мобильная главная центрирует кнопки и сохранённый просмотр', async (t) => {
    const app = await startServer({ port: 0 })
    t.after(app.close)
    const browser = await webkit.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ ...devices['iPhone 12'], reducedMotion: 'no-preference' })
    await page.goto(app.origin)
    await page.getByRole('button', { name: 'Создать комнату', exact: true }).waitFor()
    await page.evaluate(() => localStorage.setItem('nrave-watch-bookmark', JSON.stringify({
      kind: 'file', title: 'Фильм.webm', position: 1122, duration: 3366,
    })))
    await page.reload()
    await page.getByText('Продолжить с 18:42').waitFor()
    const create = await page.locator('#create-room').boundingBox()
    const join = await page.locator('#toggle-join').boundingBox()
    assert.ok(create && join && create.width === join.width && join.y >= create.y + create.height)
    const group = await page.locator('.home-actions').boundingBox()
    assert.ok(group && Math.abs(group.y + group.height / 2 - page.viewportSize().height / 2) < 40)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.equal(await page.locator('footer, a[href="/privacy"]').count(), 0)
    await page.locator('#toggle-join').tap()
    assert.ok(await page.locator('#join-link').isVisible())
  })

  async function setKeyboardViewport(page, height, offsetTop = 0, layoutHeight = height) {
    await page.evaluate(({ height, offsetTop, layoutHeight }) => {
      Object.defineProperties(visualViewport, {
        height: { configurable: true, get: () => height },
        offsetTop: { configurable: true, get: () => offsetTop },
      })
      Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => layoutHeight })
      visualViewport.dispatchEvent(new Event('resize'))
      visualViewport.dispatchEvent(new Event('scroll'))
    }, { height, offsetTop, layoutHeight })
  }

  function waitForKeyboardChat(page, dimensions) {
    return page.waitForFunction(({ width, height }) => {
      const stage = document.querySelector('#player-stage').getBoundingClientRect()
      const video = document.querySelector('#room-video').getBoundingClientRect()
      const chat = document.querySelector('#chat-panel').getBoundingClientRect()
      const input = document.querySelector('#chat-input')
      const field = input.getBoundingClientRect()
      const send = document.querySelector('#chat-send').getBoundingClientRect()
      const bottom = visualViewport.offsetTop + visualViewport.height
      return document.querySelector('#room-screen').dataset.keyboard === 'chat'
        && Math.abs(stage.width - width) < 1 && Math.abs(stage.height - height) < 1
        && Math.abs(video.width - width) < 1 && Math.abs(video.height - height) < 1
        && bottom - chat.bottom >= -1 && bottom - chat.bottom < 12
        && field.top >= visualViewport.offsetTop && field.bottom <= bottom && send.bottom <= bottom
        && document.elementFromPoint(field.x + field.width / 2, field.y + field.height / 2) === input
    }, dimensions, { timeout: 5000 })
  }

  async function checkLandscapeKeyboard(page) {
    const input = page.getByRole('textbox', { name: 'Сообщение' })
    await input.blur()
    await page.setViewportSize({ width: 844, height: 390 })
    await setKeyboardViewport(page, 390)
    await page.waitForFunction(() => document.querySelector('#room-screen').style.getPropertyValue('--visible-height') === '390px')
    const stage = page.locator('#player-stage')
    await stage.evaluate((element) => Promise.allSettled(element.getAnimations().map((animation) => animation.finished)))
    const normal = await stage.boundingBox()
    await input.focus()
    await setKeyboardViewport(page, 175)
    await waitForKeyboardChat(page, normal)
  }

  test('WebKit на телефонных размерах', { timeout: 90_000 }, async (t) => {
    const target = process.env.NRAVE_TEST_ORIGIN
    const app = target ? { origin: new URL(target).origin } : await startServer({ port: 0 })
    if (app.close) t.after(app.close)
    const browser = await webkit.launch()
    const host = await browser.newPage({ ...devices['iPhone 16'] })
    const guest = await browser.newPage({ ...devices['iPhone 16'] })
    closeTestRoom(t, host, guest, app.origin)
    t.after(() => browser.close())
    await openRoom(host, guest, app.origin, false)

    // The video notice can change the chat size while the demo is still loading.
    await Promise.all([host, guest].map((page) => page.waitForFunction(() => {
      const video = document.querySelector('#room-video')
      const notice = document.querySelector('#player-message')
      const retry = document.querySelector('#player-action')
      return video && (notice.hidden || (!retry.hidden && retry.textContent === 'Повторить загрузку'))
    }, undefined, { timeout: 15_000 })))
    const hostToggle = await openRoomMenuInPlace(host)
    assert.equal(await hostToggle.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)')
    await host.getByRole('button', { name: 'Настройки', exact: true }).tap()
    const settings = host.getByRole('region', { name: 'Настройки', exact: true })
    const settingsBox = await settings.boundingBox()
    const videoBox = await host.locator('#player-stage').boundingBox()
    assert.ok(settingsBox && videoBox && settingsBox.y >= videoBox.y + videoBox.height)
    assert.equal(await settings.getByText('Тема', { exact: true }).count(), 0)
    const colorPicker = host.getByRole('radiogroup', { name: 'Цвет ника' })
    const pickerBox = await colorPicker.boundingBox()
    assert.ok(pickerBox && pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= host.viewportSize().width)
    const nickname = settings.getByRole('textbox', { name: 'Никнейм' })
    const phoneHeight = host.viewportSize().height
    await nickname.tap()
    await setKeyboardViewport(host, 290, 16, phoneHeight)
    await host.waitForFunction(() => {
      const field = document.querySelector('#room-nickname')
      const { left, top, width, bottom } = field.getBoundingClientRect()
      const content = field.closest('.room-settings-content').getBoundingClientRect()
      return document.querySelector('#room-screen').dataset.keyboard === 'form'
        && top >= Math.max(content.top, visualViewport.offsetTop) - 1
        && bottom <= Math.min(content.bottom, visualViewport.offsetTop + visualViewport.height) + 1
        && document.elementFromPoint(left + width / 2, (top + bottom) / 2) === field
    }, undefined, { timeout: 5000 })
    await nickname.blur()
    await setKeyboardViewport(host, phoneHeight)
    await host.waitForFunction(() => !document.querySelector('#room-screen').dataset.keyboard)
    await host.getByRole('button', { name: 'Обои чата', exact: true }).tap()
    const wallpaperPicker = host.getByRole('region', { name: 'Обои чата', exact: true })
    const [wallpaperBox, playerBox] = await Promise.all([wallpaperPicker.boundingBox(), host.locator('#player-stage').boundingBox()])
    assert.ok(wallpaperBox && playerBox && wallpaperBox.y >= playerBox.y + playerBox.height
      && wallpaperBox.x >= 0 && wallpaperBox.x + wallpaperBox.width <= host.viewportSize().width)
    await wallpaperPicker.getByText('Аркада', { exact: true }).tap()
    assert.equal(await host.locator('.chat-history').getAttribute('data-wallpaper'), 'arcade')
    assert.equal(await guest.locator('.chat-history').getAttribute('data-wallpaper'), null)
    await wallpaperPicker.getByRole('button', { name: 'Закрыть обои чата' }).tap()
    assert.equal(await hostToggle.getAttribute('aria-expanded'), 'false')
    assert.ok(await colorPicker.isHidden())
    const guestToggle = await openRoomMenuInPlace(guest)
    assert.ok(await guest.getByRole('link', { name: 'Выйти из комнаты' }).isVisible())
    await guest.getByRole('textbox', { name: 'Сообщение' }).tap()
    assert.equal(await guestToggle.getAttribute('aria-expanded'), 'false')
    await guest.getByRole('textbox', { name: 'Сообщение' }).blur()

    for (const [width, height] of [[320, 700], [375, 812], [390, 844], [393, 659], [393, 852], [402, 874], [430, 932], [440, 956], [844, 390]]) {
      await guest.setViewportSize({ width, height })
      await guest.waitForFunction(({ width, height }) => {
        const viewport = window.visualViewport
        const form = document.querySelector('#chat-form').getBoundingClientRect()
        const video = document.querySelector('#player-stage').getBoundingClientRect()
        const header = document.querySelector('.room-header').getBoundingClientRect()
        const videoButton = document.querySelector('#choose-video').getBoundingClientRect()
        const menuButton = document.querySelector('#room-menu-toggle').getBoundingClientRect()
        const input = document.querySelector('#chat-input')
        const chatHeading = document.querySelector('.chat-heading').getBoundingClientRect()
        const watch = document.querySelector('.player-panel .chat-watch')?.getBoundingClientRect()
        const buttonsOnVideo = Boolean(document.querySelector('.player-panel .room-tools'))
        const placement = width <= 760
          ? buttonsOnVideo && header.height === 0 && Math.abs(video.width - width) < 1
            && Math.abs(video.height - (width * 9 / 16 + 48)) < 1
            && videoButton.top >= video.top && videoButton.top - video.top <= 8 && menuButton.bottom <= video.bottom
            && menuButton.right <= video.right && video.right - menuButton.right <= 8
            && videoButton.height === 44 && videoButton.width >= 44 && videoButton.width <= 72
            && menuButton.height === 44 && menuButton.width === 44
            && form.height <= 54 && input.getBoundingClientRect().height <= 42
          : !buttonsOnVideo && header.height > 0 && menuButton.bottom <= header.bottom
        return Math.abs(viewport.width - width) < 2 && form.left >= 0 && form.right <= width + 1
          && form.bottom <= Math.min(height, viewport.height + viewport.offsetTop) + 1 && form.height >= 44 && video.width > 190
          && placement
          && chatHeading.height === 0 && watch?.height === 0
          && Math.abs(videoButton.top - menuButton.top) < 1
          && videoButton.right <= menuButton.left && menuButton.left - videoButton.right <= 8
          && parseFloat(getComputedStyle(input).fontSize) >= 16 && document.documentElement.scrollWidth <= width + 1
      }, { width, height }, { timeout: 5000 })
    }

    await guest.setViewportSize({ width: 393, height: 852 })
    await guest.waitForFunction(() => document.querySelector('#room-screen').style.getPropertyValue('--visible-height') === '852px')
    const videoButton = guest.getByRole('button', { name: 'Видео', exact: true })
    const platformPicker = guest.getByRole('region', { name: 'Видео и очередь' })
    assert.equal(await guest.locator('#media-visibility').count(), 0)
    await videoButton.tap()
    await platformPicker.waitFor({ state: 'visible' })
    await platformPicker.evaluate((panel) => Promise.allSettled(panel.getAnimations().map((animation) => animation.finished)))
    assert.equal(await videoButton.evaluate((button) => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)')
    assert.ok(await platformPicker.evaluate((panel) => {
      const box = panel.getBoundingClientRect()
      const button = document.querySelector('#choose-video').getBoundingClientRect()
      const stage = document.querySelector('#player-stage').getBoundingClientRect()
      const maxHeight = parseFloat(getComputedStyle(panel).maxHeight)
      return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= visualViewport.height + 1
        && box.top >= button.bottom && box.top + maxHeight <= stage.bottom
    }))
    await guest.getByRole('button', { name: 'Очередь видео', exact: true }).tap()
    await guest.locator('#room-queue').waitFor({ state: 'visible' })
    await videoButton.tap()
    await platformPicker.waitFor({ state: 'hidden' })
    await guest.locator('#room-queue').waitFor({ state: 'hidden' })
    assert.equal(await guest.locator('#queue-toggle').getAttribute('aria-expanded'), 'false')

    await videoButton.tap()
    const address = platformPicker.getByLabel('Предложить видео', { exact: true })
    await address.tap()
    await setKeyboardViewport(guest, 324, 24, 852)
    await guest.waitForFunction(() => {
      const field = document.querySelector('#media-url').getBoundingClientRect()
      return document.querySelector('#room-screen').dataset.keyboard === 'form'
        && field.top >= visualViewport.offsetTop && field.bottom <= visualViewport.offsetTop + visualViewport.height
        && document.elementFromPoint(field.x + field.width / 2, field.y + field.height / 2)?.id === 'media-url'
    })
    await setKeyboardViewport(guest, 852)
    await videoButton.tap()
    await platformPicker.waitFor({ state: 'hidden' })

    await sendChat(guest, 'Сообщение из WebKit')
    await chatMessage(host, 'Сообщение из WebKit').waitFor()
    const question = 'Вопрос для ответа с телефона'
    await sendChat(host, question)
    assert.ok(await chatRow(guest, question).locator('.message-author').isHidden())
    const normal = await guest.locator('#player-stage').boundingBox()
    const input = guest.getByRole('textbox', { name: 'Сообщение' })
    await input.blur()
    assert.notEqual(await input.evaluate((field) => getComputedStyle(field).backgroundColor), 'rgba(0, 0, 0, 0)')
    await chatMessage(guest, question).tap()
    const menu = guest.locator('#chat-actions')
    await menu.waitFor()
    assert.ok(await menu.evaluate((actions) => {
      const box = actions.getBoundingClientRect()
      const panel = document.querySelector('#chat-panel').getBoundingClientRect()
      return box.left >= panel.left && box.right <= panel.right && box.top >= panel.top && box.bottom <= panel.bottom
    }), 'Меню реакций помещается в чат на телефоне')
    await menu.getByRole('button', { name: 'Смех', exact: true }).tap()
    await chatRow(host, question).locator('[data-reaction="laugh"]').waitFor()
    await chatRow(guest, question).locator('[data-reaction="laugh"]').waitFor()
    await assertMessageFooter(chatRow(guest, question), 1)
    await chatMessage(guest, question).tap()
    await guest.getByRole('button', { name: 'Ответить', exact: true }).tap()
    await setKeyboardViewport(guest, 510, 24)
    await waitForKeyboardChat(guest, normal)
    assert.ok(await guest.locator('#player-stage').evaluate((stage) => stage.getBoundingClientRect().top >= visualViewport.offsetTop - 1))
    await setKeyboardViewport(guest, 324, 24)
    await waitForKeyboardChat(guest, normal)
    assert.deepEqual(await input.evaluate((field) => {
      const { backgroundColor, borderTopColor, outlineStyle } = getComputedStyle(field)
      return { backgroundColor, borderTopColor, outlineStyle }
    }), { backgroundColor: 'rgba(0, 0, 0, 0)', borderTopColor: 'rgba(0, 0, 0, 0)', outlineStyle: 'none' })
    assert.equal(await guest.locator('#chat-reply-text').textContent(), question)
    const keyboardMessage = 'Сообщение при открытой клавиатуре 😀'
    await input.fill('Сообщение при открытой клавиатуре ')
    await input.evaluate((field) => field.setSelectionRange(field.value.length, field.value.length))
    await guest.getByRole('button', { name: 'Эмодзи', exact: true }).tap()
    const picker = guest.getByRole('group', { name: 'Эмодзи для сообщения' })
    assert.ok(await picker.evaluate((element) => {
      const picker = element.getBoundingClientRect()
      const chat = document.querySelector('#chat-panel').getBoundingClientRect()
      return picker.top >= chat.top && picker.bottom <= chat.bottom
    }))
    await picker.getByRole('button', { name: 'Улыбка', exact: true }).tap()
    assert.equal(await input.inputValue(), keyboardMessage)
    assert.ok(await input.evaluate((field) => document.activeElement === field))
    await guest.getByRole('button', { name: 'Отправить', exact: true }).tap()
    await chatMessage(host, keyboardMessage).waitFor()
    assert.equal(await chatRow(host, keyboardMessage).locator('.message-quote span').textContent(), question)
    await input.focus()
    await setKeyboardViewport(guest, 195, 24)
    await waitForKeyboardChat(guest, normal)
    await input.blur()
    await guest.evaluate(() => new Promise(requestAnimationFrame))
    await waitForKeyboardChat(guest, normal)
    await setKeyboardViewport(guest, 852)
    await guest.waitForFunction(({ width, height }) => {
      const stage = document.querySelector('#player-stage').getBoundingClientRect()
      return !document.querySelector('#room-screen').dataset.keyboard && document.querySelector('.room-layout').scrollTop === 0
        && Math.abs(stage.width - width) < 1 && Math.abs(stage.height - height) < 1
    }, normal)
    await checkLandscapeKeyboard(guest)

    const chromiumBrowser = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
    const mobile = await chromiumBrowser.newPage({ ...devices['Pixel 7'] })
    closeTestRoom(t, mobile, null, app.origin)
    t.after(() => chromiumBrowser.close())
    await mobile.addInitScript(() => {
      const canPlay = HTMLMediaElement.prototype.canPlayType
      HTMLMediaElement.prototype.canPlayType = function (type) {
        return type.startsWith('video/webm') ? '' : canPlay.call(this, type)
      }
    })
    await mobile.goto(app.origin)
    await mobile.getByRole('button', { name: 'Создать комнату', exact: true }).tap()
    await mobile.locator('.player-panel #choose-video').waitFor({ state: 'visible' })
    await playVideo(mobile)
    await waitForPosition(mobile, 0.1, false)
    assert.equal(await mobile.locator(VIDEO).evaluate((video) => new URL(video.currentSrc).pathname), '/demo.mp4')
    await mobile.locator(VIDEO).evaluate((video) => { window.playingVideo = video })
    const position = await mobile.locator(VIDEO).evaluate((video) => video.currentTime)
    const mobileNormal = await mobile.locator('#player-stage').boundingBox()
    const mobileInput = mobile.getByRole('textbox', { name: 'Сообщение' })
    await mobileInput.focus()
    const androidHeight = mobile.viewportSize().height
    await setKeyboardViewport(mobile, 324, 0, androidHeight)
    await waitForKeyboardChat(mobile, mobileNormal)
    await waitForPosition(mobile, position + 0.5, false)
    await setKeyboardViewport(mobile, androidHeight)
    await mobile.waitForFunction(() => !document.querySelector('#room-screen').dataset.keyboard
      && document.activeElement?.id === 'chat-input')
    assert.ok(await mobile.locator(VIDEO).evaluate((video) => video === window.playingVideo && !video.paused))

    await checkLandscapeKeyboard(mobile)
    t.diagnostic(`iPhone 16 в WebKit ${browser.version()} и Pixel 7 в Chromium. Кнопки над видео, меню и поле чата проверены. Размер плеера при открытой клавиатуре сохранился. В Chromium резервный MP4 продолжил играть.`)
  })
}

const live = (process.env.NRAVE_LIVE_SOURCES ?? '').split(',').filter(Boolean)
if (live.length) {
  test('Play, Pause и перемотка у источников видео', { timeout: 210_000 }, async (t) => {
    const target = process.env.NRAVE_TEST_ORIGIN
    const youtubeApiKey = process.env.NRAVE_YOUTUBE_API_KEY
    const app = target ? { origin: new URL(target).origin } : await startServer({
      port: 0, youtubeApiKey: youtubeApiKey ?? 'test-only', youtubeRequest: youtubeApiKey ? undefined : sampleYoutubeMetadata,
    })
    if (app.close) t.after(app.close)
    const host = await chromium.launch({ executablePath: process.env.NRAVE_CHROMIUM_EXECUTABLE })
    t.after(() => host.close())
    const guest = await firefox.launch()
    t.after(() => guest.close())
    t.diagnostic(`Адрес проверки ${app.origin}. Chromium ${host.version()}, Firefox ${guest.version()}.`)
    if (live.includes('youtube') && target) t.diagnostic('Метаданные запрашивает опубликованный NRAVE. Плеер и видео загружаются с YouTube.')
    if (live.includes('youtube') && !target && !youtubeApiKey) t.diagnostic('Ответ YouTube Data API подставлен для локального теста. Плеер и видео загружаются с YouTube.')
    if (live.includes('vk-sdk')) t.diagnostic('VK SDK. Официальный скрипт VK и iframe с тестовым роликом.')
    if (live.includes('rutube')) t.diagnostic('RUTUBE. Официальный встроенный плеер и публичный ролик без API-ключа.')
    for (const key of live) {
      assert.ok(LIVE_SOURCES[key], `Неизвестный тестовый источник ${key}`)
      const source = LIVE_SOURCES[key]
      assert.ok(source.link, 'Для прогона vk задайте NRAVE_TEST_VK_URL с публичной ссылкой на встраиваемый ролик.')
      await t.test(key, (subtest) => liveSourceScenario(subtest, host, guest, app.origin, source))
    }
  })
}
